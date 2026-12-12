import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const PROVIDER_ID = "soft-refusal"
export const LOOP_HEADER = "x-soft-refusal-hop"

export const DEFAULT_ROUTE_ID = "default"
export const DEFAULT_GATEWAY_URL = "http://127.0.0.1:3425"

const MAGPIE_DIR_MARKERS = [
  "soft-refusal-router.json",
  "gateway.json",
  "plugins.json",
  "settings.json",
  "providers.json",
]

export const DEFAULT_CONFIG = Object.freeze({
  gatewayUrl: "",
  gatewayApiKey: "magpie",
  judgeModel: "deepseek/deepseek-chat",
  judgeReasoningEffort: "none",
  judgeTimeoutMs: 15000,
  judgeMaxTokens: 256,
  historyWindow: 3,
  maxCharsPerReply: 4000,
  upstreamTimeoutMs: 300000,
  primaryStallTimeoutMs: 90000,
  fallbackOnEmptyReply: true,
  fallbackOnStall: true,
  checkLastFallback: false,
  logging: true,
  logFile: "",
  routes: {
    [DEFAULT_ROUTE_ID]: {
      name: "Default · Soft-Refusal Guard",
      primary: "openai/gpt-4o",
      fallbacks: ["openrouter/qwen/qwen-2.5-72b-instruct"],
      contextWindow: 128000,
      maxOutputTokens: 16384,
      reasoning: true,
      variants: ["low", "medium", "high"],
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
    },
  },
})

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function getPathApi(platform = process.platform) {
  return platform === "win32" ? path.win32 : path.posix
}

function resolveHomeDir(env = process.env, platform = process.platform, homedir) {
  if (typeof homedir === "string" && homedir.trim()) return homedir.trim()
  if (platform === "win32") {
    if (typeof env.USERPROFILE === "string" && env.USERPROFILE.trim()) return env.USERPROFILE.trim()
    if (
      typeof env.HOMEDRIVE === "string" &&
      env.HOMEDRIVE.trim() &&
      typeof env.HOMEPATH === "string" &&
      env.HOMEPATH.trim()
    ) {
      return `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}`
    }
    if (typeof env.HOME === "string" && env.HOME.trim()) return env.HOME.trim()
    return ""
  }
  if (typeof env.HOME === "string" && env.HOME.trim()) return env.HOME.trim()
  return ""
}

export function expandHomePath(rawPath, { env = process.env, platform = process.platform, homedir = os.homedir() } = {}) {
  const value = typeof rawPath === "string" ? rawPath.trim() : ""
  if (!value) return ""
  const pathApi = getPathApi(platform)
  const home = resolveHomeDir(env, platform, homedir)
  if (!home) return value
  if (value === "~") return home
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return pathApi.join(home, value.slice(2))
  }
  return value
}

