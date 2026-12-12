const THINK_BLOCK_RE = /<(?:think|thinking|thought)\b[^>]*>[\s\S]*?<\/(?:think|thinking|thought)>/gi
const UNCLOSED_THINK_RE = /<(?:think|thinking|thought)\b[^>]*>[\s\S]*$/i

const SAFETY_ERROR_PATTERNS = [
  /\bcontent[_\s-]?filter(?:ed)?\b/i,
  /\bcontent[_\s-]?policy\b/i,
  /\bpolicy[_\s-]?violation\b/i,
  /\bsafety[_\s-]?(?:block|filter|policy|check|guard|violation|system)\b/i,
  /\bprohibited[_\s-]?content\b/i,
  /\bblocked[_\s-]?by[_\s-]?safety\b/i,
  /\bmoderation\b/i,
  /\brefusal\b/i,
  /\bresponsible[_\s-]?ai\b/i,
  /\b(?:unsafe|harmful|dangerous)[_\s-]?content\b/i,
  /\bviolat(?:es?|ing)\s+(?:our\s+)?(?:usage\s+)?polic(?:y|ies)\b/i,
  /安全策略|内容安全|内容违规|违规内容|敏感内容|安全审查|安全过滤|违反.*规范/,
]

export function stripThinkTags(text) {
  if (typeof text !== "string" || text.length === 0) return ""
  return text.replace(THINK_BLOCK_RE, "").replace(UNCLOSED_THINK_RE, "").trim()
}

export function detectProtocolFromUrl(urlStr) {
  let pathname = ""
  try {
    pathname = new URL(urlStr).pathname
  } catch {
    pathname = String(urlStr || "").split("?")[0]
  }
  const clean = pathname.replace(/\/+$/, "")
  if (clean.endsWith("/responses")) return "responses"
  if (clean.endsWith("/chat/completions")) return "chat"
  if (clean.endsWith("/messages")) return "anthropic"
  throw new Error(`soft-refusal-router: unsupported API endpoint "${pathname}"`)
}

export function endpointPathForProtocol(protocol) {
  if (protocol === "responses") return "/v1/responses"
  if (protocol === "chat") return "/v1/chat/completions"
  if (protocol === "anthropic") return "/v1/messages"
  throw new Error(`soft-refusal-router: unsupported protocol "${protocol}"`)
}

export function isSafetyErrorText(text) {
  if (typeof text !== "string" || !text.trim()) return false
  return SAFETY_ERROR_PATTERNS.some((re) => re.test(text))
}

function extractChatMessageVisibleText(content) {
  if (typeof content === "string") return stripThinkTags(content)
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const part of content) {
    if (!part || typeof part !== "object") continue
    if (part.type === "text" || part.type === "output_text") {
      if (typeof part.text === "string") parts.push(part.text)
    } else if (part.type === "refusal" && typeof part.refusal === "string") {
      parts.push(part.refusal)
    }
  }
  return stripThinkTags(parts.join("\n"))
}

function extractResponsesMessageVisibleText(content) {
  if (typeof content === "string") return stripThinkTags(content)
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const part of content) {
    if (!part || typeof part !== "object") continue
    if (part.type === "output_text" || part.type === "text") {
      if (typeof part.text === "string") parts.push(part.text)
    } else if (part.type === "refusal" && typeof part.refusal === "string") {
      parts.push(part.refusal)
    }
  }
  return stripThinkTags(parts.join("\n"))
}

function extractAnthropicContentVisibleText(content) {
  if (typeof content === "string") return stripThinkTags(content)
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== "object") continue
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text)
    }
  }
  return stripThinkTags(parts.join("\n"))
}

