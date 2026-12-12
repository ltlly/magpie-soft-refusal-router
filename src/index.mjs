import { createConfigLoader, DEFAULT_UI_PORT, getEnabledRoutes, PROVIDER_ID } from "./config.mjs"
import { createTraceLogger, routeRequest } from "./router.mjs"
import { startUiServer } from "./ui-server.mjs"

let activeUiServer = null

function buildConfigModels(config) {
  const models = {}
  for (const [routeId, route] of getEnabledRoutes(config)) {
    const variants = Object.fromEntries(route.variants.map(v => [v, {}]))
    models[routeId] = {
      id: routeId,
      name: route.name,
      limit: {
        context: route.contextWindow,
        output: route.maxOutputTokens,
      },
      reasoning: route.reasoning,
      tool_call: true,
      modalities: {
        input: route.inputModalities,
        output: route.outputModalities,
      },
      variants,
      also: ["@ai-sdk/openai-compatible", "@ai-sdk/anthropic"],
      tag: "guard",
    }
  }
  return models
}

function buildHookModels(config) {
  const models = {}
  const baseUrl = `${config.gatewayUrl}/v1`
  for (const [routeId, route] of getEnabledRoutes(config)) {
    const variants = Object.fromEntries(route.variants.map(v => [v, {}]))
    models[routeId] = {
      id: routeId,
      providerID: PROVIDER_ID,
      name: route.name,
      api: {
        id: routeId,
        url: baseUrl,
        npm: "@ai-sdk/openai",
      },
      status: "active",
      cost: {
        input: 0,
        output: 0,
        cache: { read: 0, write: 0 },
      },
      limit: {
        context: route.contextWindow,
        output: route.maxOutputTokens,
      },
      capabilities: {
        temperature: true,
        reasoning: route.reasoning,
        attachment: route.inputModalities.includes("image"),
        toolcall: true,
        input: {
          text: route.inputModalities.includes("text"),
          image: route.inputModalities.includes("image"),
          audio: route.inputModalities.includes("audio"),
          video: route.inputModalities.includes("video"),
          pdf: route.inputModalities.includes("pdf"),
        },
        output: {
          text: route.outputModalities.includes("text"),
          image: route.outputModalities.includes("image"),
          audio: route.outputModalities.includes("audio"),
          video: route.outputModalities.includes("video"),
          pdf: route.outputModalities.includes("pdf"),
        },
      },
      variants,
      also: ["@ai-sdk/openai-compatible", "@ai-sdk/anthropic"],
      tag: "guard",
    }
  }
  return models
}

function ensureUiServer(getConfig, pluginOptions) {
  if (activeUiServer) return activeUiServer
  if (process.env.SOFT_REFUSAL_DISABLE_UI_SERVER === "1" || pluginOptions?.uiServer === false) {
    return null
  }
  // The CLI may give this host a temporary port so it never contends with the app.
  const port = Number(pluginOptions?.uiPort ?? DEFAULT_UI_PORT)
  activeUiServer = startUiServer({ getConfig, port })
  return activeUiServer
}

export const SoftRefusalRouterPlugin = async (input = {}, pluginOptions = {}) => {
  const magpieDir = input?.directory
  const getConfig = createConfigLoader({ magpieDir, pluginOptions })
  const logTrace = createTraceLogger(getConfig, true)

  // Validate before advertising any models to Magpie.
  getConfig()
  ensureUiServer(getConfig, pluginOptions)

  return {
    config: async (cfg) => {
      const current = getConfig()
      cfg.provider ??= {}
      cfg.provider[PROVIDER_ID] = {
        name: "Soft Refusal Router",
        npm: "@ai-sdk/openai",
        api: `${current.gatewayUrl}/v1`,
        models: buildConfigModels(current),
      }
    },

    auth: {
      provider: PROVIDER_ID,
      single: true,
      methods: [
        {
          type: "api",
          label: "Activate local Soft Refusal Router",
          labels: {
            zh: "启用本地软拒答路由",
            "zh-TW": "啟用本地軟拒答路由",
          },
          keyless: true,
          async authorize() {
            return {
              type: "success",
              key: "local-soft-refusal-router",
              accountId: "local-router",
            }
          },
        },
      ],
      async loader(getAuth) {
        const auth = await getAuth()
        if (!auth) return {}
        const current = getConfig()
        return {
          baseURL: `${current.gatewayUrl}/v1`,
          apiKey: auth.key || "local-soft-refusal-router",
          async fetch(url, init) {
            return routeRequest({
              url: typeof url === "string" ? url : url.toString(),
              init,
              getConfig,
              fetchImpl: fetch,
              logTrace,
            })
          },
        }
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models() {
        return buildHookModels(getConfig())
      },
    },
  }
}

export default SoftRefusalRouterPlugin