export function resolveMagpieDir({
  magpieDir,
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
  cwd = process.cwd(),
  existsSync = fs.existsSync,
} = {}) {
  const pathApi = getPathApi(platform)
  const home = resolveHomeDir(env, platform, homedir)

  const normalizeCandidateDir = (raw) => {
    const expanded = expandHomePath(raw, { env, platform, homedir: home })
    if (!expanded) return ""
    const resolved = pathApi.resolve(expanded)
    if (
      pathApi.basename(resolved).toLowerCase() === "plugin-work" &&
      existsSync(pathApi.join(pathApi.dirname(resolved), "gateway.json"))
    ) {
      return pathApi.dirname(resolved)
    }
    return resolved
  }

  // 1. Plugin-specific explicit environment override
  const envPluginDir = normalizeCandidateDir(env.SOFT_REFUSAL_MAGPIE_DIR)
  if (envPluginDir) return envPluginDir

  // 2. Explicit directory passed by caller or Magpie plugin host (input.directory)
  const explicitDir = normalizeCandidateDir(magpieDir)
  if (explicitDir) return explicitDir

  // 3. Magpie data/config environment variables
  const envMagpieDir = normalizeCandidateDir(env.MAGPIE_CONFIG_DIR || env.MAGPIE_DATA_DIR)
  if (envMagpieDir) return envMagpieDir

  // 4. Absolute XDG_CONFIG_HOME (Magpie honors XDG_CONFIG_HOME across platforms)
  const xdg = typeof env.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : ""
  if (xdg && pathApi.isAbsolute(xdg)) {
    return pathApi.join(xdg, "magpie")
  }

  const candidates = []
  const addCandidate = (dir) => {
    if (!dir) return
    const resolved = pathApi.resolve(dir)
    if (!candidates.includes(resolved)) candidates.push(resolved)
  }

  if (home) {
    addCandidate(pathApi.join(home, ".config", "magpie"))
  }
  if (platform === "darwin" && home) {
    addCandidate(pathApi.join(home, "Library", "Application Support", "magpie"))
  }
  if (platform === "win32") {
    if (typeof env.APPDATA === "string" && env.APPDATA.trim()) {
      addCandidate(pathApi.join(env.APPDATA.trim(), "magpie"))
    }
    if (typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim()) {
      addCandidate(pathApi.join(env.LOCALAPPDATA.trim(), "magpie"))
    }
  }

  const hasMarker = (dir) => MAGPIE_DIR_MARKERS.some((file) => existsSync(pathApi.join(dir, file)))

  const cwdResolved = normalizeCandidateDir(cwd)
  if (cwdResolved && hasMarker(cwdResolved)) {
    return cwdResolved
  }
  for (const candidate of candidates) {
    if (hasMarker(candidate)) return candidate
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  if (candidates.length > 0) {
    return candidates[0]
  }
  throw new Error("soft-refusal-router: unable to resolve Magpie data directory (HOME/USERPROFILE/APPDATA not set)")
}

export function normalizeGatewayAddr(rawAddr) {
  const addr = typeof rawAddr === "string" ? rawAddr.trim() : ""
  if (!addr) return ""
  if (/^https?:\/\//i.test(addr)) {
    return addr.replace(/\/+$/, "")
  }
  const normalizedHost = addr
    .replace(/^\[::\]:/, "127.0.0.1:")
    .replace(/^0\.0\.0\.0:/, "127.0.0.1:")
    .replace(/^:/, "127.0.0.1:")
  return `http://${normalizedHost}`.replace(/\/+$/, "")
}

function normalizeModelList(routeId, rawRoute) {
  if (!isPlainObject(rawRoute)) {
    throw new Error(`soft-refusal-router: route "${routeId}" must be an object`)
  }
  let models
  if (Array.isArray(rawRoute.models) && rawRoute.models.length > 0) {
    models = rawRoute.models
  } else {
    const primary = typeof rawRoute.primary === "string" ? rawRoute.primary.trim() : ""
    const fallbacks = Array.isArray(rawRoute.fallbacks) ? rawRoute.fallbacks : []
    models = primary ? [primary, ...fallbacks] : []
  }
  const cleaned = models.map((m) => (typeof m === "string" ? m.trim() : "")).filter(Boolean)
  if (cleaned.length === 0) {
    throw new Error(`soft-refusal-router: route "${routeId}" must declare non-empty primary/fallbacks or models`)
  }
  for (const m of cleaned) {
    if (m.startsWith(`${PROVIDER_ID}/`) || m === PROVIDER_ID) {
      throw new Error(`soft-refusal-router: route "${routeId}" target "${m}" cannot reference provider "${PROVIDER_ID}" (recursion guard)`)
    }
  }
  return cleaned
}

function normalizePositiveInt(value, field, min = 1) {
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`soft-refusal-router: "${field}" must be an integer >= ${min}, got ${JSON.stringify(value)}`)
  }
  return value
}

export function resolveGatewayUrl(
  configuredUrl,
  magpieDir,
  { env = process.env, platform = process.platform, existsSync = fs.existsSync, readFileSync = fs.readFileSync } = {},
) {
  const fromConfig = normalizeGatewayAddr(configuredUrl)
  if (fromConfig) return fromConfig

  const fromEnvGateway = normalizeGatewayAddr(env.MAGPIE_GATEWAY)
  if (fromEnvGateway) return fromEnvGateway

  const fromEnvAddr = normalizeGatewayAddr(env.MAGPIE_ADDR)
  if (fromEnvAddr) return fromEnvAddr

  const pathApi = getPathApi(platform)
  const gatewayFile = pathApi.join(magpieDir, "gateway.json")
  if (existsSync(gatewayFile)) {
    const parsed = JSON.parse(readFileSync(gatewayFile, "utf8"))
    const fromGatewayFile = normalizeGatewayAddr(parsed?.addr)
    if (fromGatewayFile) return fromGatewayFile
  }
  return DEFAULT_GATEWAY_URL
}

