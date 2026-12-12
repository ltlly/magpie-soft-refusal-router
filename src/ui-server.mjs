import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { DEFAULT_UI_PORT } from "./config.mjs"
import { isSelfProviderRef, normalizeRoutes, policyOf } from "./groups.mjs"

const MAX_BODY = 64 * 1024
const MAX_LOG = 512 * 1024
const assets = new Map([
  ["/", "../ui/index.html"],
  ["/index.html", "../ui/index.html"],
  ["/bridge.js", "../ui/bridge.js"],
  ["/copy.js", "../page/copy.js"],
  ["/app.mjs", "../ui/app.mjs"],
  ["/dialogs.mjs", "../ui/dialogs.mjs"],
  ["/elements.mjs", "../ui/elements.mjs"],
  ["/state.mjs", "./editor.mjs"],
  ["/groups.mjs", "./groups.mjs"],
  ["/style.css", "../ui/style.css"],
])

// Restrict both DNS rebinding and cross-site fetches. An Origin of "null"
// is shared by every sandboxed frame. The HTML containing the page
// capability is never CORS-readable, and even API reads require that token.
export function validateRequestHost(host, port) {
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host?.toLowerCase())
}

// A provider save may outlive the Bun host that served its HTML. Keep the
// signing key local to this Magpie installation. A page receives only a
// time-limited MAC, never the key. CLI hosts that serve no page create nothing.
function pageKey(dir) {
  const file = path.join(dir, ".soft-refusal-ui.key")
  try {
    fs.writeFileSync(file, crypto.randomBytes(32), { flag: "wx", mode: 0o600 })
  } catch (error) {
    if (error.code !== "EEXIST") throw error
  }
  const key = fs.readFileSync(file)
  if (key.length !== 32) throw new Error("Invalid page signing key")
  return key
}

function issueToken(key, time = Date.now()) {
  const signature = crypto.createHmac("sha256", key).update(String(time)).digest("hex")
  return time + "." + signature
}

function validToken(received, key) {
  if (typeof received !== "string") return false
  const time = Number(received.split(".")[0])
  const age = Date.now() - time
  if (!Number.isSafeInteger(time) || age < 0 || age > 86400000) return false
  const got = Buffer.from(received)
  const want = Buffer.from(issueToken(key, time))
  return got.length === want.length && crypto.timingSafeEqual(got, want)
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(body))
}

function serveAsset(res, file, token) {
  const html = file.endsWith(".html")
  const type = html ? "text/html" : file.endsWith(".css") ? "text/css" : "text/javascript"
  let text = fs.readFileSync(new URL(file, import.meta.url), "utf8")
  if (html) {
    text = text.replace("{{token}}", token)
    res.setHeader("content-security-policy", [
      "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
      "connect-src 'self'", "img-src 'self' data:", "base-uri 'none'", "form-action 'none'",
      "frame-ancestors 'self' wails: http://wails.localhost https://wails.localhost http://127.0.0.1:* http://localhost:*",
    ].join("; "))
  }
  res.writeHead(200, { "content-type": `${type}; charset=utf-8` })
  res.end(text)
}

export function parseGatewayModels(payload) {
  if (!Array.isArray(payload?.data)) throw new Error("Invalid model catalog")
  const models = []
  const exposed = []
  const seen = new Set()
  for (const item of payload.data) {
    const id = typeof item?.id === "string" ? item.id.trim() : ""
    if (!id || seen.has(id)) continue
    seen.add(id)
    const slash = id.indexOf("/")
    if (isSelfProviderRef(id) || isSelfProviderRef(item.owned_by)) {
      // Only directly exposed IDs count toward our local catalog.
      if (slash > 0 && isSelfProviderRef(id.slice(0, slash))) exposed.push(id)
      continue
    }
    const provider = slash > 0 ? id.slice(0, slash) : String(item.owned_by || "other")
    const name = typeof item.display_name === "string" && item.display_name.trim()
      ? item.display_name.trim() : id.slice(slash + 1)
    models.push({ id, name, provider })
  }
  return { models, exposed }
}