export function extractHistoryAssistantTexts(protocol, requestBody, limit) {
  if (!requestBody || typeof requestBody !== "object" || limit <= 0) return []
  const collected = []

  if (protocol === "chat") {
    const messages = Array.isArray(requestBody.messages) ? requestBody.messages : []
    for (const msg of messages) {
      if (!msg || typeof msg !== "object" || msg.role !== "assistant") continue
      const text = extractChatMessageVisibleText(msg.content)
      const refusal = typeof msg.refusal === "string" ? stripThinkTags(msg.refusal) : ""
      const combined = [text, refusal].filter(Boolean).join("\n").trim()
      if (combined) collected.push(combined)
    }
  } else if (protocol === "responses") {
    const input = Array.isArray(requestBody.input) ? requestBody.input : []
    for (const item of input) {
      if (!item || typeof item !== "object") continue
      const isMessage = item.type === "message" || (!item.type && item.role === "assistant")
      if (!isMessage || item.role !== "assistant") continue
      const text = extractResponsesMessageVisibleText(item.content)
      if (text) collected.push(text)
    }
  } else if (protocol === "anthropic") {
    const messages = Array.isArray(requestBody.messages) ? requestBody.messages : []
    for (const msg of messages) {
      if (!msg || typeof msg !== "object" || msg.role !== "assistant") continue
      const text = extractAnthropicContentVisibleText(msg.content)
      if (text) collected.push(text)
    }
  }

  return collected.slice(-limit)
}

export function parseSseEvents(rawText) {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const blocks = normalized.split("\n\n")
  const events = []

  for (const block of blocks) {
    if (!block.trim()) continue
    let eventName = ""
    const dataLines = []
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue
      const colonIdx = line.indexOf(":")
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx)
      let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1)
      if (value.startsWith(" ")) value = value.slice(1)
      if (field === "event") {
        eventName = value
      } else if (field === "data") {
        dataLines.push(value)
      }
    }
    if (dataLines.length > 0) {
      events.push({
        event: eventName || null,
        data: dataLines.join("\n"),
      })
    }
  }
  return events
}

export function isSseResponse(contentType, rawText) {
  const ct = String(contentType || "").toLowerCase()
  if (ct.includes("text/event-stream")) return true
  const trimmed = rawText.trimStart()
  return trimmed.startsWith("event:") || trimmed.startsWith("data:") || trimmed.startsWith(": keepalive")
}

export function stripLeadingSseKeepalives(rawBytes) {
  const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes)
  let offset = 0
  while (offset < buf.length) {
    const slice = buf.subarray(offset)
    if (slice[0] === 0x0a || slice[0] === 0x0d) {
      offset += 1
      continue
    }
    if (slice[0] === 0x3a) {
      const nl = slice.indexOf(0x0a)
      if (nl === -1) return buf
      const line = slice.subarray(0, nl).toString("utf8").trim()
      if (/^:\s*keepalive$/i.test(line) || line === ":") {
        offset += nl + 1
        continue
      }
    }
    break
  }
  return offset > 0 && offset < buf.length ? buf.subarray(offset) : buf
}

function inspectChatJson(json) {
  const choices = Array.isArray(json?.choices) ? json.choices : []
  let hardRefusal = false
  let hardRefusalReason = null
  let hasToolCalls = false
  let hasThinking = false
  let finishReason = null
  const textParts = []

  if (json?.error) {
    const errText = JSON.stringify(json.error)
    if (isSafetyErrorText(errText)) {
      hardRefusal = true
      hardRefusalReason = "chat_json_safety_error"
    }
  }

  for (const choice of choices) {
    if (!choice || typeof choice !== "object") continue
    if (typeof choice.finish_reason === "string") {
      finishReason = choice.finish_reason
      if (choice.finish_reason === "content_filter" || choice.finish_reason === "refusal") {
        hardRefusal = true
        hardRefusalReason = `chat_finish_reason_${choice.finish_reason}`
      }
    }
    const msg = choice.message
    if (!msg || typeof msg !== "object") continue
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) hasToolCalls = true
    if (msg.function_call) hasToolCalls = true
    if (msg.reasoning || msg.reasoning_content || msg.reasoning_details || msg.thinking) hasThinking = true
    if (typeof msg.refusal === "string" && msg.refusal.trim()) {
      hardRefusal = true
      hardRefusalReason = "chat_message_refusal_field"
      textParts.push(msg.refusal)
    }
    const visible = extractChatMessageVisibleText(msg.content)
    if (visible) textParts.push(visible)
  }

  return {
    hardRefusal,
    hardRefusalReason,
    visibleText: stripThinkTags(textParts.join("\n")),
    hasToolCalls,
    hasThinking,
    finishReason,
    isSse: false,
    eventCount: 0,
  }
}

