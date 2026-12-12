import assert from "node:assert/strict"
import { once } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createConfigLoader } from "../src/config.mjs"
import { readRecentTraces, startUiServer, validateRequestHost } from "../src/ui-server.mjs"

async function withService(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "editor-"))
  const file = path.join(dir, "soft-refusal-router.json")
  const config = {
    gatewayApiKey: "private-fixture", logFile: "private-log",
    judgeModel: "a/flash", routes: { main: { primary: "a/main" } },
  }
  fs.writeFileSync(file, JSON.stringify(config))
  const getConfig = createConfigLoader({ magpieDir: dir, env: {} })
  let instance
  async function start() {
    if (instance) await instance.close()
    instance = startUiServer({ getConfig, port: 0 })
    if (!instance.server.listening) await once(instance.server, "listening")
    const address = `http://127.0.0.1:${instance.server.address().port}`
    return (endpoint, init) => fetch(address + endpoint, init)
  }
  try {
    const request = await start()
    const response = await request("/", { headers: { origin: "null" } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("access-control-allow-origin"), null)
    assert.equal(response.headers.get("connection"), "close")
    assert.match(response.headers.get("content-security-policy"), /default-src 'none'/)
    const html = await response.text()
    const token = html.match(/name="sr-token" content="([^"]+)"/)?.[1]
    assert.ok(token)
    const headers = { "x-sr-token": token, origin: "null", "content-type": "application/json" }
    await run({ request, headers, dir, file, start, config })
  } finally {
    await instance?.close()
    fs.rmSync(dir, { force: true, recursive: true })
  }
}

test("service rejects foreign hosts, origins, invalid tokens and paths outside the asset list", () =>
  withService(async ({ request, headers }) => {
    assert.equal(validateRequestHost("localhost:3489", 3489), true)
    assert.equal(validateRequestHost("127.0.0.1:3499", 3489), false)
    assert.equal(validateRequestHost("external.invalid:3489", 3489), false)
    assert.equal((await request("/api/state")).status, 403)
    assert.equal((await request("/api/state", { headers: { origin: "null" } })).status, 403)
    assert.equal((await request("/api/state", { headers: { ...headers, "x-sr-token": "invalid" } })).status, 403)
    assert.equal((await request("/api/state", { headers: { ...headers, origin: "https://external.invalid" } })).status, 403)
    assert.equal((await request("/%2e%2e/package.json")).status, 404)
    assert.equal((await request("/api/config", { method: "POST", headers, body: "{}" })).status, 404)
    const preflight = await request("/api/state", { method: "OPTIONS", headers: { origin: "null" } })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get("access-control-allow-origin"), "null")
    assert.match(preflight.headers.get("access-control-allow-headers"), /x-sr-token/)
  }))

test("page tokens survive provider host reload while secrets and paths stay out of responses", () =>
  withService(async ({ request, headers, dir, start }) => {
    const response = await request("/api/state", { headers })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.doesNotMatch(text, /private-fixture|private-log|gatewayApiKey|gatewayUrl|magpieDir|logFile/)
    assert.equal(JSON.parse(text).routes.main.primary, "a/main")
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, ".soft-refusal-ui.key")).mode & 0o077, 0)
    const again = await start()
    assert.equal((await again("/api/state", { headers })).status, 200)
  }))

test("validation rejects recursive targets, stale revisions and invalid numbers without writing configuration", () =>
  withService(async ({ request, headers, file, config }) => {
    const { revision } = await (await request("/api/state", { headers })).json()
    const validate = routes => request("/api/validate", {
      method: "POST", headers, body: JSON.stringify({ revision, routes }),
    })
    for (const entry of [{ primary: "soft-refusal/self" }, { primary: "b/new", judgeTimeoutMs: -1 }, { models: [] }]) {
      const response = await validate({ new: entry })
      assert.equal(response.status, 400)
      const details = await response.json()
      assert.ok(details.error && details.zh)
    }
    const valid = await validate({ other: { primary: "b/new", gatewayApiKey: "ignored" } })
    assert.equal(valid.status, 200)
    const saved = (await valid.json()).routes.other
    assert.equal(saved.primary, "b/new")
    assert.equal(saved.gatewayApiKey, undefined)
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), config)
    fs.writeFileSync(file, JSON.stringify({ ...config, historyWindow: 7 }))
    assert.equal((await validate({})).status, 409)
  }))

test("all declared static assets are served, with no CORS permission on the HTML entry", () =>
  withService(async ({ request }) => {
    for (const asset of ["index.html", "app.mjs", "bridge.js", "copy.js", "dialogs.mjs", "elements.mjs", "state.mjs", "groups.mjs", "style.css"]) {
      const response = await request("/" + asset, { headers: { origin: "null" } })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get("access-control-allow-origin"), asset === "index.html" ? null : "null")
      assert.ok((await response.text()).length > 50)
    }
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url)))
    assert.equal(pkg.version, "0.2.0")
    assert.deepEqual(pkg.magpie.permissions, ["providers:list"])
    for (const file of [pkg.magpie.page.file, pkg.magpie.page.icon, ...pkg.magpie.panels.map(p => p.file)]) {
      assert.ok(fs.existsSync(new URL("../" + file, import.meta.url)))
    }
  }))

test("trace view limits reads, skips torn rows and never returns reply excerpts or judge explanations", () =>
  withService(async ({ request, headers, dir }) => {
    const file = path.join(dir, "private-log")
    assert.deepEqual(readRecentTraces(file), [])
    const row = i => JSON.stringify({
      ts: new Date().toISOString(), route: "route-" + i, fallbackTriggered: true, servedModel: "b/backup",
      attempts: [{ model: "a/main", decision: "refusal", source: "llm_judge", visibleTextPreview: "sensitive", reason: "private" }],
    })
    fs.writeFileSync(file, ["X".repeat(530000), row(1), "{", row(2), "unfinished"].join("\n"))
    const payload = await (await request("/api/traces", { headers })).json()
    assert.deepEqual(payload.traces.map(x => x.route), ["route-2", "route-1"])
    assert.doesNotMatch(JSON.stringify(payload), /sensitive|private|reason|visibleTextPreview/)
    assert.equal(readRecentTraces(file, 1).length, 1)
  }))

test("sandboxed clients can authenticate without a preflight, never by URL alone", () =>
  withService(async ({ request, headers }) => {
    const token = headers["x-sr-token"]
    const post = (endpoint, body, origin = "null") => request("/api/" + endpoint, {
      method: "POST", headers: { origin, "content-type": "text/plain;charset=UTF-8" }, body: JSON.stringify(body),
    })
    assert.equal((await post("state", {})).status, 403)
    assert.equal((await post("state", { token }, "https://example.invalid")).status, 403)
    assert.equal((await request("/api/state?token=" + token)).status, 403)
    const state = await post("state", { token })
    assert.equal(state.status, 200)
    const { revision, routes } = await state.json()
    const result = await post("validate", { token, revision, routes })
    assert.equal(result.status, 200)
    assert.deepEqual(await result.json(), { routes })
    assert.equal((await post("traces", { token })).status, 200)
    assert.equal((await post("validate", { token, routes, revision, x: "x".repeat(65536) })).status, 413)
  }))