export async function fetchGatewayModelCatalog(config) {
  try {
    const res = await fetch(`${config.gatewayUrl}/v1/models`, {
      headers: { authorization: `Bearer ${config.gatewayApiKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(8000),
      redirect: "error",
    })
    if (!res.ok) return { ok: false, status: res.status, models: [], exposed: [] }
    return { ok: true, ...parseGatewayModels(await res.json()) }
  } catch {
    return { ok: false, models: [], exposed: [] }
  }
}

// Do not return raw log entries. Older versions wrote reply excerpts and the
// judge's free-form reason. Only routing metadata belongs in the editor.
export function readRecentTraces(file, limit = 40) {
  let fd
  try {
    fd = fs.openSync(file, "r")
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || !stat.size) return []
    const start = Math.max(0, stat.size - MAX_LOG)
    const buf = Buffer.alloc(stat.size - start)
    const n = fs.readSync(fd, buf, 0, buf.length, start)
    const lines = buf.toString("utf8", 0, n).split(/\r?\n/)
    const records = []
    for (let i = lines.length - 1; i >= (start ? 1 : 0) && records.length < limit; i--) {
      if (!lines[i]) continue
      try {
        const { ts, route, fallbackTriggered, servedModel, totalMs, attempts } = JSON.parse(lines[i])
        if (typeof route !== "string" || typeof servedModel !== "string" || !Array.isArray(attempts)) continue
        records.push({
          ts: typeof ts === "string" ? ts : "",
          route, servedModel, totalMs: Number(totalMs) || 0, fallbackTriggered: fallbackTriggered === true,
          attempts: attempts.map(a => ({
            model: typeof a.model === "string" ? a.model : "",
            source: typeof a.source === "string" ? a.source : "",
            decision: typeof a.decision === "string" ? a.decision : "",
            status: Number(a.status) || 0,
          })),
        })
      } catch {
        // Concurrent appends can leave the last line incomplete.
      }
    }
    return records
  } catch (error) {
    return error.code === "ENOENT" ? [] : null
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

export function editorState(config) {
  const state = {
    defaults: { judgeModel: config.judgeModel, ...policyOf(config) },
    routes: config.routes,
  }
  const revision = crypto.createHash("sha256").update(JSON.stringify(state)).digest("hex")
  return { ...state, revision }
}

async function readBody(req, res) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) return send(res, 413, { error: "Too many groups.", zh: "路由组配置超过大小限制。" })
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    return send(res, 400, { error: "Invalid JSON.", zh: "配置格式无效。" })
  }
}

function validate(input, res, getConfig) {
  const { defaults, revision } = editorState(getConfig())
  if (input?.revision !== revision) {
    return send(res, 409, { error: "Groups changed elsewhere. Refresh before editing.", zh: "配置已在别处变更，请先刷新再编辑。" })
  }
  try {
    const routes = normalizeRoutes(input.routes, defaults.judgeModel)
    send(res, 200, { routes })
  } catch (error) {
    send(res, 400, { error: error.message, zh: error.zh })
  }
}

// No filesystem write endpoint. The page commits validated groups through
// Magpie's own options.set, which also triggers the provider relist.
export function startUiServer({ getConfig, port = DEFAULT_UI_PORT }) {
  let key
  const getKey = () => key ??= pageKey(getConfig().magpieDir)
  const server = http.createServer(async (req, res) => {
    // Magpie can replace Bun between the read and the next validation.
    // Its reverse proxy must not reuse a connection to a retired host.
    res.setHeader("connection", "close")
    res.setHeader("cache-control", "no-store")
    res.setHeader("x-content-type-options", "nosniff")
    res.setHeader("referrer-policy", "no-referrer")
    const { origin, host } = req.headers
    if (!validateRequestHost(host, server.address()?.port) ||
        (origin !== undefined && origin !== "null" && origin !== `http://${host}`)) {
      return send(res, 403, { error: "Forbidden origin" })
    }
    try {
      const pathname = (req.url || "/").split("?")[0]
      const file = assets.get(pathname)
      const get = req.method === "GET"
      if (file?.endsWith(".html") && (get || req.method === "HEAD")) return serveAsset(res, file, issueToken(getKey()))
      res.setHeader("access-control-allow-origin", origin || "null")
      res.setHeader("vary", "Origin")
      if (file && (get || req.method === "HEAD")) return serveAsset(res, file)
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-headers": "content-type, x-sr-token",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-max-age": "300",
        })
        return res.end()
      }
      if (get && pathname === "/api/health") return send(res, 200, { ok: true })
      if (!pathname.startsWith("/api/")) return send(res, 404, { error: "Not found" })
      const post = req.method === "POST"
      if (!get && !post) return send(res, 405, { error: "Method not allowed" })
      const input = post ? await readBody(req, res) : null
      if (res.headersSent) return
      if (!validToken(input?.token ?? req.headers["x-sr-token"], getKey())) {
        return send(res, 403, { error: "Reload the page to reconnect.", zh: "插件宿主已切换，请刷新页面重新连接。" })
      }
      if (post && pathname === "/api/validate") return validate(input, res, getConfig)
      if (pathname === "/api/state") return send(res, 200, editorState(getConfig()))
      if (pathname === "/api/models") return send(res, 200, await fetchGatewayModelCatalog(getConfig()))
      if (pathname === "/api/traces") return send(res, 200, { traces: readRecentTraces(getConfig().logFile) })
      send(res, 404, { error: "Not found" })
    } catch {
      if (!res.headersSent) send(res, 500, { error: "Cannot load the router configuration.", zh: "无法读取路由配置。" })
      else res.end()
    }
  })

  // Magpie can retire a host while its active calls finish. Its replacement
  // must not hold up provider startup while the old service owns the port.
  let timer
  let closed = false
  function bind() {
    server.listen(port, "127.0.0.1")
  }
  server.on("listening", () => server.unref())
  server.on("error", error => {
    if (!closed && error.code === "EADDRINUSE") {
      timer = setTimeout(bind, 500)
      timer.unref()
    } else {
      console.error("[soft-refusal-router] page service:", error.code)
    }
  })
  bind()
  return {
    server,
    close() {
      closed = true
      clearTimeout(timer)
      return new Promise(resolve => server.close(() => resolve()))
    },
  }
}
