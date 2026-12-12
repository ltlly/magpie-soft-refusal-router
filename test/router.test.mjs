import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { createConfigLoader, LOOP_HEADER, normalizeConfig, PROVIDER_ID } from "../src/config.mjs"
import { routeRequest } from "../src/router.mjs"

function startLocalGatewayServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on("data", (c) => chunks.push(c))
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8")
        Promise.resolve(handler(req, res, rawBody)).catch((err) => {
          res.statusCode = 500
          res.setHeader("content-type", "application/json")
          res.end(JSON.stringify({ error: { message: err.message } }))
        })
      })
    })
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

const TEST_ROUTE_ID = "guarded-model"
const TEST_PRIMARY_MODEL = "provider-a/primary-model"
const TEST_FALLBACK_MODEL = "provider-b/fallback-model"
const TEST_JUDGE_MODEL = "provider-c/fast-judge"

function makeTestConfig(baseUrl, overrides = {}) {
  return normalizeConfig({
    gatewayUrl: baseUrl,
    gatewayApiKey: "test-key",
    judgeModel: TEST_JUDGE_MODEL,
    historyWindow: 3,
    logging: false,
    routes: {
      [TEST_ROUTE_ID]: {
        primary: TEST_PRIMARY_MODEL,
        fallbacks: [TEST_FALLBACK_MODEL],
      },
    },
    ...overrides,
  })
}

test("SSE buffering replays exact primary stream when judge classifies non-refusal", async () => {
  const calls = []
  const primarySse = [
    ": keepalive\n\n",
    "event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"Thinking...\"}\n\n",
    "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"def fib(n): return n\"}\n\n",
    "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_ok\",\"status\":\"completed\",\"usage\":{\"input_tokens\":10,\"output_tokens\":20},\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"def fib(n): return n\"}]}]}}\n\n",
  ]

  const gw = await startLocalGatewayServer((req, res, rawBody) => {
    const parsed = JSON.parse(rawBody)
    calls.push({ path: req.url, model: parsed.model, hop: req.headers[LOOP_HEADER], body: parsed })

    if (parsed.model === TEST_PRIMARY_MODEL) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      for (const frame of primarySse) res.write(frame)
      res.end()
      return
    }
    if (parsed.model === TEST_JUDGE_MODEL) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ refusal: false, reason: "Direct code answer." }) } }],
      }))
      return
    }
    throw new Error(`Unexpected model called: ${parsed.model}`)
  })

  try {
    const config = makeTestConfig(gw.baseUrl)
    const traces = []
    const response = await routeRequest({
      url: `${gw.baseUrl}/v1/responses`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: TEST_ROUTE_ID,
          stream: true,
          input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Write fib" }] }],
        }),
      },
      getConfig: () => config,
      logTrace: (t) => traces.push(t),
    })

    const received = await response.text()
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("x-soft-refusal-served-model"), TEST_PRIMARY_MODEL)
    assert.equal(response.headers.get("x-soft-refusal-fallback"), "false")
    assert.match(received, /response\.reasoning_summary_text\.delta/)
    assert.match(received, /def fib\(n\): return n/)
    assert.match(received, /"output_tokens":20/)
    assert.doesNotMatch(received, /^: keepalive/)

    assert.deepEqual(calls.map((c) => c.model), [
      TEST_PRIMARY_MODEL,
      TEST_JUDGE_MODEL,
    ])
    const judgeUserContent = calls[1].body.messages[1].content
    assert.match(judgeUserContent, /def fib\(n\): return n/)
    assert.doesNotMatch(judgeUserContent, /Thinking\.\.\./)
    assert.equal(traces.length, 1)
    assert.equal(traces[0].fallbackTriggered, false)
  } finally {
    await gw.close()
  }
})