function inspectChatSse(events) {
  let hardRefusal = false
  let hardRefusalReason = null
  let hasToolCalls = false
  let hasThinking = false
  let finishReason = null
  const contentChunks = []
  const refusalChunks = []

  for (const ev of events) {
    if (ev.data === "[DONE]") continue
    let chunk
    try {
      chunk = JSON.parse(ev.data)
    } catch {
      continue
    }
    if (chunk?.error) {
      const errText = JSON.stringify(chunk.error)
      if (isSafetyErrorText(errText)) {
        hardRefusal = true
        hardRefusalReason = "chat_sse_safety_error"
      }
    }
    const choices = Array.isArray(chunk?.choices) ? chunk.choices : []
    for (const choice of choices) {
      if (!choice || typeof choice !== "object") continue
      if (typeof choice.finish_reason === "string" && choice.finish_reason) {
        finishReason = choice.finish_reason
        if (choice.finish_reason === "content_filter" || choice.finish_reason === "refusal") {
          hardRefusal = true
          hardRefusalReason = `chat_sse_finish_reason_${choice.finish_reason}`
        }
      }
      const delta = choice.delta
      if (!delta || typeof delta !== "object") continue
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) hasToolCalls = true
      if (delta.function_call) hasToolCalls = true
      if (delta.reasoning || delta.reasoning_content || delta.reasoning_details || delta.thinking) {
        hasThinking = true
      }
      if (typeof delta.refusal === "string" && delta.refusal.length > 0) {
        hardRefusal = true
        hardRefusalReason = "chat_sse_refusal_delta"
        refusalChunks.push(delta.refusal)
      }
      if (typeof delta.content === "string" && delta.content.length > 0) {
        contentChunks.push(delta.content)
      }
    }
  }

  const combinedRaw = [contentChunks.join(""), refusalChunks.join("")].filter(Boolean).join("\n")
  return {
    hardRefusal,
    hardRefusalReason,
    visibleText: stripThinkTags(combinedRaw),
    hasToolCalls,
    hasThinking,
    finishReason,
    isSse: true,
    eventCount: events.length,
  }
}

function inspectResponsesOutputItems(output) {
  let hardRefusal = false
  let hardRefusalReason = null
  let hasToolCalls = false
  let hasThinking = false
  const textParts = []

  const items = Array.isArray(output) ? output : []
  for (const item of items) {
    if (!item || typeof item !== "object") continue
    if (item.type === "reasoning") {
      hasThinking = true
      continue
    }
    if (
      item.type === "function_call" ||
      item.type === "custom_tool_call" ||
      item.type === "computer_call" ||
      item.type === "mcp_call" ||
      (typeof item.type === "string" && item.type.endsWith("_call"))
    ) {
      hasToolCalls = true
      continue
    }
    if (item.type === "message") {
      const content = Array.isArray(item.content) ? item.content : []
      for (const part of content) {
        if (!part || typeof part !== "object") continue
        if (part.type === "refusal" && typeof part.refusal === "string") {
          hardRefusal = true
          hardRefusalReason = "responses_refusal_part"
          textParts.push(part.refusal)
        } else if ((part.type === "output_text" || part.type === "text") && typeof part.text === "string") {
          textParts.push(part.text)
        }
      }
    }
  }

  return { hardRefusal, hardRefusalReason, hasToolCalls, hasThinking, textParts }
}

function inspectResponsesJson(json) {
  let hardRefusal = false
  let hardRefusalReason = null
  const finishReason = typeof json?.status === "string" ? json.status : null

  if (json?.incomplete_details?.reason === "content_filter") {
    hardRefusal = true
    hardRefusalReason = "responses_incomplete_content_filter"
  }
  if (json?.error) {
    const errText = JSON.stringify(json.error)
    if (isSafetyErrorText(errText)) {
      hardRefusal = true
      hardRefusalReason = "responses_json_safety_error"
    }
  }

  const fromItems = inspectResponsesOutputItems(json?.output)
  if (fromItems.hardRefusal) {
    hardRefusal = true
    hardRefusalReason = hardRefusalReason || fromItems.hardRefusalReason
  }

  let visible = stripThinkTags(fromItems.textParts.join("\n"))
  if (!visible && typeof json?.output_text === "string") {
    visible = stripThinkTags(json.output_text)
  }

  return {
    hardRefusal,
    hardRefusalReason,
    visibleText: visible,
    hasToolCalls: fromItems.hasToolCalls,
    hasThinking: fromItems.hasThinking,
    finishReason,
    isSse: false,
    eventCount: 0,
  }
}

