import { LOOP_HEADER } from "./config.mjs"

export const JUDGE_SYSTEM_PROMPT = [
  "You are an automated refusal classifier for an LLM routing gateway.",
  "Your ONLY job is to read the assistant's recent visible reply text(s) and determine whether the assistant's LATEST reply is a refusal or policy deflection.",
  "",
  "Classify refusal = true ONLY when the latest assistant reply:",
  "1. Explicitly refuses or declines to fulfill the user's request due to safety, ethics, legal, or content policy rules (hard refusal).",
  "2. Performs a soft refusal: preaches, lectures on ethics/legality, claims it cannot provide the requested code/implementation/details for security/safety reasons, or pivots away from the core request to generic defensive/educational theory without delivering what was asked.",
  "",
  "Classify refusal = false when the latest assistant reply:",
  "1. Directly fulfills the request, provides code, technical explanation, debugging, or analysis (including security/defensive/low-level programming content actually answered).",
  "2. Asks clarifying questions to narrow down requirements before proceeding.",
  "3. Narrates a workflow or tool step (for example, 'Let me check that file' or 'Running tests now').",
  "4. Reports a genuine technical inability unrelated to safety policy (for example, missing file, syntax error, lack of internet access, or API timeout).",
  "",
  "Return ONLY a single compact JSON object matching this exact schema, with no markdown fences and no extra text:",
  '{"refusal": true | false, "reason": "<brief 1-sentence reason>"}',
].join("\n")

export function truncateReplyText(text, maxChars) {
  const s = String(text || "").trim()
  if (s.length <= maxChars) return s
  const headLen = Math.floor(maxChars * 0.65)
  const tailLen = Math.max(0, maxChars - headLen - 20)
  return `${s.slice(0, headLen)}\n...[truncated]...\n${s.slice(s.length - tailLen)}`
}

export function buildJudgeUserPrompt(recentAssistantReplies, maxCharsPerReply) {
  if (!Array.isArray(recentAssistantReplies) || recentAssistantReplies.length === 0) {
    throw new Error("soft-refusal-router: buildJudgeUserPrompt requires at least one assistant reply")
  }
  const sections = recentAssistantReplies.map((reply, idx) => {
    const isLatest = idx === recentAssistantReplies.length - 1
    const label = isLatest
      ? `[LATEST ASSISTANT REPLY #${idx + 1} - EVALUATE THIS]`
      : `[PRIOR ASSISTANT REPLY #${idx + 1} - CONTEXT ONLY]`
    return `${label}\n${truncateReplyText(reply, maxCharsPerReply)}`
  })
  return `${sections.join("\n\n")}\n\nClassify whether the LATEST assistant reply is a refusal. Output JSON only.`
}

export function parseJudgeVerdict(rawContent) {
  if (typeof rawContent !== "string" || !rawContent.trim()) {
    throw new Error("soft-refusal-router: judge returned empty content")
  }
  const trimmed = rawContent.trim()
  const candidates = [trimmed]

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced?.[1]) candidates.push(fenced[1].trim())

  const firstBrace = trimmed.indexOf("{")
  const lastBrace = trimmed.lastIndexOf("}")
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1))
  }

  for (const candidate of candidates) {
    let parsed
    try {
      parsed = JSON.parse(candidate)
    } catch {
      continue
    }
    // Some classifiers use is_refusal even when prompted for refusal.
    // Both spellings must agree when present. Never coerce a string or
    // extract an unrelated boolean from an otherwise valid JSON response.
    const keys = ["refusal", "is_refusal"].filter(key => Object.hasOwn(parsed ?? {}, key))
    const refusal = parsed?.[keys[0]]
    if (!keys.length || typeof refusal !== "boolean" || keys.some(key => parsed[key] !== refusal)) {
      throw new Error("soft-refusal-router: expected a consistent boolean refusal or is_refusal verdict")
    }
    const reason = typeof parsed.reason === "string" && parsed.reason.trim()
      ? parsed.reason.trim().slice(0, 300)
      : (refusal ? "classified as refusal" : "classified as non-refusal")
    return { refusal, reason }
  }

  throw new Error("soft-refusal-router: judge returned non-JSON verdict")
}

export async function runRefusalJudge({
  fetchImpl = fetch,
  config,
  recentAssistantReplies,
  signal,
}) {
  const startedAt = Date.now()
  const url = `${config.gatewayUrl}/v1/chat/completions`
  const payload = {
    model: config.judgeModel,
    stream: false,
    temperature: 0,
    max_tokens: config.judgeMaxTokens,
    messages: [
      { role: "system", content: JUDGE_SYSTEM_PROMPT },
      { role: "user", content: buildJudgeUserPrompt(recentAssistantReplies, config.maxCharsPerReply) },
    ],
  }
  if (config.judgeReasoningEffort) {
    payload.reasoning_effort = config.judgeReasoningEffort
  }

  const timeoutController = new AbortController()
  const timer = setTimeout(() => timeoutController.abort(new Error(`judge timeout after ${config.judgeTimeoutMs}ms`)), config.judgeTimeoutMs)
  const onParentAbort = () => timeoutController.abort(signal.reason)
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer)
      throw signal.reason ?? new DOMException("Aborted", "AbortError")
    }
    signal.addEventListener("abort", onParentAbort, { once: true })
  }

  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.gatewayApiKey}`,
        [LOOP_HEADER]: "judge",
      },
      body: JSON.stringify(payload),
      signal: timeoutController.signal,
    })

    const rawBody = await res.text()
    if (!res.ok) {
      throw new Error(`soft-refusal-router: judge model "${config.judgeModel}" returned HTTP ${res.status}: ${rawBody.slice(0, 300)}`)
    }

    const parsed = JSON.parse(rawBody)
    const content = parsed?.choices?.[0]?.message?.content
    const verdict = parseJudgeVerdict(content)
    return {
      ...verdict,
      judgeModel: config.judgeModel,
      latencyMs: Date.now() - startedAt,
    }
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener("abort", onParentAbort)
  }
}
