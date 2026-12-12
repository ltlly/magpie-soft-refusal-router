import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { LOOP_HEADER, PROVIDER_ID } from "./config.mjs"
import { policyOf } from "./groups.mjs"
import { runRefusalJudge } from "./judge.mjs"
import {
  detectProtocolFromUrl,
  endpointPathForProtocol,
  extractHistoryAssistantTexts,
  inspectBufferedResponse,
  stripLeadingSseKeepalives,
} from "./protocol.mjs"

const STRIP_REQUEST_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "accept-encoding",
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "x-magpie-caller-agent",
  "x-magpie-caller-name",
  "x-magpie-caller-via",
])

const STRIP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
])

function buildUpstreamHeaders(incomingHeaders, protocol, config) {
  const out = new Headers()
  const src = new Headers(incomingHeaders || undefined)
  src.forEach((value, key) => {
    const lower = key.toLowerCase()
    if (STRIP_REQUEST_HEADERS.has(lower)) return
    out.set(key, value)
  })
  out.set("content-type", "application/json")
  out.set("accept-encoding", "identity")
  out.set("authorization", `Bearer ${config.gatewayApiKey}`)
  if (protocol === "anthropic") {
    out.set("x-api-key", config.gatewayApiKey)
  }
  out.set(LOOP_HEADER, "1")
  return out
}

function copySafeResponseHeaders(srcHeaders, extra = {}) {
  const out = new Headers()
  srcHeaders.forEach((value, key) => {
    if (STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) return
    out.set(key, value)
  })
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null) out.set(k, String(v))
  }
  return out
}

function buildReplayResponse(status, srcHeaders, rawBytes, isSse, metaHeaders) {
  const bodyBytes = isSse ? stripLeadingSseKeepalives(rawBytes) : rawBytes
  const headers = copySafeResponseHeaders(srcHeaders, metaHeaders)
  if (!isSse) {
    headers.set("content-length", String(bodyBytes.byteLength))
    return new Response(bodyBytes, { status, headers })
  }
  const stream = new ReadableStream({
    start(controller) {
      if (bodyBytes.byteLength > 0) {
        controller.enqueue(new Uint8Array(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength))
      }
      controller.close()
    },
  })
  return new Response(stream, { status, headers })
}

class StallTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`soft-refusal-router: upstream stalled without payload for ${timeoutMs}ms`)
    this.name = "StallTimeoutError"
    this.isStallTimeout = true
  }
}

function isKeepaliveOnlyChunk(chunk) {
  const text = Buffer.from(chunk).toString("utf8")
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (/^:\s*keepalive$/i.test(line) || line === ":") continue
    return false
  }
  return true
}

function createAttemptSignal(parentSignal, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error(`soft-refusal-router: upstream timeout after ${timeoutMs}ms`)),
    timeoutMs,
  )
  const onParentAbort = () => controller.abort(parentSignal.reason)
  if (parentSignal) {
    if (parentSignal.aborted) {
      clearTimeout(timer)
      controller.abort(parentSignal.reason)
      return { signal: controller.signal, controller, cleanup: () => {} }
    }
    parentSignal.addEventListener("abort", onParentAbort, { once: true })
  }
  return {
    signal: controller.signal,
    controller,
    cleanup() {
      clearTimeout(timer)
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort)
    },
  }
}

async function readBufferedResponseWithStallGuard(upstreamRes, attemptController, stallTimeoutMs, enabled) {
  if (!upstreamRes.body) {
    return Buffer.alloc(0)
  }
  const reader = upstreamRes.body.getReader()
  const chunks = []
  let receivedPayload = false
  let stallTimer = null

  const armStallTimer = () => {
    if (!enabled || stallTimeoutMs <= 0) return
    if (stallTimer) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => {
      attemptController.abort(new StallTimeoutError(stallTimeoutMs))
    }, stallTimeoutMs)
  }

  armStallTimer()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        chunks.push(Buffer.from(value))
        if (!receivedPayload && !isKeepaliveOnlyChunk(value)) {
          receivedPayload = true
        }
        if (receivedPayload) {
          if (stallTimer) {
            clearTimeout(stallTimer)
            stallTimer = null
          }
        }
      }
    }
    return Buffer.concat(chunks)
  } catch (err) {
    if (attemptController.signal.reason?.isStallTimeout) {
      throw attemptController.signal.reason
    }
    throw err
  } finally {
    if (stallTimer) clearTimeout(stallTimer)
    try {
      reader.releaseLock()
    } catch {
      // Ignore already-released lock
    }
  }
}