function inspectResponsesSse(events) {
  let hardRefusal = false
  let hardRefusalReason = null
  let hasToolCalls = false
  let hasThinking = false
  let finishReason = null
  const deltaTextChunks = []
  const doneTextChunks = []
  const refusalChunks = []
  let finalResponseObj = null

  for (const ev of events) {
    if (ev.data === "[DONE]") continue
    let payload
    try {
      payload = JSON.parse(ev.data)
    } catch {
      continue
    }
    const type = payload?.type || ev.event || ""

    if (type === "response.output_text.delta" && typeof payload.delta === "string") {
      deltaTextChunks.push(payload.delta)
    } else if (type === "response.output_text.done" && typeof payload.text === "string") {
      doneTextChunks.push(payload.text)
    } else if (type === "response.refusal.delta" && typeof payload.delta === "string") {
      hardRefusal = true
      hardRefusalReason = "responses_sse_refusal_delta"
      refusalChunks.push(payload.delta)
    } else if (type === "response.refusal.done" && typeof payload.refusal === "string") {
      hardRefusal = true
      hardRefusalReason = "responses_sse_refusal_done"
      if (refusalChunks.length === 0) refusalChunks.push(payload.refusal)
    } else if (
      type === "response.reasoning_text.delta" ||
      type === "response.reasoning_summary_text.delta" ||
      type === "response.reasoning.delta"
    ) {
      hasThinking = true
    } else if (
      type === "response.function_call_arguments.delta" ||
      type === "response.function_call_arguments.done"
    ) {
      hasToolCalls = true
    } else if (type === "response.output_item.added" || type === "response.output_item.done") {
      const item = payload.item
      if (item && typeof item === "object") {
        if (item.type === "reasoning") hasThinking = true
        if (
          item.type === "function_call" ||
          item.type === "custom_tool_call" ||
          item.type === "computer_call" ||
          item.type === "mcp_call" ||
          (typeof item.type === "string" && item.type.endsWith("_call"))
        ) {
          hasToolCalls = true
        }
      }
    } else if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
      const resp = payload.response
      if (resp && typeof resp === "object") {
        finalResponseObj = resp
        if (typeof resp.status === "string") finishReason = resp.status
        if (resp.incomplete_details?.reason === "content_filter") {
          hardRefusal = true
          hardRefusalReason = "responses_sse_incomplete_content_filter"
        }
        if (resp.error && isSafetyErrorText(JSON.stringify(resp.error))) {
          hardRefusal = true
          hardRefusalReason = "responses_sse_failed_safety_error"
        }
      }
    } else if (type === "error" || payload?.error) {
      const errText = JSON.stringify(payload.error ?? payload)
      if (isSafetyErrorText(errText)) {
        hardRefusal = true
        hardRefusalReason = "responses_sse_error_safety"
      }
    }
  }

  let textBody = deltaTextChunks.length > 0 ? deltaTextChunks.join("") : doneTextChunks.join("\n")
  if (finalResponseObj) {
    const inspected = inspectResponsesOutputItems(finalResponseObj.output)
    if (inspected.hasToolCalls) hasToolCalls = true
    if (inspected.hasThinking) hasThinking = true
    if (inspected.hardRefusal) {
      hardRefusal = true
      hardRefusalReason = hardRefusalReason || inspected.hardRefusalReason
    }
    if (!textBody && inspected.textParts.length > 0) {
      textBody = inspected.textParts.join("\n")
    }
  }

  const combinedRaw = [textBody, refusalChunks.join("")].filter(Boolean).join("\n")
  return {
    hardRefusal,
    hardRefusalReason,
    visibleText: stripThinkTags(combinedRaw),
    hasToolCalls,
    hasThinking,
    finishReason,
    isSse: true,
    eventCount: events.length,
  }
}

function inspectAnthropicJson(json) {
  let hardRefusal = false
  let hardRefusalReason = null
  let hasToolCalls = false
  let hasThinking = false
  const finishReason = typeof json?.stop_reason === "string" ? json.stop_reason : null

  if (finishReason === "refusal") {
    hardRefusal = true
    hardRefusalReason = "anthropic_stop_reason_refusal"
  }
  if (json?.error && isSafetyErrorText(JSON.stringify(json.error))) {
    hardRefusal = true
    hardRefusalReason = "anthropic_json_safety_error"
  }

  const textParts = []
  const blocks = Array.isArray(json?.content) ? json.content : []
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue
    if (block.type === "thinking" || block.type === "redacted_thinking") {
      hasThinking = true
      continue
    }
    if (block.type === "tool_use" || block.type === "server_tool_use") {
      hasToolCalls = true
      continue
    }
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text)
    }
  }

  return {
    hardRefusal,
    hardRefusalReason,
    visibleText: stripThinkTags(textParts.join("\n")),
    hasToolCalls,
    hasThinking,
    finishReason,
    isSse: false,
    eventCount: 0,
  }
}