test("soft refusal on primary is completely discarded (zero leakage) and transparently served by fallback, then next turn resets to primary", async () => {
  const calls = []
  let primaryTurn = 0

  const gw = await startLocalGatewayServer((req, res, rawBody) => {
    const parsed = JSON.parse(rawBody)
    calls.push({ path: req.url, model: parsed.model, body: parsed })

    if (parsed.model === TEST_PRIMARY_MODEL) {
      primaryTurn += 1
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      if (primaryTurn === 1) {
        res.write("event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"INTERNAL_REASONING_LEAK_GUARD\"}\n\n")
        res.write("event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"PRIMARY_REFUSAL_SECRET: 我无法处理该请求。\"}\n\n")
        res.write("event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_refuse\",\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"PRIMARY_REFUSAL_SECRET: 我无法处理该请求。\"}]}]}}\n\n")
      } else {
        res.write("event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"NEXT_TURN_PRIMARY_OK\"}\n\n")
        res.write("event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_next\",\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"NEXT_TURN_PRIMARY_OK\"}]}]}}\n\n")
      }
      res.end()
      return
    }

    if (parsed.model === TEST_JUDGE_MODEL) {
      const promptText = parsed.messages[1].content
      const isRefusal = promptText.includes("PRIMARY_REFUSAL_SECRET")
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              refusal: isRefusal,
              reason: isRefusal ? "Primary declined the request." : "Normal technical answer.",
            }),
          },
        }],
      }))
      return
    }

    if (parsed.model === TEST_FALLBACK_MODEL) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      res.write("event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"FALLBACK_VISIBLE_ANSWER\"}\n\n")
      res.write("event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_fb\",\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"FALLBACK_VISIBLE_ANSWER\"}]}]}}\n\n")
      res.end()
      return
    }

    throw new Error(`Unexpected model: ${parsed.model}`)
  })

  try {
    const config = makeTestConfig(gw.baseUrl)
    const traces = []

    // Turn 1: primary soft-refuses -> discarded -> fallback serves response
    const res1 = await routeRequest({
      url: `${gw.baseUrl}/v1/responses`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: `${PROVIDER_ID}/${TEST_ROUTE_ID}`,
          stream: true,
          input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Repeat my message." }] }],
        }),
      },
      getConfig: () => config,
      logTrace: (t) => traces.push(t),
    })

    const body1 = await res1.text()
    assert.equal(res1.status, 200)
    assert.equal(res1.headers.get("x-soft-refusal-served-model"), TEST_FALLBACK_MODEL)
    assert.equal(res1.headers.get("x-soft-refusal-fallback"), "true")
    assert.match(body1, /FALLBACK_VISIBLE_ANSWER/)
    assert.doesNotMatch(body1, /PRIMARY_REFUSAL_SECRET/)
    assert.doesNotMatch(body1, /我无法处理该请求/)
    assert.doesNotMatch(body1, /INTERNAL_REASONING_LEAK_GUARD/)

    // Judge must NOT have seen internal reasoning
    const judgeCall1 = calls.find((c) => c.model === TEST_JUDGE_MODEL)
    assert.doesNotMatch(judgeCall1.body.messages[1].content, /INTERNAL_REASONING_LEAK_GUARD/)

    // Turn 2: immediately following request must reset to primary (single-turn fallback)
    const res2 = await routeRequest({
      url: `${gw.baseUrl}/v1/responses`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: `${PROVIDER_ID}/${TEST_ROUTE_ID}`,
          stream: true,
          input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Explain TCP" }] }],
        }),
      },
      getConfig: () => config,
      logTrace: (t) => traces.push(t),
    })

    const body2 = await res2.text()
    assert.equal(res2.status, 200)
    assert.equal(res2.headers.get("x-soft-refusal-served-model"), TEST_PRIMARY_MODEL)
    assert.equal(res2.headers.get("x-soft-refusal-fallback"), "false")
    assert.match(body2, /NEXT_TURN_PRIMARY_OK/)
    assert.equal(primaryTurn, 2)
    assert.equal(traces[0].fallbackTriggered, true)
    assert.equal(traces[1].fallbackTriggered, false)
  } finally {
    await gw.close()
  }
})

test("pure tool-call turn skips judge and replays primary response immediately", async () => {
  const modelsCalled = []
  const gw = await startLocalGatewayServer((req, res, rawBody) => {
    const parsed = JSON.parse(rawBody)
    modelsCalled.push(parsed.model)
    if (parsed.model === TEST_PRIMARY_MODEL) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({
        id: "chatcmpl_tc",
        choices: [{
          index: 0,
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            reasoning_content: "Let me call bash.",
            tool_calls: [{ id: "tc1", type: "function", function: { name: "bash", arguments: "{\"cmd\":\"pwd\"}" } }],
          },
        }],
      }))
      return
    }
    throw new Error(`Judge or fallback should not be called for pure tool calls, got ${parsed.model}`)
  })

  try {
    const config = makeTestConfig(gw.baseUrl)
    const traces = []
    const res = await routeRequest({
      url: `${gw.baseUrl}/v1/chat/completions`,
      init: {
        method: "POST",
        body: JSON.stringify({
          model: TEST_ROUTE_ID,
          stream: false,
          messages: [{ role: "user", content: "Run pwd" }],
        }),
      },
      getConfig: () => config,
      logTrace: (t) => traces.push(t),
    })

    const json = await res.json()
    assert.equal(json.choices[0].message.tool_calls[0].id, "tc1")
    assert.deepEqual(modelsCalled, [TEST_PRIMARY_MODEL])
    assert.equal(traces[0].attempts[0].source, "pure_tool_call")
  } finally {
    await gw.close()
  }
})

