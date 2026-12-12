import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"
import { appendText, catalogMatches, commitDraft, draftOf, filterGroups, fullId, groupModels, moveItem, nextOptions } from "../src/editor.mjs"
import { normalizeConfig } from "../src/config.mjs"
import { editorState, parseGatewayModels } from "../src/ui-server.mjs"

function sample() {
  return editorState(normalizeConfig({
    judgeModel: "fast/flash",
    routes: {
      alpha: { name: "Alpha", primary: "demo/first", fallbacks: ["other/second", "demo/third"], variants: ["custom"] },
      beta: { primary: "demo/second", enabled: false },
    },
  }))
}

test("drafts do not mutate saved values and preserve inherited policies and metadata on rename", () => {
  const state = sample()
  const draft = draftOf(state, "alpha")
  draft.id = "renamed"
  draft.fallbacks = moveItem(draft.fallbacks, 1, -1)
  draft.historyWindow = 6
  draft.logging = false
  const next = commitDraft(state, "alpha", draft)
  assert.deepEqual(Object.keys(next), ["renamed", "beta"])
  assert.equal(state.routes.alpha.fallbacks[0], "other/second")
  assert.equal(next.renamed.fallbacks[0], "demo/third")
  assert.equal(next.renamed.historyWindow, 6)
  assert.equal(next.renamed.logging, false)
  assert.equal(next.renamed.judgeModel, undefined)
  assert.equal(next.renamed.judgeTimeoutMs, undefined)
  assert.deepEqual(next.renamed.variants, ["custom"])
  assert.equal(next.beta.enabled, false)
  assert.equal(fullId("renamed"), "soft-refusal/renamed")
})

test("a new group needs an unused ID, primary and judge", () => {
  const state = sample()
  const draft = draftOf(state)
  assert.throws(() => commitDraft(state, "", draft), /Invalid route ID/)
  draft.id = "beta"
  assert.throws(() => commitDraft(state, "", draft), /already in use/)
  draft.id = "delta"
  assert.throws(() => commitDraft(state, "", draft), /primary/)
  draft.primary = "demo/next"
  draft.judgeModel = ""
  assert.throws(() => commitDraft(state, "", draft), /judgeModel/)
  draft.judgeModel = "other/classifier"
  assert.equal(commitDraft(state, "", draft).delta.judgeModel, "other/classifier")
  draft.fallbacks.push("soft-refusal/delta")
  assert.throws(() => commitDraft(state, "", draft), /recursion/)
  draft.fallbacks = []
  draft.historyWindow = NaN
  assert.throws(() => commitDraft(state, "", draft), /historyWindow/)
})

test("fallback reordering is bounded, immutable and handles duplicate names", () => {
  const original = ["one", "two", "one"]
  assert.deepEqual(moveItem(original, 0, -1), original)
  assert.deepEqual(moveItem(original, 2, 1), original)
  assert.deepEqual(moveItem(original, 0, 1), ["two", "one", "one"])
  assert.deepEqual(original, ["one", "two", "one"])
})

test("provider and model searches are case insensitive and suppress the router", () => {
  const { models, exposed } = parseGatewayModels({ data: [
    { id: "b/one", display_name: "One" },
    { id: "b/one" },
    { id: "a/fast", display_name: "Flash Mini" },
    { id: "a/nested/id", display_name: "Flash Large" },
    { id: "soft-refusal/alpha" }, { id: "linked/soft-refusal/alpha" }, { id: "bad", owned_by: "soft-refusal" }, null, { id: "" },
  ] })
  assert.equal(models.length, 3)
  assert.deepEqual(exposed, ["soft-refusal/alpha"])
  const names = new Map([["a", "Example Vendor"]])
  const result = groupModels(models, names, "FLASH vendor")
  assert.deepEqual(result.map(p => p.id), ["a"])
  assert.deepEqual(result[0].models.map(m => m.id), ["a/nested/id", "a/fast"])
  assert.equal(groupModels([...models, { id: "soft-refusal/b", provider: "soft-refusal" }], names).length, 2)
  assert.deepEqual(groupModels(models, names, "not-present"), [])
  assert.equal(filterGroups(sample(), "THIRD")[0][0], "alpha")
  assert.equal(filterGroups(sample(), "flash").length, 2)
})

test("catalog check requires exactly the enabled IDs, including zero", () => {
  const { routes } = sample()
  assert.equal(catalogMatches(routes, ["soft-refusal/alpha"]), true)
  assert.equal(catalogMatches(routes, ["soft-refusal/beta"]), false)
  assert.equal(catalogMatches(routes, ["soft-refusal/alpha", "soft-refusal/beta"]), false)
  assert.equal(catalogMatches({}, []), true)
})

test("saving preserves non-editor options and checks UTF-8 byte size", () => {
  const original = { uiPort: 4321, anotherSetting: true, routes: { old: {} } }
  assert.deepEqual(nextOptions(original, {}), { uiPort: 4321, anotherSetting: true, routes: {} })
  assert.throws(() => nextOptions(original, { a: { name: "组".repeat(23000) } }), /64 KiB/)
})

test("untrusted labels stay text, and page scripts never use HTML injection sinks", () => {
  const value = '<img src=x onerror="throw 1"> & <script>alert(1)</script>'
  const state = sample()
  const draft = draftOf(state, "alpha")
  draft.name = value
  const text = commitDraft(state, "alpha", draft).alpha.name
  const target = []
  appendText({ ownerDocument: { createTextNode: data => ({ nodeType: 3, data }) }, append: node => target.push(node) }, text)
  assert.deepEqual(target, [{ nodeType: 3, data: value }])
  for (const dir of ["page", "ui"]) {
    const folder = new URL(`../${dir}/`, import.meta.url)
    for (const file of fs.readdirSync(folder).filter(f => /\.m?js$/.test(f))) {
      assert.doesNotMatch(fs.readFileSync(new URL(file, folder), "utf8"),
        /innerHTML|outerHTML|insertAdjacentHTML|document\.write\(|\beval\(/)
    }
  }
})

test("a remote Magpie group can neither be selected nor keep the local catalog pending", () => {
  const linked = { id: "remote/other/soft-refusal/route", provider: "remote", name: "Linked" }
  const valid = { id: "remote/soft-refusal-detector", provider: "remote", name: "Detector" }
  const { exposed, models } = parseGatewayModels({ data: [linked, valid] })
  assert.equal(catalogMatches({}, exposed), true)
  assert.deepEqual(models.map(m => m.id), [valid.id])
  assert.deepEqual(groupModels([linked, valid], new Map())[0].models, [valid])
  const draft = draftOf(sample(), "alpha")
  draft.judgeModel = linked.id
  assert.throws(() => commitDraft(sample(), "alpha", draft), /recursion guard/)
})

test("pasting a full model ID ranks it above a forwarded copy with the same suffix", () => {
  const choices = [
    { provider: "a", name: "Another", id: "a/b/model" },
    { provider: "b", name: "Alt", id: "b/model-large" },
    { provider: "b", name: "Main", id: "b/model" },
  ]
  assert.equal(groupModels(choices, new Map(), "b/model")[0].models[0].id, "b/model")
})