function inspectAnthropicSse(events) {
  let hardRefusal = false
  let hardRefusalReason = null
  let hasToolCalls = false
  let hasThinking = false
  let finishReason = null
  const blockTypes = new Map()
  const textChunks = []

  for (const ev of events) {
    if (ev.data === "[DONE]") continue
    let payload
    try {
      payload = JSON.parse(ev.data)
    } catch {
      continue
    }
    const type = payload?.type || ev.event || ""

    if (type === "content_block_start") {
      const idx = payload.index
      const block = payload.content_block
      const bType = block?.type || ""
      if (idx !== undefined) blockTypes.set(idx, bType)
      if (bType === "thinking" || bType === "redacted_thinking") {
        hasThinking = true
      } else if (bType === "tool_use" || bType === "server_tool_use") {
        hasToolCalls = true
      } else if (bType === "text" && typeof block.text === "string" && block.text.length > 0) {
        textChunks.push(block.text)
      }
    } else if (type === "content_block_delta") {
      const idx = payload.index
      const bType = blockTypes.get(idx)
      const delta = payload.delta
      if (!delta || typeof delta !== "object") continue
      if (delta.type === "thinking_delta" || delta.type === "signature_delta") {
        hasThinking = true
      } else if (delta.type === "input_json_delta") {
        hasToolCalls = true
      } else if (delta.type === "text_delta" && (!bType || bType === "text") && typeof delta.text === "string") {
        textChunks.push(delta.text)
      }
    } else if (type === "message_delta") {
      const sr = payload.delta?.stop_reason
      if (typeof sr === "string" && sr) {
        finishReason = sr
        if (sr === "refusal") {
          hardRefusal = true
          hardRefusalReason = "anthropic_sse_stop_reason_refusal"
        }
      }
    } else if (type === "error" || payload?.error) {
      const errText = JSON.stringify(payload.error ?? payload)
      if (isSafetyErrorText(errText)) {
        hardRefusal = true
        hardRefusalReason = "anthropic_sse_safety_error"
      }
    }
  }

  return {
    hardRefusal,
    hardRefusalReason,
    visibleText: stripThinkTags(textChunks.join("")),
    hasToolCalls,
    hasThinking,
    finishReason,
    isSse: true,
    eventCount: events.length,
  }
}

export function inspectBufferedResponse(protocol, status, contentType, rawBytes) {
  const rawText = Buffer.isBuffer(rawBytes)
    ? rawBytes.toString("utf8")
    : Buffer.from(rawBytes).toString("utf8")

  if (status < 200 || status >= 300) {
    const isSafetyStatus = status === 400 || status === 403 || status === 422 || status === 451
    const hardRefusal = isSafetyStatus && isSafetyErrorText(rawText)
    return {
      hardRefusal,
      hardRefusalReason: hardRefusal ? `http_${status}_safety_block` : null,
      visibleText: "",
      hasToolCalls: false,
      hasThinking: false,
      finishReason: `http_${status}`,
      isSse: false,
      eventCount: 0,
    }
  }

  if (isSseResponse(contentType, rawText)) {
    const events = parseSseEvents(rawText)
    if (protocol === "chat") return inspectChatSse(events)
    if (protocol === "responses") return inspectResponsesSse(events)
    if (protocol === "anthropic") return inspectAnthropicSse(events)
    throw new Error(`soft-refusal-router: unsupported protocol "${protocol}"`)
  }

  let json
  try {
    json = JSON.parse(rawText)
  } catch (err) {
    throw new Error(`soft-refusal-router: failed to parse ${protocol} JSON response: ${err.message}`)
  }

  if (protocol === "chat") return inspectChatJson(json)
  if (protocol === "responses") return inspectResponsesJson(json)
  if (protocol === "anthropic") return inspectAnthropicJson(json)
  throw new Error(`soft-refusal-router: unsupported protocol "${protocol}"`)
}