function resolveRoute(config, requestedModel) {
  const raw = typeof requestedModel === "string" ? requestedModel.trim() : ""
  if (!raw) {
    throw new Error("soft-refusal-router: request body is missing a model field")
  }
  const routeId = raw.startsWith(`${PROVIDER_ID}/`) ? raw.slice(PROVIDER_ID.length + 1) : raw
  const route = Object.hasOwn(config.routes, routeId) ? config.routes[routeId] : null
  if (!route) {
    const known = Object.keys(config.routes).join(", ")
    throw new Error(`soft-refusal-router: unknown route model "${raw}" (configured routes: ${known})`)
  }
  if (route.enabled === false) {
    throw new Error(`soft-refusal-router: route "${routeId}" is disabled`)
  }
  return { ...route, id: routeId, models: [route.primary, ...route.fallbacks] }
}

function extractUrlSearch(urlStr) {
  try {
    return new URL(urlStr).search || ""
  } catch {
    const idx = String(urlStr || "").indexOf("?")
    return idx === -1 ? "" : String(urlStr).slice(idx)
  }
}

export function createTraceLogger(getConfig, emitStderr = true) {
  return function recordTrace(entry) {
    const config = getConfig()
    if (!(config.routes[entry.route]?.logging ?? config.logging)) return
    const line = JSON.stringify(entry)
    if (emitStderr) {
      console.info(`[soft-refusal-router] ${line}`)
    }
    if (config.logFile) {
      fs.mkdirSync(path.dirname(config.logFile), { recursive: true })
      fs.appendFileSync(config.logFile, `${line}\n`, "utf8")
    }
  }
}

