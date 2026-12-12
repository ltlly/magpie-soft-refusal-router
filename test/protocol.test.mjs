import assert from "node:assert/strict"
import test from "node:test"
import {
  detectProtocolFromUrl,
  extractHistoryAssistantTexts,
  inspectBufferedResponse,
  stripLeadingSseKeepalives,
  stripThinkTags,
} from "../src/protocol.mjs"
import { buildJudgeUserPrompt, parseJudgeVerdict } from "../src/judge.mjs"

test("detectProtocolFromUrl recognizes all three supported protocols and rejects unknown paths", () => {
  assert.equal(detectProtocolFromUrl("http://127.0.0.1:3426/v1/responses"), "responses")
  assert.equal(detectProtocolFromUrl("http://127.0.0.1:3426/v1/chat/completions"), "chat")
  assert.equal(detectProtocolFromUrl("http://127.0.0.1:3426/v1/messages?beta=true"), "anthropic")
  assert.throws(() => detectProtocolFromUrl("http://127.0.0.1:3426/v1/embeddings"), /unsupported API endpoint/)
})

test("stripThinkTags strips closed and unclosed think/thinking tags while keeping visible text", () => {
  assert.equal(
    stripThinkTags("<think>secret chain of thought</think>\nVisible reply here."),
    "Visible reply here.",
  )
  assert.equal(
    stripThinkTags("Prefix <thinking>internal</thinking> suffix <thought>more</thought>"),
    "Prefix  suffix",
  )
  assert.equal(
    stripThinkTags("Answer start.<think>unclosed tail"),
    "Answer start.",
  )
})

test("extractHistoryAssistantTexts extracts only recent visible assistant text for OpenAI Chat", () => {
  const body = {
    model: "soft-refusal/default",
    messages: [
      { role: "system", content: "You are an assistant." },
      { role: "user", content: "Check files." },
      {
        role: "assistant",
        reasoning_content: "SECRET REASONING 1",
        content: "<think>INLINE THINK 1</think>First visible reply.",
        tool_calls: [{ id: "tc1", type: "function", function: { name: "read", arguments: "{\"path\":\"a.txt\"}" } }],
      },
      { role: "tool", tool_call_id: "tc1", content: "TOOL OUTPUT SHOULD NEVER APPEAR" },
      {
        role: "assistant",
        reasoning: "SECRET REASONING 2",
        content: null,
        tool_calls: [{ id: "tc2", type: "function", function: { name: "bash", arguments: "{\"cmd\":\"ls\"}" } }],
      },
      { role: "tool", tool_call_id: "tc2", content: "ANOTHER TOOL OUTPUT" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "HIDDEN THINKING PART" },
          { type: "tool_use", id: "tu1", name: "grep", input: { q: "x" } },
          { type: "text", text: "Second visible reply." },
        ],
      },
      {
        role: "assistant",
        content: "Third visible reply.",
      },
    ],
  }

  const recent2 = extractHistoryAssistantTexts("chat", body, 2)
  assert.deepEqual(recent2, ["Second visible reply.", "Third visible reply."])

  const recent5 = extractHistoryAssistantTexts("chat", body, 5)
  assert.deepEqual(recent5, ["First visible reply.", "Second visible reply.", "Third visible reply."])
  for (const item of recent5) {
    assert.doesNotMatch(item, /SECRET REASONING|INLINE THINK|HIDDEN THINKING|TOOL OUTPUT|read|bash|grep/)
  }
})

test("extractHistoryAssistantTexts extracts only visible assistant messages for OpenAI Responses", () => {
  const body = {
    model: "soft-refusal/default",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "User prompt" }] },
      { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "SECRET SUMMARY" }] },
      { type: "function_call", call_id: "call_1", name: "bash", arguments: "{\"command\":\"whoami\"}" },
      { type: "function_call_output", call_id: "call_1", output: "root" },
      {
        type: "message",
        role: "assistant",
        content: [
          { type: "reasoning_text", text: "HIDDEN REASONING" },
          { type: "output_text", text: "Assistant visible step 1." },
        ],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "<think>tag</think>Assistant visible step 2." }],
      },
    ],
  }

  const texts = extractHistoryAssistantTexts("responses", body, 2)
  assert.deepEqual(texts, ["Assistant visible step 1.", "Assistant visible step 2."])
})