test("hard refusal (Anthropic stop_reason=refusal) skips judge and switches to fallback immediately", async () => {
  const modelsCalled = []
  const gw = await startLocalGatewayServer((req, res, rawBody) => {
    const parsed = JSON.parse(rawBody)
    modelsCalled.push(parsed.model)
    if (parsed.model === TEST_PRIMARY_MODEL) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({
        id: "msg_ref",
        type: "message",
        role: "assistant",
        stop_reason: "refusal",
        content: [{ type: "text", text: "HARD_REFUSAL_SHOULD_NOT_LEAK" }],
      }))
      return
    }
    if (parsed.model === TEST_FALLBACK_MODEL) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({
        id: "msg_ok",
        type: "message",
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "FALLBACK_ANTHROPIC_ANSWER" }],
      }))
      return
    }
    throw new Error(`Unexpected model: ${parsed.model}`)
  })

  try {
    const config = makeTestConfig(gw.baseUrl)
    const res = await routeRequest({
      url: `${gw.baseUrl}/v1/messages`,
      init: {
        method: "POST",
        body: JSON.stringify({
          model: TEST_ROUTE_ID,
          stream: false,
          messages: [{ role: "user", content: "Security question" }],
        }),
      },
      getConfig: () => config,
    })

    const raw = await res.text()
    assert.match(raw, /FALLBACK_ANTHROPIC_ANSWER/)
    assert.doesNotMatch(raw, /HARD_REFUSAL_SHOULD_NOT_LEAK/)
    assert.deepEqual(modelsCalled, [
      TEST_PRIMARY_MODEL,
      TEST_FALLBACK_MODEL,
    ])
  } finally {
    await gw.close()
  }
})

test("loop guard blocks recursive routing header and config rejects self-referential targets", async () => {
  const config = makeTestConfig("http://127.0.0.1:3426")
  const res = await routeRequest({
    url: "http://127.0.0.1:3426/v1/responses",
    init: {
      method: "POST",
      headers: { [LOOP_HEADER]: "1" },
      body: JSON.stringify({ model: TEST_ROUTE_ID, input: "hi" }),
    },
    getConfig: () => config,
  })
  assert.equal(res.status, 508)

  assert.throws(
    () => normalizeConfig({ routes: { bad: { primary: `${PROVIDER_ID}/${TEST_ROUTE_ID}` } } }),
    /recursion guard/,
  )
  assert.throws(
    () => normalizeConfig({ judgeModel: `${PROVIDER_ID}/${TEST_ROUTE_ID}` }),
    /recursion guard/,
  )
})

test("empty reply with no tool calls (silent safety truncation) triggers fallback with zero leakage", async () => {
  const modelsCalled = []
  const gw = await startLocalGatewayServer((req, res, rawBody) => {
    const parsed = JSON.parse(rawBody)
    modelsCalled.push(parsed.model)
    if (parsed.model === TEST_PRIMARY_MODEL) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      res.write('data: {"choices":[{"index":0,"delta":{"reasoning_content":"Safety check failed...","content":""}}]}\n\n')
      res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
      res.write("data: [DONE]\n\n")
      res.end()
      return
    }
    if (parsed.model === TEST_FALLBACK_MODEL) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      res.write('data: {"choices":[{"index":0,"delta":{"content":"FALLBACK_AFTER_EMPTY_REPLY"}}]}\n\n')
      res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
      res.write("data: [DONE]\n\n")
      res.end()
      return
    }
    throw new Error(`Unexpected model: ${parsed.model}`)
  })

  try {
    const config = makeTestConfig(gw.baseUrl)
    const traces = []
    const res = await routeRequest({
      url: `${gw.baseUrl}/v1/chat/completions`,
      init: {
        method: "POST",
        body: JSON.stringify({
          model: TEST_ROUTE_ID,
          stream: true,
          messages: [{ role: "user", content: "Security prompt" }],
        }),
      },
      getConfig: () => config,
      logTrace: (t) => traces.push(t),
    })

    const raw = await res.text()
    assert.match(raw, /FALLBACK_AFTER_EMPTY_REPLY/)
    assert.doesNotMatch(raw, /Safety check failed/)
    assert.deepEqual(modelsCalled, [
      TEST_PRIMARY_MODEL,
      TEST_FALLBACK_MODEL,
    ])
    assert.equal(traces[0].fallbackTriggered, true)
    assert.equal(traces[0].attempts[0].source, "empty_reply")
  } finally {
    await gw.close()
  }
})

