// Shared by the sandboxed editor, the validation endpoint and the provider.
export const PROVIDER_ID = "soft-refusal"
export const ROUTE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i
export const POLICY_FIELDS = [
  "historyWindow", "primaryStallTimeoutMs", "judgeTimeoutMs",
  "fallbackOnEmptyReply", "fallbackOnStall", "logging",
]

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function isSelfProviderRef(model) {
  // A second Magpie can publish another machine's provider/model under
  // its own prefix. Never route back through such a forwarded group.
  return typeof model === "string" && model.split("/").some(part => part.trim().toLowerCase() === PROVIDER_ID)
}

export function fail(message, zh) {
  const error = new Error(message)
  error.zh = zh
  throw error
}

export function validateRouteId(id) {
  if (typeof id !== "string" || !ROUTE_ID_PATTERN.test(id)) {
    fail("Invalid route ID. Use 1–64 letters, digits, dots, hyphens or underscores. Start with a letter or digit.",
      "路由组 ID 须以英文字母或数字开头，仅限英文字母、数字、点、短横线和下划线，最多 64 位。")
  }
  return id
}

export function integer(value, field, min = 1, max = 2147483647) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(`${field} must be an integer between ${min} and ${max}.`,
      `${field} 必须是 ${min} 至 ${max} 之间的整数。`)
  }
  return value
}

function flag(value, field) {
  if (typeof value !== "boolean") fail(`${field} must be a boolean.`, `${field} 必须是布尔值。`)
  return value
}

export function policyOf(input) {
  const policy = {}
  for (const key of POLICY_FIELDS) {
    if (!Object.hasOwn(input, key)) continue
    if (key === "historyWindow") policy[key] = integer(input[key], key)
    else if (key.endsWith("Ms")) policy[key] = integer(input[key], key, 1000)
    else policy[key] = flag(input[key], key)
  }
  return policy
}

export function modelId(value, field) {
  const id = typeof value === "string" ? value.trim() : ""
  if (isSelfProviderRef(id)) {
    fail(`${field} cannot reference soft-refusal/* (recursion guard).`,
      `${field} 不能引用 soft-refusal/*，以免循环调用。`)
  }
  if (!id || /[\x00-\x1f\x7f]/.test(id)) {
    fail(`Select a model for ${field}.`, `请选择模型（${field}）。`)
  }
  return id
}

function list(values, field, fallback, allowEmpty = false) {
  if (values === undefined) return fallback
  if (!Array.isArray(values) || (!allowEmpty && !values.length) ||
      values.some(v => typeof v !== "string" || !v.trim())) {
    fail(`Invalid list for ${field}.`, `${field} 列表无效。`)
  }
  return values.map(v => v.trim())
}

// A route map can be empty after deleting the final group. Each member must
// have a primary. The old ordered "models" array is still accepted on input.
export function normalizeRoutes(input, defaultJudge = "") {
  if (!isPlainObject(input)) fail("Routes must be an object.", "路由组配置必须是对象。")
  const routes = {}
  for (const [id, raw] of Object.entries(input)) {
    validateRouteId(id)
    if (!isPlainObject(raw)) fail(`Invalid route ${id}.`, `路由组 ${id} 配置无效。`)
    let chain
    if (raw.models !== undefined) {
      chain = list(raw.models, `${id}.models`)
      if (raw.primary !== undefined || raw.fallbacks !== undefined) {
        fail(`${id} mixes models with primary/fallbacks.`, `${id} 不能同时设置 models 和 primary/fallbacks。`)
      }
    } else {
      chain = [raw.primary, ...list(raw.fallbacks, `${id}.fallbacks`, [], true)]
    }
    const [primary, ...fallbacks] = chain.map((m, i) => modelId(m, i ? `${id}.fallbacks[${i - 1}]` : `${id}.primary`))
    const judgeModel = raw.judgeModel === undefined || raw.judgeModel === ""
      ? "" : modelId(raw.judgeModel, `${id}.judgeModel`)
    if (!judgeModel && !defaultJudge) {
      fail(`Select a judge for ${id}.`, `请为 ${id} 选择裁判模型。`)
    }
    if (raw.name !== undefined && typeof raw.name !== "string") {
      fail(`Invalid name for ${id}.`, `${id} 的显示名称无效。`)
    }
    routes[id] = {
      name: raw.name?.trim() || id,
      enabled: raw.enabled === undefined ? true : flag(raw.enabled, `${id}.enabled`),
      primary, fallbacks,
      ...(judgeModel ? { judgeModel } : {}),
      ...policyOf(raw),
      contextWindow: integer(raw.contextWindow === undefined ? 128000 : raw.contextWindow, `${id}.contextWindow`, 1024),
      maxOutputTokens: integer(raw.maxOutputTokens === undefined ? 16384 : raw.maxOutputTokens, `${id}.maxOutputTokens`, 256),
      reasoning: raw.reasoning === undefined ? true : flag(raw.reasoning, `${id}.reasoning`),
      variants: list(raw.variants, `${id}.variants`, ["low", "medium", "high"], true),
      inputModalities: list(raw.inputModalities, `${id}.inputModalities`, ["text", "image"]),
      outputModalities: list(raw.outputModalities, `${id}.outputModalities`, ["text"]),
    }
  }
  return routes
}
