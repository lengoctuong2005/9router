import { stripHistoryForContext } from "./capacityAdapter.js";

const DEFAULT_THRESHOLD_RATIO = 0.6;
const CHARS_PER_TOKEN = 4;

const CLEAN_PASS_RE =
  /\b(?:all\s+\d+\s+tests?\s+pass(?:ed)?|tests?\s+pass(?:ed)?|\d+\s+passed,\s*0\s+failed|test result:\s*ok|0\s+failed|build\s+succeeded|compiled\s+successfully|git\s+commit\b|committed\b)\b/i;

function getBodyMessages(body) {
  if (!body || typeof body !== "object") return { key: null, list: [] };
  if (Array.isArray(body.messages)) return { key: "messages", list: body.messages };
  if (Array.isArray(body.input)) return { key: "input", list: body.input };
  if (Array.isArray(body.contents)) return { key: "contents", list: body.contents };
  return { key: null, list: [] };
}

function stringifyMessageText(msg) {
  if (!msg) return "";
  if (msg.type === "function_call_output") {
    return typeof msg.output === "string" ? msg.output : JSON.stringify(msg.output || "");
  }
  const content = msg.content ?? msg.parts ?? "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content || "");
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part?.text) return part.text;
      if (typeof part?.content === "string") return part.content;
      if (part?.functionResponse?.response) return JSON.stringify(part.functionResponse.response);
      return "";
    })
    .join("\n");
}

function hasPendingOrErroredToolTurn(messages) {
  const openToolIds = new Set();
  let openGeminiCalls = 0;
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.id) openToolIds.add(tc.id);
      }
    }
    if (m.role === "tool" && m.tool_call_id) {
      openToolIds.delete(m.tool_call_id);
    }
    if (m.type === "function_call") {
      const id = m.call_id || m.id;
      if (id) openToolIds.add(id);
    }
    if (m.type === "function_call_output" && m.call_id) {
      openToolIds.delete(m.call_id);
    }
    const content = m.content ?? m.parts;
    if (Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === "tool_use" && b.id) openToolIds.add(b.id);
        if (b?.type === "tool_result" && b.tool_use_id) openToolIds.delete(b.tool_use_id);
        if (b?.type === "function_call") {
          const id = b.call_id || b.id;
          if (id) openToolIds.add(id);
        }
        if (b?.type === "function_call_output" && b.call_id) openToolIds.delete(b.call_id);
        if (b?.functionCall) openGeminiCalls += 1;
        if (b?.functionResponse) openGeminiCalls = Math.max(0, openGeminiCalls - 1);
      }
    }
  }
  if (openToolIds.size > 0 || openGeminiCalls > 0) return true;

  const tail = messages.slice(-3);
  for (const m of tail) {
    if (m?.type === "function_call_output" && (m.is_error === true || m.status === "error")) {
      return true;
    }
    const content = m?.content ?? m?.parts;
    if (Array.isArray(content)) {
      for (const b of content) {
        if ((b?.type === "tool_result" || b?.type === "function_call_output") && (b.is_error === true || b.status === "error")) {
          return true;
        }
        if (b?.functionResponse?.response && (b.functionResponse.response.error || b.functionResponse.response.is_error === true)) {
          return true;
        }
      }
    }
    if (m?.is_error === true || m?.status === "error") return true;
  }
  return false;
}

export function estimateBodyTokens(body) {
  const { list } = getBodyMessages(body);
  let chars = 0;
  for (const m of list) {
    chars += stringifyMessageText(m).length;
  }
  if (typeof body?.system === "string") chars += body.system.length;
  else if (Array.isArray(body?.system)) chars += JSON.stringify(body.system).length;
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export function detectCleanCompactionBoundary(body, contextWindow = 200000, opts = {}) {
  const { key, list } = getBodyMessages(body);
  if (!key || list.length < 6) {
    return { shouldCompact: false, reason: "too_short", ratio: 0, estimatedTokens: 0 };
  }

  const windowTokens = Math.max(4000, Number(contextWindow) || 200000);
  const estimatedTokens = estimateBodyTokens(body);
  const ratio = Number((estimatedTokens / windowTokens).toFixed(4));
  const threshold = Number(opts.thresholdRatio) > 0 ? Number(opts.thresholdRatio) : DEFAULT_THRESHOLD_RATIO;

  if (ratio < threshold) {
    return { shouldCompact: false, reason: "below_threshold", ratio, estimatedTokens };
  }

  if (hasPendingOrErroredToolTurn(list)) {
    return { shouldCompact: false, reason: "mid_flight_or_error", ratio, estimatedTokens };
  }

  const tailWindow = list.slice(-4).map(stringifyMessageText).join("\n");
  if (!CLEAN_PASS_RE.test(tailWindow)) {
    return { shouldCompact: false, reason: "no_clean_boundary", ratio, estimatedTokens };
  }

  return {
    shouldCompact: true,
    reason: "clean_test_or_commit_boundary",
    ratio,
    estimatedTokens,
  };
}

export function compactAtCleanBoundary(body, contextWindow = 200000, opts = {}) {
  const check = detectCleanCompactionBoundary(body, contextWindow, opts);
  if (!check.shouldCompact) {
    return { body, compacted: false, ...check };
  }

  const targetBudgetFactor = Number(opts.targetBudgetFactor) > 0 ? Number(opts.targetBudgetFactor) : 0.45;
  const targetWindow = Math.max(4000, Math.floor((Number(contextWindow) || 200000) * targetBudgetFactor));
  const compactedBody = stripHistoryForContext(body, targetWindow, opts);
  const tokensAfter = estimateBodyTokens(compactedBody);
  const compacted = compactedBody !== body && tokensAfter < check.estimatedTokens;

  return {
    body: compacted ? compactedBody : body,
    compacted,
    reason: check.reason,
    ratioBefore: check.ratio,
    estimatedTokensBefore: check.estimatedTokens,
    estimatedTokensAfter: tokensAfter,
  };
}