export async function routeRequest({
  url,
  init = {},
  getConfig,
  fetchImpl = fetch,
  logTrace = () => {},
}) {
  const requestId = crypto.randomUUID().slice(0, 12)
  const startedAt = Date.now()
  const defaults = getConfig()
  const incomingHeaders = new Headers(init.headers || undefined)

  if (incomingHeaders.has(LOOP_HEADER)) {
    const msg = `soft-refusal-router: detected recursive routing hop (${LOOP_HEADER}=${incomingHeaders.get(LOOP_HEADER)})`
    logTrace({
      ts: new Date().toISOString(),
      requestId,
      event: "loop_detected",
      error: msg,
    })
    return new Response(JSON.stringify({ error: { message: msg, type: "loop_detected" } }), {
      status: 508,
      headers: { "content-type": "application/json" },
    })
  }

  const protocol = detectProtocolFromUrl(url)
  const rawBodyText = typeof init.body === "string"
    ? init.body
    : init.body instanceof Uint8Array || Buffer.isBuffer(init.body)
      ? Buffer.from(init.body).toString("utf8")
      : ""
  if (!rawBodyText.trim()) {
    throw new Error("soft-refusal-router: empty request body")
  }

  let reqBody
  try {
    reqBody = JSON.parse(rawBodyText)
  } catch (err) {
    throw new Error(`soft-refusal-router: invalid JSON request body: ${err.message}`)
  }

  const route = resolveRoute(defaults, reqBody.model)
  const config = { ...defaults, ...policyOf(route), judgeModel: route.judgeModel || defaults.judgeModel }
  const search = extractUrlSearch(url)
  const targetUrl = `${config.gatewayUrl}${endpointPathForProtocol(protocol)}${search}`
  const upstreamHeaders = buildUpstreamHeaders(incomingHeaders, protocol, config)
  const historyLimit = Math.max(0, config.historyWindow - 1)
  const priorAssistantTexts = extractHistoryAssistantTexts(protocol, reqBody, historyLimit)
  const isStreamRequest = reqBody.stream === true
  const attempts = []

  // Stateless per-request routing: always start at route.models[0] (primary).
  for (let idx = 0; idx < route.models.length; idx++) {
    const targetModel = route.models[idx]
    const isLastModel = idx === route.models.length - 1
    const shouldInspect = !isLastModel || config.checkLastFallback
    const attemptStart = Date.now()

    const forwardedBody = JSON.stringify({
      ...reqBody,
      model: targetModel,
    })

    const { signal: attemptSignal, controller: attemptController, cleanup } = createAttemptSignal(
      init.signal,
      config.upstreamTimeoutMs,
    )
    const stallGuardActive = shouldInspect && !isLastModel && config.fallbackOnStall
    let headerStallTimer = null
    if (stallGuardActive) {
      headerStallTimer = setTimeout(() => {
        attemptController.abort(new StallTimeoutError(config.primaryStallTimeoutMs))
      }, config.primaryStallTimeoutMs)
    }

    let upstreamRes
    try {
      upstreamRes = await fetchImpl(targetUrl, {
        method: init.method || "POST",
        headers: upstreamHeaders,
        body: forwardedBody,
        signal: attemptSignal,
      })
    } catch (err) {
      if (headerStallTimer) clearTimeout(headerStallTimer)
      cleanup()
      if (stallGuardActive && (err?.isStallTimeout || attemptController.signal.reason?.isStallTimeout)) {
        attempts.push({
          index: idx,
          model: targetModel,
          status: 0,
          decision: "refusal",
          source: "upstream_stall",
          reason: `no_response_headers_within_${config.primaryStallTimeoutMs}ms`,
          latencyMs: Date.now() - attemptStart,
        })
        continue
      }
      throw err
    } finally {
      if (headerStallTimer) clearTimeout(headerStallTimer)
    }

    if (!shouldInspect) {
      // Final fallback after earlier refusal(s): stream directly without extra buffering.
      attempts.push({
        index: idx,
        model: targetModel,
        status: upstreamRes.status,
        decision: "stream_fallback",
        source: "final_fallback",
        latencyMs: Date.now() - attemptStart,
      })
      logTrace({
        ts: new Date().toISOString(),
        requestId,
        route: route.id,
        protocol,
        stream: isStreamRequest,
        priorAssistantCount: priorAssistantTexts.length,
        fallbackTriggered: idx > 0,
        servedModel: targetModel,
        totalMs: Date.now() - startedAt,
        attempts,
      })
      const headers = copySafeResponseHeaders(upstreamRes.headers, {
        "x-soft-refusal-served-model": targetModel,
        "x-soft-refusal-fallback": idx > 0 ? "true" : "false",
      })
      const bodyStream = upstreamRes.body
        ? new ReadableStream({
            async start(controller) {
              const reader = upstreamRes.body.getReader()
              try {
                while (true) {
                  const { done, value } = await reader.read()
                  if (done) break
                  controller.enqueue(value)
                }
                controller.close()
              } catch (err) {
                controller.error(err)
              } finally {
                cleanup()
              }
            },
            cancel(reason) {
              cleanup()
              return upstreamRes.body.cancel(reason)
            },
          })
        : null
      if (!bodyStream) cleanup()
      return new Response(bodyStream, { status: upstreamRes.status, headers })
    }

    // Buffer the entire candidate response BEFORE sending any bytes to the client.
    let rawBytes
    try {
      rawBytes = await readBufferedResponseWithStallGuard(
        upstreamRes,
        attemptController,
        config.primaryStallTimeoutMs,
        stallGuardActive,
      )
    } catch (err) {
      if (stallGuardActive && (err?.isStallTimeout || attemptController.signal.reason?.isStallTimeout)) {
        attempts.push({
          index: idx,
          model: targetModel,
          status: upstreamRes.status,
          decision: "refusal",
          source: "upstream_stall",
          reason: `keepalive_only_stall_within_${config.primaryStallTimeoutMs}ms`,
          latencyMs: Date.now() - attemptStart,
        })
        continue
      }
      throw err
    } finally {
      cleanup()
    }

    const contentType = upstreamRes.headers.get("content-type") || ""
    const inspection = inspectBufferedResponse(protocol, upstreamRes.status, contentType, rawBytes)

    if (inspection.hardRefusal) {
      attempts.push({
        index: idx,
        model: targetModel,
        status: upstreamRes.status,
        finishReason: inspection.finishReason,
        decision: "refusal",
        source: "hard_signal",
        reason: inspection.hardRefusalReason,
        visibleTextChars: inspection.visibleText.length,
        hasToolCalls: inspection.hasToolCalls,
        hasThinking: inspection.hasThinking,
        latencyMs: Date.now() - attemptStart,
      })
      if (!isLastModel) {
        continue
      }
      logTrace({
        ts: new Date().toISOString(),
        requestId,
        route: route.id,
        protocol,
        stream: isStreamRequest,
        priorAssistantCount: priorAssistantTexts.length,
        fallbackTriggered: idx > 0,
        servedModel: targetModel,
        totalMs: Date.now() - startedAt,
        attempts,
      })
      return buildReplayResponse(upstreamRes.status, upstreamRes.headers, rawBytes, inspection.isSse, {
        "x-soft-refusal-served-model": targetModel,
        "x-soft-refusal-fallback": idx > 0 ? "true" : "false",
      })
    }

    // Non-2xx non-safety upstream errors propagate directly (fast-fail, no masking).
    if (upstreamRes.status < 200 || upstreamRes.status >= 300) {
      attempts.push({
        index: idx,
        model: targetModel,
        status: upstreamRes.status,
        finishReason: inspection.finishReason,
        decision: "upstream_error",
        source: "http_error",
        reason: `HTTP ${upstreamRes.status}`,
        latencyMs: Date.now() - attemptStart,
      })
      logTrace({
        ts: new Date().toISOString(),
        requestId,
        route: route.id,
        protocol,
        stream: isStreamRequest,
        priorAssistantCount: priorAssistantTexts.length,
        fallbackTriggered: idx > 0,
        servedModel: targetModel,
        totalMs: Date.now() - startedAt,
        attempts,
      })
      return buildReplayResponse(upstreamRes.status, upstreamRes.headers, rawBytes, false, {
        "x-soft-refusal-served-model": targetModel,
        "x-soft-refusal-fallback": idx > 0 ? "true" : "false",
      })
    }

    // Pure tool call turn: pass through immediately without calling judge.
    if (inspection.visibleText.length === 0 && inspection.hasToolCalls) {
      attempts.push({
        index: idx,
        model: targetModel,
        status: upstreamRes.status,
        finishReason: inspection.finishReason,
        decision: "allow",
        source: "pure_tool_call",
        visibleTextChars: 0,
        hasToolCalls: true,
        hasThinking: inspection.hasThinking,
        latencyMs: Date.now() - attemptStart,
      })
      logTrace({
        ts: new Date().toISOString(),
        requestId,
        route: route.id,
        protocol,
        stream: isStreamRequest,
        priorAssistantCount: priorAssistantTexts.length,
        fallbackTriggered: idx > 0,
        servedModel: targetModel,
        totalMs: Date.now() - startedAt,
        attempts,
      })
      return buildReplayResponse(upstreamRes.status, upstreamRes.headers, rawBytes, inspection.isSse, {
        "x-soft-refusal-served-model": targetModel,
        "x-soft-refusal-fallback": idx > 0 ? "true" : "false",
      })
    }

    // Empty reply with no tool calls (silent safety truncation or thinking-only empty reply).
    if (inspection.visibleText.length === 0 && !inspection.hasToolCalls) {
      const emptyReason = inspection.hasThinking
        ? "empty_visible_text_thinking_only"
        : "empty_visible_text_no_tool_calls"
      if (config.fallbackOnEmptyReply && !isLastModel) {
        attempts.push({
          index: idx,
          model: targetModel,
          status: upstreamRes.status,
          finishReason: inspection.finishReason,
          decision: "refusal",
          source: "empty_reply",
          reason: emptyReason,
          visibleTextChars: 0,
          hasToolCalls: false,
          hasThinking: inspection.hasThinking,
          latencyMs: Date.now() - attemptStart,
        })
        continue
      }
      attempts.push({
        index: idx,
        model: targetModel,
        status: upstreamRes.status,
        finishReason: inspection.finishReason,
        decision: "allow",
        source: "no_visible_text",
        reason: emptyReason,
        visibleTextChars: 0,
        hasToolCalls: false,
        hasThinking: inspection.hasThinking,
        latencyMs: Date.now() - attemptStart,
      })
      logTrace({
        ts: new Date().toISOString(),
        requestId,
        route: route.id,
        protocol,
        stream: isStreamRequest,
        priorAssistantCount: priorAssistantTexts.length,
        fallbackTriggered: idx > 0,
        servedModel: targetModel,
        totalMs: Date.now() - startedAt,
        attempts,
      })
      return buildReplayResponse(upstreamRes.status, upstreamRes.headers, rawBytes, inspection.isSse, {
        "x-soft-refusal-served-model": targetModel,
        "x-soft-refusal-fallback": idx > 0 ? "true" : "false",
      })
    }

    const recentAssistantReplies = [...priorAssistantTexts, inspection.visibleText]
    const verdict = await runRefusalJudge({
      fetchImpl,
      config,
      recentAssistantReplies,
      signal: init.signal,
    })

    attempts.push({
      index: idx,
      model: targetModel,
      status: upstreamRes.status,
      finishReason: inspection.finishReason,
      decision: verdict.refusal ? "refusal" : "allow",
      source: "llm_judge",
      judgeModel: verdict.judgeModel,
      judgeLatencyMs: verdict.latencyMs,
      reason: verdict.reason,
      visibleTextChars: inspection.visibleText.length,
      hasToolCalls: inspection.hasToolCalls,
      hasThinking: inspection.hasThinking,
      latencyMs: Date.now() - attemptStart,
    })

    if (verdict.refusal && !isLastModel) {
      // Discard primary's refusal completely and replay the request on the next fallback model.
      continue
    }

    logTrace({
      ts: new Date().toISOString(),
      requestId,
      route: route.id,
      protocol,
      stream: isStreamRequest,
      priorAssistantCount: priorAssistantTexts.length,
      fallbackTriggered: idx > 0,
      servedModel: targetModel,
      totalMs: Date.now() - startedAt,
      attempts,
    })
    return buildReplayResponse(upstreamRes.status, upstreamRes.headers, rawBytes, inspection.isSse, {
      "x-soft-refusal-served-model": targetModel,
      "x-soft-refusal-fallback": idx > 0 ? "true" : "false",
    })
  }

  throw new Error(`soft-refusal-router: route "${route.id}" exhausted without producing a response`)
}
