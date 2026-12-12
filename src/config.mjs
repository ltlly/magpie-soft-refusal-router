import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PROVIDER_ID, integer, isPlainObject, modelId, normalizeRoutes, policyOf } from "./groups.mjs"

export { PROVIDER_ID } from "./groups.mjs"
export const LOOP_HEADER = "x-soft-refusal-hop"
export const DEFAULT_GATEWAY_URL = "http://127.0.0.1:3425"
export const DEFAULT_UI_PORT = 3489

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
  uiPort: DEFAULT_UI_PORT,
  judgeModel: "",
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
  routes: Object.freeze({}),
})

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

export function getEnabledRoutes(config) {
  return Object.entries(config.routes).filter(([, route]) => route.enabled)
}

export function normalizeConfig(raw, {
  magpieDir, env = process.env, platform = process.platform, homedir = os.homedir(),
  existsSync = fs.existsSync, readFileSync = fs.readFileSync,
} = {}) {
  if (!isPlainObject(raw)) throw new Error("soft-refusal-router: config must be a JSON object")
  const dir = resolveMagpieDir({ magpieDir, env, platform, homedir, existsSync })
  const input = { ...DEFAULT_CONFIG, ...raw }
  const judgeModel = input.judgeModel === "" ? "" : modelId(input.judgeModel, "judgeModel")
  const pathApi = getPathApi(platform)
  const logPath = expandHomePath(input.logFile, { env, platform, homedir })
  const uiPort = typeof input.uiPort === "string" ? Number(input.uiPort) : input.uiPort
  return {
    providerId: PROVIDER_ID,
    magpieDir: dir,
    gatewayUrl: resolveGatewayUrl(input.gatewayUrl, dir, { env, platform, existsSync, readFileSync }),
    gatewayApiKey: typeof input.gatewayApiKey === "string" && input.gatewayApiKey.trim()
      ? input.gatewayApiKey.trim() : DEFAULT_CONFIG.gatewayApiKey,
    uiPort: integer(uiPort, "uiPort", 1, 65535),
    judgeModel,
    judgeReasoningEffort: typeof input.judgeReasoningEffort === "string" ? input.judgeReasoningEffort.trim() : "none",
    judgeMaxTokens: integer(input.judgeMaxTokens, "judgeMaxTokens", 32),
    maxCharsPerReply: integer(input.maxCharsPerReply, "maxCharsPerReply", 200),
    upstreamTimeoutMs: integer(input.upstreamTimeoutMs, "upstreamTimeoutMs", 5000),
    checkLastFallback: input.checkLastFallback === true,
    ...policyOf(input),
    logFile: pathApi.resolve(dir, logPath || "soft-refusal-router.jsonl"),
    routes: normalizeRoutes(input.routes, judgeModel),
  }
}

// Each native key overrides its legacy counterpart. The route map is a snapshot,
// including {} after deleting the last group. Never merge a deleted ID back in.
export function mergeConfigSources(fileConfig, pluginOptions) {
  if (!isPlainObject(fileConfig) || !isPlainObject(pluginOptions)) {
    throw new Error("soft-refusal-router: config and options must be JSON objects")
  }
  return { ...fileConfig, ...pluginOptions }
}

function readPluginOptions(document, initial) {
  const entry = document?.plugins?.find(p =>
    typeof p?.spec === "string" && /(?:^|[/:\\])magpie-soft-refusal-router(?:\.git)?(?:[#@].*)?$/i.test(p.spec))
  // Local path installations may have arbitrary directory names. Magpie
  // supplies their options when it starts the plugin.
  return entry ? entry.options ?? {} : initial
}

function readIfPresent(file) {
  try {
    return fs.readFileSync(file, "utf8")
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
}

export function createConfigLoader({
  magpieDir, pluginOptions = {}, configFilePath, env = process.env,
  platform = process.platform, homedir = os.homedir(),
} = {}) {
  const dir = resolveMagpieDir({ magpieDir, env, platform, homedir })
  const file = resolveConfigFilePath({ magpieDir: dir, configFilePath, env, platform, homedir })
  const plugins = getPathApi(platform).join(dir, "plugins.json")
  const gateway = getPathApi(platform).join(dir, "gateway.json")
  let cache
  return function getConfig() {
    // Compare contents so even same-tick replacements and CLI resets take
    // effect on the next request. A failed parse never poisons the cache.
    const legacy = readIfPresent(file)
    const native = readIfPresent(plugins)
    const addr = readIfPresent(gateway)
    if (cache && legacy === cache.legacy && native === cache.native && addr === cache.addr) return cache.config
    const options = readPluginOptions(native === null ? null : JSON.parse(native), pluginOptions)
    const input = mergeConfigSources(legacy === null ? {} : JSON.parse(legacy), options)
    const config = normalizeConfig(input, {
      magpieDir: dir, env, platform, homedir,
      existsSync: file => file === gateway ? addr !== null : fs.existsSync(file),
      readFileSync: () => addr,
    })
    cache = { legacy, native, addr, config }
    return config
  }
}