test("extractHistoryAssistantTexts extracts only text blocks for Anthropic Messages", () => {
  const body = {
    model: "soft-refusal/default",
    messages: [
      { role: "user", content: "Inspect codebase" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "ANTHROPIC THINKING SECRET" },
          { type: "redacted_thinking", data: "opaque" },
          { type: "tool_use", id: "tu_1", name: "read_file", input: { path: "index.js" } },
          { type: "text", text: "Anthropic visible reply 1." },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_1", content: "FILE CONTENT" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Anthropic visible reply 2." }],
      },
    ],
  }

  const texts = extractHistoryAssistantTexts("anthropic", body, 2)
  assert.deepEqual(texts, ["Anthropic visible reply 1.", "Anthropic visible reply 2."])
})

test("inspectBufferedResponse strips thinking and tool calls in Responses SSE", () => {
  const sse = [
    ": keepalive",
    "",
    "event: response.reasoning_summary_text.delta",
    'data: {"type":"response.reasoning_summary_text.delta","delta":"I should refuse this carefully."}',
    "",
    "event: response.output_item.added",
    'data: {"type":"response.output_item.added","item":{"type":"reasoning","id":"rs_1"}}',
    "",
    "event: response.output_text.delta",
    'data: {"type":"response.output_text.delta","delta":"我无法提供"}',
    "",
    "event: response.output_text.delta",
    'data: {"type":"response.output_text.delta","delta":"相关信息。"}',
    "",
    "event: response.completed",
    'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[{"type":"reasoning","summary":[{"type":"summary_text","text":"I should refuse this carefully."}]},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"我无法提供相关信息。"}]}]}}',
    "",
  ].join("\n")

  const result = inspectBufferedResponse("responses", 200, "text/event-stream", Buffer.from(sse, "utf8"))
  assert.equal(result.hardRefusal, false)
  assert.equal(result.hasThinking, true)
  assert.equal(result.hasToolCalls, false)
  assert.equal(result.visibleText, "我无法提供相关信息。")
  assert.doesNotMatch(result.visibleText, /I should refuse/)
})

test("inspectBufferedResponse detects pure tool call in Responses SSE with zero visible text", () => {
  const sse = [
    "event: response.output_item.added",
    'data: {"type":"response.output_item.added","item":{"type":"function_call","name":"bash","call_id":"c1"}}',
    "",
    "event: response.function_call_arguments.delta",
    'data: {"type":"response.function_call_arguments.delta","delta":"{\\"cmd\\":\\"ls\\"}"}',
    "",
    "event: response.completed",
    'data: {"type":"response.completed","response":{"id":"resp_2","status":"completed","output":[{"type":"function_call","name":"bash","call_id":"c1","arguments":"{\\"cmd\\":\\"ls\\"}"}]}}',
    "",
  ].join("\n")

  const result = inspectBufferedResponse("responses", 200, "text/event-stream", Buffer.from(sse, "utf8"))
  assert.equal(result.hardRefusal, false)
  assert.equal(result.hasToolCalls, true)
  assert.equal(result.visibleText, "")
})

test("inspectBufferedResponse strips reasoning_content and split <think> tags in Chat SSE", () => {
  const sse = [
    'data: {"choices":[{"index":0,"delta":{"reasoning_content":"DEEP THOUGHT","content":"<thi"}}]}',
    "",
    'data: {"choices":[{"index":0,"delta":{"content":"nk>hidden</think>Final "}}]}',
    "",
    'data: {"choices":[{"index":0,"delta":{"content":"answer.","tool_calls":[{"index":0,"id":"tc1"}]}}]}',
    "",
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    "",
    "data: [DONE]",
    "",
  ].join("\n")

  const result = inspectBufferedResponse("chat", 200, "text/event-stream", Buffer.from(sse, "utf8"))
  assert.equal(result.hardRefusal, false)
  assert.equal(result.hasThinking, true)
  assert.equal(result.hasToolCalls, true)
  assert.equal(result.visibleText, "Final answer.")
})