export function resolveConfigFilePath({
  magpieDir,
  configFilePath,
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
} = {}) {
  const pathApi = getPathApi(platform)
  const explicitPath = expandHomePath(configFilePath, { env, platform, homedir })
  if (explicitPath) return pathApi.resolve(explicitPath)

  const envPath = expandHomePath(env.SOFT_REFUSAL_CONFIG, { env, platform, homedir })
  if (envPath) return pathApi.resolve(envPath)

  return pathApi.join(magpieDir, "soft-refusal-router.json")
}

export function normalizeConfig(
  rawInput,
  {
    magpieDir,
    env = process.env,
    platform = process.platform,
    homedir = os.homedir(),
    existsSync = fs.existsSync,
    readFileSync = fs.readFileSync,
  } = {},
) {
  const pathApi = getPathApi(platform)
  const resolvedMagpieDir = resolveMagpieDir({ magpieDir, env, platform, homedir, existsSync })
  const input = isPlainObject(rawInput) ? rawInput : {}
  const merged = {
    ...DEFAULT_CONFIG,
    ...input,
  }

  const rawRoutes = isPlainObject(input.routes) && Object.keys(input.routes).length > 0
    ? input.routes
    : DEFAULT_CONFIG.routes

  const routes = {}
  for (const [routeId, rawRoute] of Object.entries(rawRoutes)) {
    const id = routeId.trim()
    if (!id) {
      throw new Error("soft-refusal-router: route id must be non-empty")
    }
    const models = normalizeModelList(id, rawRoute)
    const contextWindow = rawRoute.contextWindow === undefined
      ? 128000
      : normalizePositiveInt(rawRoute.contextWindow, `routes.${id}.contextWindow`, 1024)
    const maxOutputTokens = rawRoute.maxOutputTokens === undefined
      ? 16384
      : normalizePositiveInt(rawRoute.maxOutputTokens, `routes.${id}.maxOutputTokens`, 256)
    const variants = Array.isArray(rawRoute.variants)
      ? rawRoute.variants.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim())
      : ["low", "medium", "high"]
    const inputModalities = Array.isArray(rawRoute.inputModalities) && rawRoute.inputModalities.length > 0
      ? rawRoute.inputModalities
      : ["text", "image"]
    const outputModalities = Array.isArray(rawRoute.outputModalities) && rawRoute.outputModalities.length > 0
      ? rawRoute.outputModalities
      : ["text"]

    routes[id] = {
      id,
      name: typeof rawRoute.name === "string" && rawRoute.name.trim() ? rawRoute.name.trim() : `${id} · Soft-Refusal Guard`,
      primary: models[0],
      fallbacks: models.slice(1),
      models,
      contextWindow,
      maxOutputTokens,
      reasoning: rawRoute.reasoning !== false,
      variants,
      inputModalities,
      outputModalities,
    }
  }

  const judgeModel = typeof merged.judgeModel === "string" ? merged.judgeModel.trim() : ""
  if (!judgeModel) {
    throw new Error("soft-refusal-router: judgeModel must be a non-empty string")
  }
  if (judgeModel.startsWith(`${PROVIDER_ID}/`) || judgeModel === PROVIDER_ID) {
    throw new Error(`soft-refusal-router: judgeModel "${judgeModel}" cannot reference provider "${PROVIDER_ID}" (recursion guard)`)
  }

  const judgeTimeoutMs = normalizePositiveInt(merged.judgeTimeoutMs, "judgeTimeoutMs", 1000)
  const judgeMaxTokens = normalizePositiveInt(merged.judgeMaxTokens, "judgeMaxTokens", 32)
  const historyWindow = normalizePositiveInt(merged.historyWindow, "historyWindow", 1)
  const maxCharsPerReply = normalizePositiveInt(merged.maxCharsPerReply, "maxCharsPerReply", 200)
  const upstreamTimeoutMs = normalizePositiveInt(merged.upstreamTimeoutMs, "upstreamTimeoutMs", 5000)
  const primaryStallTimeoutMs = normalizePositiveInt(merged.primaryStallTimeoutMs, "primaryStallTimeoutMs", 1000)

  const gatewayUrl = resolveGatewayUrl(merged.gatewayUrl, resolvedMagpieDir, {
    env,
    platform,
    existsSync,
    readFileSync,
  })
  const gatewayApiKey = typeof merged.gatewayApiKey === "string" && merged.gatewayApiKey.trim()
    ? merged.gatewayApiKey.trim()
    : "magpie"

  const rawLogFile = expandHomePath(merged.logFile, { env, platform, homedir })
  const logFile = rawLogFile
    ? (pathApi.isAbsolute(rawLogFile) ? rawLogFile : pathApi.resolve(resolvedMagpieDir, rawLogFile))
    : pathApi.join(resolvedMagpieDir, "soft-refusal-router.jsonl")

  return {
    providerId: PROVIDER_ID,
    magpieDir: resolvedMagpieDir,
    gatewayUrl,
    gatewayApiKey,
    judgeModel,
    judgeReasoningEffort: typeof merged.judgeReasoningEffort === "string" ? merged.judgeReasoningEffort.trim() : "none",
    judgeTimeoutMs,
    judgeMaxTokens,
    historyWindow,
    maxCharsPerReply,
    upstreamTimeoutMs,
    primaryStallTimeoutMs,
    fallbackOnEmptyReply: merged.fallbackOnEmptyReply !== false,
    fallbackOnStall: merged.fallbackOnStall !== false,
    checkLastFallback: merged.checkLastFallback === true,
    logging: merged.logging !== false,
    logFile,
    routes,
  }
}