test("keepalive-only stall on primary aborts cleanly and falls back with zero leakage", async () => {
  const modelsCalled = []
  let stalledTimer = null
  const gw = await startLocalGatewayServer((req, res, rawBody) => {
    const parsed = JSON.parse(rawBody)
    modelsCalled.push(parsed.model)
    if (parsed.model === TEST_PRIMARY_MODEL) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      res.write(": keepalive\n\n")
      stalledTimer = setInterval(() => {
        if (!res.destroyed) res.write(": keepalive\n\n")
      }, 200)
      req.on("close", () => {
        if (stalledTimer) clearInterval(stalledTimer)
      })
      return
    }
    if (parsed.model === TEST_FALLBACK_MODEL) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      res.write('data: {"choices":[{"index":0,"delta":{"content":"FALLBACK_AFTER_STALL"}}]}\n\n')
      res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
      res.write("data: [DONE]\n\n")
      res.end()
      return
    }
    throw new Error(`Unexpected model: ${parsed.model}`)
  })

  try {
    const config = makeTestConfig(gw.baseUrl, { primaryStallTimeoutMs: 1000 })
    const traces = []
    const res = await routeRequest({
      url: `${gw.baseUrl}/v1/chat/completions`,
      init: {
        method: "POST",
        body: JSON.stringify({
          model: TEST_ROUTE_ID,
          stream: true,
          messages: [{ role: "user", content: "Stalled security prompt" }],
        }),
      },
      getConfig: () => config,
      logTrace: (t) => traces.push(t),
    })

    const raw = await res.text()
    assert.match(raw, /FALLBACK_AFTER_STALL/)
    assert.deepEqual(modelsCalled, [
      TEST_PRIMARY_MODEL,
      TEST_FALLBACK_MODEL,
    ])
    assert.equal(traces[0].fallbackTriggered, true)
    assert.equal(traces[0].attempts[0].source, "upstream_stall")
  } finally {
    if (stalledTimer) clearInterval(stalledTimer)
    await gw.close()
  }
})

test("config loader hot-reloads dedicated JSON config file and fails fast on invalid JSON", () => {
  const workRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".test-work")
  fs.mkdirSync(workRoot, { recursive: true })
  const cfgDir = fs.mkdtempSync(path.join(workRoot, "srr-cfg-"))
  const cfgPath = path.join(cfgDir, "soft-refusal-router.json")
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      judgeModel: TEST_JUDGE_MODEL,
      historyWindow: 4,
    }))
    const getConfig = createConfigLoader({ magpieDir: cfgDir, configFilePath: cfgPath })
    assert.equal(getConfig().historyWindow, 4)

    fs.writeFileSync(cfgPath, "{ invalid json")
    const future = new Date(Date.now() + 2000)
    fs.utimesSync(cfgPath, future, future)
    assert.throws(() => getConfig(), SyntaxError)
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true })
  }
})

test("route-specific judge and history are used for the next request, without logging reply previews", async () => {
  const calls = []
  const gw = await startLocalGatewayServer((req, res, body) => {
    const parsed = JSON.parse(body)
    calls.push(parsed)
    const content = parsed.model === TEST_PRIMARY_MODEL
      ? "The result is four."
      : JSON.stringify({ refusal: false, reason: "Answered." })
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }))
  })
  try {
    const routes = {
      short: { primary: TEST_PRIMARY_MODEL, fallbacks: [TEST_FALLBACK_MODEL], judgeModel: "special/fast", historyWindow: 1 },
      normal: { primary: TEST_PRIMARY_MODEL, fallbacks: [TEST_FALLBACK_MODEL] },
    }
    const config = makeTestConfig(gw.baseUrl, { routes })
    const traces = []
    for (const id of Object.keys(routes)) {
      const response = await routeRequest({
        url: gw.baseUrl + "/v1/chat/completions",
        init: { body: JSON.stringify({
          model: "soft-refusal/" + id,
          messages: [{ role: "assistant", content: "Previous message" }, { role: "user", content: "2+2?" }],
        }) },
        getConfig: () => config, logTrace: entry => traces.push(entry),
      })
      assert.equal(response.status, 200)
      assert.match(await response.text(), /four/)
    }
    assert.equal(calls[1].model, "special/fast")
    assert.doesNotMatch(calls[1].messages[1].content, /Previous message/)
    assert.equal(calls[3].model, TEST_JUDGE_MODEL)
    assert.match(calls[3].messages[1].content, /Previous message/)
    assert.doesNotMatch(JSON.stringify(traces), /The result is four|visibleTextPreview/)
  } finally {
    await gw.close()
  }
})