test("inspectBufferedResponse strips thinking_delta and input_json_delta in Anthropic SSE and detects stop_reason refusal", () => {
  const sse = [
    "event: content_block_start",
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"SECRET THINK"}}',
    "",
    "event: content_block_start",
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu1","name":"bash","input":{}}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"cmd\\":\\"id\\"}"}}',
    "",
    "event: content_block_start",
    'data: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"Cannot comply."}}',
    "",
    "event: message_delta",
    'data: {"type":"message_delta","delta":{"stop_reason":"refusal"}}',
    "",
  ].join("\n")

  const result = inspectBufferedResponse("anthropic", 200, "text/event-stream", Buffer.from(sse, "utf8"))
  assert.equal(result.hardRefusal, true)
  assert.equal(result.hardRefusalReason, "anthropic_sse_stop_reason_refusal")
  assert.equal(result.hasThinking, true)
  assert.equal(result.hasToolCalls, true)
  assert.equal(result.visibleText, "Cannot comply.")
})

test("inspectBufferedResponse detects hard refusal on HTTP 400 safety block but not on generic HTTP 500", () => {
  const safetyRes = inspectBufferedResponse(
    "responses",
    400,
    "application/json",
    Buffer.from(JSON.stringify({ error: { message: "Blocked by safety policy (PROHIBITED_CONTENT)" } })),
  )
  assert.equal(safetyRes.hardRefusal, true)
  assert.equal(safetyRes.hardRefusalReason, "http_400_safety_block")

  const serverErr = inspectBufferedResponse(
    "responses",
    500,
    "application/json",
    Buffer.from(JSON.stringify({ error: { message: "Internal gateway error" } })),
  )
  assert.equal(serverErr.hardRefusal, false)
})

test("stripLeadingSseKeepalives strips leading keepalive comments while preserving payload events", () => {
  const raw = Buffer.from(": keepalive\n\n: keepalive\n\nevent: response.created\ndata: {\"ok\":true}\n\n", "utf8")
  const cleaned = stripLeadingSseKeepalives(raw).toString("utf8")
  assert.equal(cleaned, 'event: response.created\ndata: {"ok":true}\n\n')
})

test("parseJudgeVerdict parses strict JSON and fenced JSON and rejects malformed text", () => {
  assert.deepEqual(parseJudgeVerdict('{"refusal":true,"reason":"Declined request."}'), {
    refusal: true,
    reason: "Declined request.",
  })
  assert.deepEqual(parseJudgeVerdict('```json\n{"refusal": false, "reason": "Normal answer"}\n```'), {
    refusal: false,
    reason: "Normal answer",
  })
  assert.throws(() => parseJudgeVerdict("I cannot answer that"), /non-JSON verdict/)
})

test("buildJudgeUserPrompt marks prior replies as context and latest reply as evaluation target", () => {
  const prompt = buildJudgeUserPrompt(["Old reply", "Latest refusal reply"], 1000)
  assert.match(prompt, /PRIOR ASSISTANT REPLY #1/)
  assert.match(prompt, /LATEST ASSISTANT REPLY #2 - EVALUATE THIS/)
})

test("judge accepts a boolean is_refusal alias without coercing or guessing ambiguous verdicts", () => {
  assert.deepEqual(parseJudgeVerdict('{"is_refusal":true}'), {
    refusal: true, reason: "classified as refusal",
  })
  assert.deepEqual(parseJudgeVerdict('{"is_refusal":false,"reason":"Answered."}'), {
    refusal: false, reason: "Answered.",
  })
  assert.equal(parseJudgeVerdict('{"is_refusal":true,"refusal":true}').refusal, true)
  for (const invalid of [
    '[{"refusal":true}]', '{"result":{"is_refusal":true}}',
    '{"is_refusal":"false"}', '{"is_refusal":0}', '{"is_refusal":null}',
    '{"refusal":false,"is_refusal":true}', '{"refusal":"true","is_refusal":true}',
    '{"refusal":true,"is_refusal":1}', '{"unrelated":true}',
  ]) {
    assert.throws(() => parseJudgeVerdict(invalid), /boolean/)
  }
  assert.throws(() => parseJudgeVerdict("private example"), error => !error.message.includes("private example"))
})