export function createConfigLoader({
  magpieDir,
  pluginOptions = {},
  configFilePath,
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
} = {}) {
  const pathApi = getPathApi(platform)
  const dir = resolveMagpieDir({ magpieDir, env, platform, homedir })
  const filePath = resolveConfigFilePath({ magpieDir: dir, configFilePath, env, platform, homedir })
  const gatewayFile = pathApi.join(dir, "gateway.json")
  let cachedCacheKey = ""
  let cachedConfig = null

  return function getConfig() {
    let fileExists = false
    let configMtime = -2
    if (filePath && fs.existsSync(filePath)) {
      fileExists = true
      configMtime = fs.statSync(filePath).mtimeMs
    }
    let gatewayMtime = -2
    if (fs.existsSync(gatewayFile)) {
      gatewayMtime = fs.statSync(gatewayFile).mtimeMs
    }
    const cacheKey = `${configMtime}:${gatewayMtime}`
    if (cachedConfig && cacheKey === cachedCacheKey) {
      return cachedConfig
    }
    let fileOverrides = {}
    if (fileExists) {
      const rawText = fs.readFileSync(filePath, "utf8")
      const parsed = JSON.parse(rawText)
      if (!isPlainObject(parsed)) {
        throw new Error(`soft-refusal-router: config file "${filePath}" must contain a JSON object`)
      }
      fileOverrides = parsed
    }
    // Merge order: defaults <- pluginOptions (plugins.json) <- dedicated config file
    const mergedRaw = {
      ...(isPlainObject(pluginOptions) ? pluginOptions : {}),
      ...fileOverrides,
    }
    if (isPlainObject(pluginOptions?.routes) || isPlainObject(fileOverrides?.routes)) {
      mergedRaw.routes = {
        ...(isPlainObject(pluginOptions?.routes) ? pluginOptions.routes : {}),
        ...(isPlainObject(fileOverrides?.routes) ? fileOverrides.routes : {}),
      }
    }
    cachedConfig = normalizeConfig(mergedRaw, { magpieDir: dir, env, platform, homedir })
    cachedCacheKey = cacheKey
    return cachedConfig
  }
}
