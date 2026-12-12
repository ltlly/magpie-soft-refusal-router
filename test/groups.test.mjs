import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createConfigLoader, normalizeConfig } from "../src/config.mjs"
import { normalizeRoutes, validateRouteId } from "../src/groups.mjs"
import { createTraceLogger, routeRequest } from "../src/router.mjs"
import plugin from "../src/index.mjs"

const judge = "vendor/flash"
const base = { primary: "vendor/main", fallbacks: ["b/second", "c/last"] }
const spec = "github:example/magpie-soft-refusal-router"

async function inDirectory(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "groups-"))
  function write(name, body) {
    const file = path.join(dir, name)
    fs.writeFileSync(file, JSON.stringify(body))
    // Even replacements with identical timestamps must be detected.
    fs.utimesSync(file, 1000000, 1000000)
  }
  const legacy = value => write("soft-refusal-router.json", value)
  const native = options => write("plugins.json", { plugins: [
    { spec: spec + "-other", options: { historyWindow: 99 } },
    { spec, options },
  ] })
  try {
    await run({ dir, legacy, native })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test("a clean install advertises zero models and still supports keyless login", () =>
  inDirectory(async ({ dir }) => {
    const hooks = await plugin({ directory: dir }, { uiServer: false })
    assert.deepEqual(await hooks.provider.models(), {})
    const cfg = {}
    await hooks.config(cfg)
    assert.deepEqual(cfg.provider["soft-refusal"].models, {})
    assert.equal(hooks.auth.methods[0].keyless, true)
    assert.equal((await hooks.auth.methods[0].authorize()).type, "success")
  }))

test("native options override legacy fields, preserve hidden defaults and clear without stale state", () =>
  inDirectory(({ dir, legacy, native }) => {
    const read = createConfigLoader({ magpieDir: dir, pluginOptions: { historyWindow: 6 }, env: {} })
    legacy({ historyWindow: 4, judgeModel: judge, judgeTimeoutMs: 7000,
      routes: { a: { models: ["vendor/main", "b/second", "c/last"] } } })
    assert.equal(read().historyWindow, 6)
    assert.equal(read().routes.a.primary, base.primary)
    assert.deepEqual(read().routes.a.fallbacks, base.fallbacks)
    native({ historyWindow: 7 })
    assert.equal(read().historyWindow, 7)
    assert.equal(read().routes.a.primary, base.primary)
    native({ routes: { b: base } })
    assert.deepEqual(Object.keys(read().routes), ["b"])
    assert.equal(read().judgeTimeoutMs, 7000)
    native({ routes: {} })
    assert.deepEqual(read().routes, {})
    native(undefined)
    assert.equal(read().historyWindow, 4)
    assert.ok(read().routes.a)
    legacy({ historyWindow: 5, judgeModel: judge, routes: { c: base } })
    assert.equal(read().historyWindow, 5)
    assert.ok(read().routes.c)
  }))

test("both model hooks relist on add, rename, disable and deletion without mutating caller config", () =>
  inDirectory(async ({ dir, native }) => {
    const hooks = await plugin({ directory: dir }, { uiServer: false })
    async function check(routes, ids) {
      native({ routes, judgeModel: judge })
      const cfg = { provider: { other: { name: "Unrelated" } } }
      await hooks.config(cfg)
      assert.equal(cfg.provider.other.name, "Unrelated")
      const fromConfig = cfg.provider["soft-refusal"].models
      const fromHook = await hooks.provider.models()
      assert.deepEqual(Object.keys(fromConfig), ids)
      assert.deepEqual(Object.keys(fromHook), ids)
      for (const id of ids) {
        assert.equal(fromHook[id].id, id)
        assert.equal(fromConfig[id].name, fromHook[id].name)
        assert.equal(fromHook[id].providerID, "soft-refusal")
        assert.deepEqual(fromHook[id].limit, fromConfig[id].limit)
        assert.deepEqual(fromHook[id].variants, fromConfig[id].variants)
      }
      return fromHook
    }
    const custom = { ...base, name: "Group A", contextWindow: 32768, variants: ["short"], reasoning: false }
    const models = await check({ a: custom, b: base }, ["a", "b"])
    assert.equal(models.a.limit.context, 32768)
    assert.equal(models.a.capabilities.reasoning, false)
    assert.deepEqual(models.a.variants, { short: {} })
    await check({ c: custom, b: { ...base, enabled: false } }, ["c"])
    await check({}, [])
  }))

test("recursive references are rejected in every role and both chain formats", () => {
  for (const id of ["soft-refusal", " soft-refusal/a ", "SOFT-REFUSAL/b", "linked/soft-refusal/a", "a/b/Soft-Refusal/c"]) {
    for (const bad of [{ primary: id }, { ...base, fallbacks: [id] }, { models: ["a/b", id] }, { ...base, judgeModel: id }]) {
      assert.throws(() => normalizeRoutes({ a: bad }, judge), /recursion guard/)
    }
    assert.throws(() => normalizeConfig({ judgeModel: id }), /recursion guard/)
  }
})

test("reject empty targets, ambiguous input, invalid IDs, invalid flags and timer overflows", () => {
  for (const id of ["", " bad", ".a", "a/b", "a b", "中文", "__proto__", "a".repeat(65)]) {
    assert.throws(() => validateRouteId(id), error => error.zh.includes("ID"))
  }
  for (const bad of [null, [], {}, { models: [] }, { models: ["", "a/b"] }, { ...base, models: ["a/b"] },
    { ...base, fallbacks: "x" }, { ...base, fallbacks: [" "] }, { ...base, fallbacks: [2] },
    { ...base, enabled: "false" }, { ...base, logging: 0 }, { ...base, historyWindow: 0 },
    { ...base, primaryStallTimeoutMs: 999 }, { ...base, judgeTimeoutMs: 2147483648 },
    { ...base, judgeModel: " " }, { ...base, judgeModel: false }]) {
    assert.throws(() => normalizeRoutes({ a: bad }, judge))
  }
  for (const bad of [{ routes: [] }, { routes: null }, { historyWindow: "2" }, { judgeTimeoutMs: NaN },
    { uiPort: 70000 }, { upstreamTimeoutMs: Infinity }, { maxCharsPerReply: 199 }, { primaryStallTimeoutMs: 1.5 }]) {
    assert.throws(() => normalizeConfig(bad))
  }
  assert.throws(() => normalizeRoutes({ a: base }), /judge/)
  assert.doesNotThrow(() => normalizeRoutes({ "group-1.2": { ...base, judgeModel: judge } }))
})

test("a bad edit is rejected and a corrected file works on the next read", () =>
  inDirectory(({ dir, native }) => {
    const read = createConfigLoader({ magpieDir: dir, env: {} })
    native({ judgeModel: judge, routes: { a: base } })
    assert.equal(read().routes.a.primary, base.primary)
    native({ judgeModel: judge, routes: { a: { ...base, primary: "" } } })
    assert.throws(read, /primary/)
    native({ judgeModel: judge, routes: { a: { ...base, primary: "vendor/new" } } })
    assert.equal(read().routes.a.primary, "vendor/new")
  }))

test("disabled and inherited object property names never trigger an upstream request", async () => {
  const config = normalizeConfig({ judgeModel: judge, routes: { off: { ...base, enabled: false } } })
  for (const model of ["soft-refusal/off", "toString", "constructor", "__proto__"]) {
    await assert.rejects(routeRequest({
      url: "http://localhost/v1/chat/completions", init: { body: JSON.stringify({ model }) }, getConfig: () => config,
      fetchImpl: () => assert.fail("Unexpected upstream request"),
    }), /disabled|unknown route/)
  }
})

test("per-group logging can override both global states", () => inDirectory(({ dir }) => {
  const config = normalizeConfig({ judgeModel: judge, routes: {
    quiet: { ...base, logging: false }, verbose: { ...base, logging: true }, inherited: base,
  } }, { magpieDir: dir })
  const log = createTraceLogger(() => config, false)
  log({ route: "quiet" })
  log({ route: "inherited" })
  config.logging = false
  log({ route: "inherited" })
  log({ route: "verbose" })
  const lines = fs.readFileSync(config.logFile, "utf8").trim().split("\n")
  assert.deepEqual(lines.map(s => JSON.parse(s).route), ["inherited", "verbose"])
}))
