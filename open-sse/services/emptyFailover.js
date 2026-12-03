// Detect a streamed completion that finished without ever producing usable
// content, so handleComboChat can fall through to the next candidate instead of
// returning a 200 that carries nothing.
//
// Why this exists: Gemini aborts a generation with finishReason MALFORMED_FUNCTION_CALL
// (the model attempts a native function call the API can't serialize). Upstream still
// returns HTTP 200 and streams a terminal frame with empty content, which the translator
// maps to finish_reason "stop". The combo's HTTP-status check then logs "succeeded" and
// the empty response reaches the client.
//
// The signal is STRUCTURAL, not an enum: "the stream ended and no content frame was ever
// released". That covers MALFORMED_FUNCTION_CALL, any future Gemini abort reason, and a
// stream that simply dies — with no reason vocabulary to keep in sync. The finish-reason
// enum is used only in the inverse: to NOT retry a legitimately-empty content-filter block.

import {
  NO_RETRY_EMPTY_FINISH, OPENAI_FINISH, RESPONSES_STATUS, RESPONSES_INCOMPLETE_REASON,
} from "../translator/schema/finishReasons.js";
import { CLAUDE_BLOCK, RESPONSES_ITEM } from "../translator/schema/blocks.js";
import { CLAUDE_EVENT, CLAUDE_DELTA, RESPONSES_EVENT, RESPONSES_EVENT_PREFIX } from "../translator/schema/streamEvents.js";
import { toOpenAIFinish } from "../translator/concerns/finishReason.js";
import { FORMATS } from "../translator/formats.js";
import { EMPTY_PEEK_DEADLINE_MS } from "../config/runtimeConfig.js";
import { parseSSELine } from "../utils/streamHelpers.js";

// OpenAI chat content test. A chunk counts as content only if it carries
// assistant output the caller can consume:
//   * delta.content (non-empty string, or non-empty array of parts)
//   * delta.tool_calls (a real tool call)
// It deliberately does NOT count:
//   * delta.role — 9router emits {role:"assistant"} on the first frame regardless of
//     content; treating it as content would defeat the whole check (and A0's own retry,
//     which is gated on "no chunk received yet").
//   * reasoning_content / delta.reasoning — a think-then-abort produces reasoning only,
//     which A0 treats as an unusable-but-non-empty turn; it must still fall through.
export function deltaHasClientContent(delta) {
  if (!delta || typeof delta !== "object") return false;
  const c = delta.content;
  if (typeof c === "string" && c.length > 0) return true;
  if (Array.isArray(c) && c.length > 0) return true;
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true;
  // OpenAI "Responses" style / non-chat deltas occasionally use output_text
  if (typeof delta.output_text === "string" && delta.output_text.length > 0) return true;
  return false;
}

// The peek reads the CLIENT-format stream, which is OpenAI chat (/v1/chat/completions),
// Anthropic Messages (/v1/messages) or OpenAI Responses (/v1/responses). A format the peek
// cannot read never shows content: every combo member would be judged "empty" and called in
// turn, and the LAST one returned. Every format gets the same rule: answer text and tool calls
// are content; reasoning / thinking is not (as reasoning_content is not). Finish reasons are
// reported in the hub (OpenAI) vocabulary so isNoRetryFinish applies to every format.
const nonEmptyString = (s) => typeof s === "string" && s.length > 0;

// Anthropic Messages event.
function inspectClaudeEvent(obj) {
  let content = false, finishReason = null;
  if (obj.type === CLAUDE_EVENT.CONTENT_BLOCK_DELTA) {
    const d = obj.delta || {};
    if (d.type === CLAUDE_DELTA.TEXT && nonEmptyString(d.text)) content = true;
    if (d.type === CLAUDE_DELTA.INPUT_JSON && nonEmptyString(d.partial_json)) content = true;
  } else if (obj.type === CLAUDE_EVENT.CONTENT_BLOCK_START) {
    const b = obj.content_block || {};
    if (b.type === CLAUDE_BLOCK.TOOL_USE) content = true;
    if (b.type === CLAUDE_BLOCK.TEXT && nonEmptyString(b.text)) content = true;
  } else if (obj.type === CLAUDE_EVENT.MESSAGE_DELTA && obj.delta?.stop_reason) {
    // refusal → content_filter (the translator renders content_filter as refusal for Claude clients)
    finishReason = toOpenAIFinish(obj.delta.stop_reason, FORMATS.CLAUDE);
  }
  return { content, finishReason };
}

// OpenAI Responses event. Tool calls are function_call / custom_tool_call output items or
// their argument deltas. Terminal events: completed → stop; incomplete → content_filter
// (no-retry) or length by incomplete_details.reason; failed → "failed" (retryable).
const RESPONSES_TOOL_ITEMS = new Set([RESPONSES_ITEM.FUNCTION_CALL, RESPONSES_ITEM.CUSTOM_TOOL_CALL]);
const RESPONSES_INCOMPLETE_FINISH = {
  [RESPONSES_INCOMPLETE_REASON.CONTENT_FILTER]: OPENAI_FINISH.CONTENT_FILTER,
  [RESPONSES_INCOMPLETE_REASON.MAX_OUTPUT_TOKENS]: OPENAI_FINISH.LENGTH,
};
function inspectResponsesEvent(obj) {
  let content = false, finishReason = null;
  switch (obj.type) {
    case RESPONSES_EVENT.OUTPUT_TEXT_DELTA:
    case RESPONSES_EVENT.FUNCTION_CALL_ARGUMENTS_DELTA:
    case RESPONSES_EVENT.CUSTOM_TOOL_CALL_INPUT_DELTA:
      content = nonEmptyString(obj.delta);
      break;
    case RESPONSES_EVENT.OUTPUT_TEXT_DONE:
      content = nonEmptyString(obj.text);
      break;
    case RESPONSES_EVENT.OUTPUT_ITEM_ADDED:
    case RESPONSES_EVENT.OUTPUT_ITEM_DONE:
      content = RESPONSES_TOOL_ITEMS.has(obj.item?.type);
      break;
    case RESPONSES_EVENT.COMPLETED:
      finishReason = OPENAI_FINISH.STOP;
      break;
    case RESPONSES_EVENT.INCOMPLETE:
      finishReason = RESPONSES_INCOMPLETE_FINISH[obj.response?.incomplete_details?.reason] || RESPONSES_STATUS.INCOMPLETE;
      break;
    case RESPONSES_EVENT.FAILED:
      finishReason = RESPONSES_STATUS.FAILED;
      break;
  }
  return { content, finishReason };
}

// Inspect one complete client-format SSE line (parsed with the shared parseSSELine) and report
// whether it carries content and/or a finish reason. Non-data lines and "[DONE]" carry nothing.
export function inspectSSELine(line) {
  const parsed = parseSSELine(line.trimStart());
  if (!parsed || parsed.done) return { content: false, finishReason: null };
  if (typeof parsed.type === "string" && !Array.isArray(parsed.choices)) {
    return parsed.type.startsWith(RESPONSES_EVENT_PREFIX) ? inspectResponsesEvent(parsed) : inspectClaudeEvent(parsed);
  }
  let content = false, finishReason = null;
  for (const choice of parsed.choices || []) {
    if (deltaHasClientContent(choice.delta || choice.message || {})) content = true;
    if (choice.finish_reason) finishReason = choice.finish_reason;
  }
  return { content, finishReason };
}

// Scan the COMPLETE lines of a decoded SSE buffer and update the running decision.
// The trailing fragment (a line still being received) is not parsed — it is returned in
// `state.pending` for the caller to prepend to the next chunk. `sawContent` latches true.
export function scanSSEBuffer(text, state = { sawContent: false, finishReason: null }) {
  const lines = text.split("\n");
  state.pending = lines.pop();
  for (const line of lines) {
    const info = inspectSSELine(line);
    if (info.content) state.sawContent = true;
    if (info.finishReason) state.finishReason = info.finishReason;
  }
  return state;
}

// True when a finished, content-less stream should NOT be retried because the emptiness
// is legitimate and would recur on every candidate (safety / recitation / blocklist /
// prohibited-content). Everything else that finished empty is retryable.
export function isNoRetryFinish(finishReason) {
  if (!finishReason) return false;
  return NO_RETRY_EMPTY_FINISH.has(String(finishReason).toLowerCase());
}

// Peek a streaming Response body: read frames until the first content frame (→ "content"),
// the stream ends (→ "empty"), or the deadline elapses (→ "content", fail-open: never hold a
// possibly-valid slow stream). Returns the decision, the buffered head bytes, the live reader,
// and — if the deadline fired mid-read — the still-pending read() (`pendingRead`) so the caller
// can resume from it WITHOUT abandoning the chunk it will deliver.
export async function peekStreamForContent(body, { deadlineMs = EMPTY_PEEK_DEADLINE_MS, signal } = {}) {
  if (signal?.aborted) {
    try { await body.cancel(signal.reason); } catch {}
    return { outcome: "empty", timedOut: false, head: [], reader: null, pendingRead: null, finishReason: null, aborted: true };
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const headChunks = [];
  const state = { sawContent: false, finishReason: null };
  let textBuf = "";

  // Clamp: 0 / NaN / negative would otherwise disable the timeout and let a stalled-but-open
  // upstream hang the request forever in the hot path. There is no "disable" via this value.
  const validDeadline = Number.isFinite(deadlineMs) && deadlineMs > 0 ? deadlineMs : EMPTY_PEEK_DEADLINE_MS;
  let timer = null;
  let onAbort = null;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve("__deadline__"), validDeadline); });
  const abortPromise = signal
    ? new Promise((resolve) => {
        onAbort = () => resolve("__aborted__");
        signal.addEventListener("abort", onAbort, { once: true });
      })
    : null;
  const settle = (ret) => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (signal && onAbort) { signal.removeEventListener("abort", onAbort); onAbort = null; }
    return ret;
  };

  let pendingRead = null;
  while (true) {
    if (!pendingRead) pendingRead = reader.read();
    let res;
    try {
      res = await Promise.race(
        abortPromise ? [pendingRead, deadline, abortPromise] : [pendingRead, deadline]
      );
    } catch (err) {
      // Upstream errored mid-peek. Body is locked to this reader; hand it back so the caller
      // can reconstruct (the replay will surface the same error). The failed read is consumed.
      pendingRead = null;
      return settle({ outcome: state.sawContent ? "content" : "empty", timedOut: false, head: headChunks, reader, pendingRead: null, finishReason: state.finishReason, error: err });
    }
    if (res === "__aborted__") {
      if (pendingRead) pendingRead.catch(() => {});
      pendingRead = null;
      try { reader.cancel(signal?.reason).catch(() => {}); } catch {}
      return settle({ outcome: "empty", timedOut: false, head: headChunks, reader: null, pendingRead: null, finishReason: state.finishReason, aborted: true });
    }
    if (res === "__deadline__") {
      // Fail-open: commit whatever we have. Hand the STILL-PENDING read to the caller so its
      // chunk is replayed, not dropped (fixes the content-dropping deadline race).
      return settle({ outcome: "content", timedOut: true, head: headChunks, reader, pendingRead, finishReason: state.finishReason });
    }
    const { done, value } = res;
    pendingRead = null;
    if (done) {
      if (textBuf) scanSSEBuffer(textBuf + "\n", state); // final line without a trailing newline
      return settle({ outcome: state.sawContent ? "content" : "empty", timedOut: false, head: headChunks, reader, pendingRead: null, finishReason: state.finishReason });
    }
    headChunks.push(value);
    textBuf += decoder.decode(value, { stream: true });
    scanSSEBuffer(textBuf, state);
    textBuf = state.pending; // only the not-yet-complete line carries over
    if (state.sawContent) {
      return settle({ outcome: "content", timedOut: false, head: headChunks, reader, pendingRead: null, finishReason: state.finishReason });
    }
  }
}

// Rebuild a ReadableStream that replays the buffered head bytes, then the handed-off in-flight
// read (if the peek ended on a deadline), then whatever remains from the reader. Sequential —
// only ever one outstanding reader.read() at a time.
export function reconstructStream(head, reader, pendingRead = null) {
  let pending = pendingRead;
  if (pending) pending.catch(() => {});
  return new ReadableStream({
    start(controller) {
      for (const chunk of head) controller.enqueue(chunk);
    },
    async pull(controller) {
      let result;
      if (pending) { result = await pending; pending = null; }
      else { result = await reader.read(); }
      const { done, value } = result;
      if (done) { controller.close(); return; }
      controller.enqueue(value);
    },
    cancel(reason) {
      if (pending) {
        pending.catch(() => {});
        pending = null;
      }
      try { reader?.cancel?.(reason)?.catch?.(() => {}); } catch {}
    },
  });
}

const CONTINUE_PROMPT = "Continue seamlessly from your partial response without repeating already emitted text.";
const encoder = new TextEncoder();
const SSE_DONE_FRAME = encoder.encode("data: [DONE]\n\n");

export function extractTextFromSSELine(line) {
  const parsed = parseSSELine(line.trimStart());
  if (!parsed || parsed.done) return "";
  if (typeof parsed.type === "string" && !Array.isArray(parsed.choices)) {
    if (parsed.type === CLAUDE_EVENT.CONTENT_BLOCK_DELTA && parsed.delta?.type === CLAUDE_DELTA.TEXT) {
      return typeof parsed.delta.text === "string" ? parsed.delta.text : "";
    }
    if (parsed.type === CLAUDE_EVENT.CONTENT_BLOCK_START && parsed.content_block?.type === CLAUDE_BLOCK.TEXT) {
      return typeof parsed.content_block.text === "string" ? parsed.content_block.text : "";
    }
    if (parsed.type === RESPONSES_EVENT.OUTPUT_TEXT_DELTA) {
      return typeof parsed.delta === "string" ? parsed.delta : "";
    }
    return "";
  }
  const delta = parsed.choices?.[0]?.delta;
  if (!delta) return "";
  if (typeof delta.content === "string") return delta.content;
  if (typeof delta.output_text === "string") return delta.output_text;
  return "";
}

export function buildContinuationBody(originalBody, partialText, { format = FORMATS.OPENAI } = {}) {
  const body = structuredClone(originalBody || {});
  if (format === "responses" || (format !== "gemini" && format !== FORMATS.CLAUDE && Array.isArray(body.input))) {
    const baseInput = typeof body.input === "string"
      ? [{ role: "user", content: body.input }]
      : Array.isArray(body.input) ? body.input : [];
    body.input = [
      ...baseInput,
      { role: "assistant", content: partialText },
      { role: "user", content: CONTINUE_PROMPT },
    ];
    return body;
  }
  if (format === "gemini" || Array.isArray(body.contents) || Array.isArray(body.request?.contents)) {
    const target = body.request && typeof body.request === "object" ? body.request : body;
    const contents = Array.isArray(target.contents) ? target.contents : [];
    target.contents = [
      ...contents,
      { role: "model", parts: [{ text: partialText }] },
      { role: "user", parts: [{ text: CONTINUE_PROMPT }] },
    ];
    return body;
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  body.messages = [
    ...messages,
    { role: "assistant", content: partialText },
    { role: "user", content: CONTINUE_PROMPT },
  ];
  return body;
}

function isTerminalSSELine(line) {
  const trimmed = line.trimStart();
  const parsed = parseSSELine(trimmed);
  if (!parsed) return false;
  if (parsed.done) return true;
  if (parsed.type === "message_stop") return true;
  return inspectSSELine(trimmed).finishReason !== null;
}

function isDoneSSELine(line) {
  const parsed = parseSSELine(line.trimStart());
  return Boolean(parsed?.done);
}

function rewriteSSELineText(line, newText) {
  const parsed = parseSSELine(line.trimStart());
  if (!parsed || parsed.done) return line;
  if (typeof parsed.type === "string" && !Array.isArray(parsed.choices)) {
    if (parsed.type === CLAUDE_EVENT.CONTENT_BLOCK_DELTA && parsed.delta?.type === CLAUDE_DELTA.TEXT) {
      parsed.delta.text = newText;
    } else if (parsed.type === CLAUDE_EVENT.CONTENT_BLOCK_START && parsed.content_block?.type === CLAUDE_BLOCK.TEXT) {
      parsed.content_block.text = newText;
    } else if (parsed.type === RESPONSES_EVENT.OUTPUT_TEXT_DELTA) {
      parsed.delta = newText;
    }
  } else if (parsed.choices?.[0]?.delta) {
    if (typeof parsed.choices[0].delta.content === "string") {
      parsed.choices[0].delta.content = newText;
    } else if (typeof parsed.choices[0].delta.output_text === "string") {
      parsed.choices[0].delta.output_text = newText;
    }
  }
  return `data: ${JSON.stringify(parsed)}`;
}

function findPrefixOverlap(accumulatedText, fallbackText) {
  const maxLen = Math.min(accumulatedText.length, fallbackText.length);
  for (let k = maxLen; k > 0; k--) {
    if (accumulatedText.endsWith(fallbackText.slice(0, k))) return k;
  }
  return 0;
}

function hasPotentialOverlap(accumulatedText, fallbackText) {
  if (!fallbackText || !accumulatedText) return false;
  for (let i = 0; i < accumulatedText.length; i++) {
    const suffix = accumulatedText.slice(i);
    if (suffix.startsWith(fallbackText) || fallbackText.startsWith(suffix)) return true;
  }
  return false;
}

function emitTrimmedLines(lines, accumulatedText, fallbackText, controller) {
  let overlapRemaining = findPrefixOverlap(accumulatedText, fallbackText);
  for (const rawLine of lines) {
    if (overlapRemaining > 0) {
      const txt = extractTextFromSSELine(rawLine);
      if (txt.length > 0) {
        if (txt.length <= overlapRemaining) {
          overlapRemaining -= txt.length;
          continue;
        }
        const trimmed = txt.slice(overlapRemaining);
        overlapRemaining = 0;
        controller.enqueue(encoder.encode(`${rewriteSSELineText(rawLine, trimmed)}\n`));
        continue;
      }
    }
    if (rawLine.length > 0) {
      controller.enqueue(encoder.encode(`${rawLine}\n`));
    } else {
      controller.enqueue(encoder.encode("\n"));
    }
  }
}

async function readWithOptionalTimeout(reader, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return reader.read();
  let timer = null;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Head wait timeout")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isToolCallSSELine(line) {
  const parsed = parseSSELine(line.trimStart());
  if (!parsed || parsed.done) return false;
  if (typeof parsed.type === "string" && !Array.isArray(parsed.choices)) {
    if (
      parsed.type === CLAUDE_EVENT.CONTENT_BLOCK_START &&
      (parsed.content_block?.type === CLAUDE_BLOCK.TOOL_USE ||
        parsed.content_block?.type === CLAUDE_BLOCK.SERVER_TOOL_USE)
    ) {
      return true;
    }
    if (parsed.type === CLAUDE_EVENT.CONTENT_BLOCK_DELTA && parsed.delta?.type === CLAUDE_DELTA.INPUT_JSON) {
      return true;
    }
    if (RESPONSES_TOOL_ITEMS.has(parsed.item?.type)) return true;
    if (
      parsed.type === RESPONSES_EVENT.FUNCTION_CALL_ARGUMENTS_DELTA ||
      parsed.type === RESPONSES_EVENT.CUSTOM_TOOL_CALL_INPUT_DELTA
    ) {
      return true;
    }
    return false;
  }
  if (Array.isArray(parsed.choices)) {
    return parsed.choices.some(
      (c) =>
        (Array.isArray(c.delta?.tool_calls) && c.delta.tool_calls.length > 0) ||
        (Array.isArray(c.message?.tool_calls) && c.message.tool_calls.length > 0)
    );
  }
  if (Array.isArray(parsed.candidates)) {
    return parsed.candidates.some((c) => c.content?.parts?.some((p) => Boolean(p?.functionCall)));
  }
  return false;
}

export function createStitchingStream(primaryResponse, { onMidStreamDrop, maxHeadWaitMs, signal } = {}) {
  if (!primaryResponse?.body) return primaryResponse;

  const reader = primaryResponse.body.getReader();
  const decoder = new TextDecoder();
  let fbReader = null;
  let cancelled = false;
  let accumulatedText = "";
  let sawTerminal = false;
  let sawDone = false;
  let sawToolCall = false;
  let isClaudeStream = false;
  let chunksEmitted = 0;
  let textBuf = "";

  const scanLineMeta = (line) => {
    const trimmed = line.trimStart();
    const parsed = parseSSELine(trimmed);
    if (parsed && !parsed.done && typeof parsed.type === "string" && !Array.isArray(parsed.choices)) {
      if (
        parsed.type === CLAUDE_EVENT.MESSAGE_START ||
        parsed.type === CLAUDE_EVENT.CONTENT_BLOCK_START ||
        parsed.type === CLAUDE_EVENT.CONTENT_BLOCK_DELTA ||
        parsed.type === CLAUDE_EVENT.MESSAGE_DELTA ||
        parsed.type === "message_stop"
      ) {
        isClaudeStream = true;
      }
    }
    if (isToolCallSSELine(line)) sawToolCall = true;
    accumulatedText += extractTextFromSSELine(line);
    if (isTerminalSSELine(line)) sawTerminal = true;
    if (isDoneSSELine(line)) sawDone = true;
  };

  const stream = new ReadableStream({
    async start(controller) {
      const enqueueSafe = (bytes) => {
        if (cancelled) return;
        try { controller.enqueue(bytes); } catch {}
      };
      const closeSafe = () => {
        if (cancelled) return;
        try { controller.close(); } catch {}
      };
      const errorSafe = (err) => {
        if (cancelled) return;
        try { controller.error(err); } catch {}
      };
      const emitEndMarker = (alreadyDone) => {
        if (alreadyDone || isClaudeStream) return;
        enqueueSafe(SSE_DONE_FRAME);
      };

      const onSignalAbort = () => {
        cancelled = true;
        try { reader.cancel(signal?.reason).catch(() => {}); } catch {}
        try { fbReader?.cancel?.(signal?.reason)?.catch?.(() => {}); } catch {}
      };
      const detachAbort = () => {
        if (signal) signal.removeEventListener("abort", onSignalAbort);
      };
      if (signal) {
        if (signal.aborted) {
          onSignalAbort();
          try { controller.close(); } catch {}
          return;
        }
        signal.addEventListener("abort", onSignalAbort, { once: true });
      }

      let primaryError = null;
      let hasUnterminatedTrailingFragment = false;
      try {
        while (!cancelled) {
          if (signal?.aborted) {
            onSignalAbort();
            break;
          }
          const { done, value } = await readWithOptionalTimeout(
            reader,
            chunksEmitted === 0 ? maxHeadWaitMs : 0
          );
          if (done) {
            if (textBuf) {
              scanLineMeta(textBuf);
              if (textBuf.trim().length > 0 && !parseSSELine(textBuf.trimStart())) {
                hasUnterminatedTrailingFragment = true;
              }
            }
            break;
          }
          chunksEmitted++;
          textBuf += decoder.decode(value, { stream: true });
          const lines = textBuf.split("\n");
          textBuf = lines.pop();
          for (const line of lines) scanLineMeta(line);
          enqueueSafe(value);
        }
      } catch (err) {
        primaryError = err;
        if (textBuf.trim().length > 0) {
          hasUnterminatedTrailingFragment = true;
        }
      }

      if (cancelled || signal?.aborted) {
        detachAbort();
        try { reader.cancel(signal?.reason).catch(() => {}); } catch {}
        try { controller.close(); } catch {}
        return;
      }

      const needsStitch =
        !sawToolCall &&
        !hasUnterminatedTrailingFragment &&
        accumulatedText.length > 0 &&
        (primaryError !== null || !sawTerminal);
      if (!needsStitch) {
        detachAbort();
        if (primaryError) {
          try { reader.cancel(primaryError).catch(() => {}); } catch {}
        }
        if (primaryError && (accumulatedText.length === 0 || sawToolCall || hasUnterminatedTrailingFragment)) {
          errorSafe(primaryError);
          return;
        }
        closeSafe();
        return;
      }

      try { reader.cancel(primaryError || "mid_stream_drop").catch(() => {}); } catch {}

      if (typeof onMidStreamDrop !== "function") {
        detachAbort();
        emitEndMarker(sawDone);
        closeSafe();
        return;
      }

      let fallbackRes;
      try {
        fallbackRes = await onMidStreamDrop({ accumulatedText, chunksEmitted, error: primaryError });
      } catch (err) {
        detachAbort();
        const errPayload = `data: ${JSON.stringify({ error: { message: err?.message || "Mid-stream failover failed" } })}\n\n`;
        enqueueSafe(encoder.encode(errPayload));
        emitEndMarker(sawDone);
        closeSafe();
        return;
      }

      if (cancelled || signal?.aborted || !fallbackRes?.body) {
        detachAbort();
        if (fallbackRes?.body) {
          try { fallbackRes.body.cancel(signal?.reason || "cancelled").catch(() => {}); } catch {}
        }
        if (cancelled || signal?.aborted) {
          try { controller.close(); } catch {}
          return;
        }
        emitEndMarker(sawDone);
        closeSafe();
        return;
      }

      const fbCt = (fallbackRes.headers?.get?.("content-type") || "").toLowerCase();
      if (fbCt && !fbCt.includes("text/event-stream") && !fbCt.includes("octet-stream")) {
        detachAbort();
        try { await fallbackRes.body.cancel(); } catch {}
        emitEndMarker(sawDone);
        closeSafe();
        return;
      }

      fbReader = fallbackRes.body.getReader();
      const fbDecoder = new TextDecoder();
      let fbBuf = "";
      let bufferedLines = [];
      let fbHeadText = "";
      let overlapResolved = false;
      let fbSawDone = sawDone;
      const emitQueueController = { enqueue: enqueueSafe };

      try {
        while (!cancelled) {
          if (signal?.aborted) {
            try { await fbReader.cancel(signal.reason); } catch {}
            throw signal.reason || new Error("Aborted");
          }
          const { done, value } = await fbReader.read();
          if (done) {
            if (fbBuf) {
              if (isDoneSSELine(fbBuf)) fbSawDone = true;
              if (!overlapResolved) {
                bufferedLines.push(fbBuf);
                fbHeadText += extractTextFromSSELine(fbBuf);
              } else {
                enqueueSafe(encoder.encode(`${fbBuf}\n`));
              }
              fbBuf = "";
            }
            if (!overlapResolved && bufferedLines.length > 0) {
              emitTrimmedLines(bufferedLines, accumulatedText, fbHeadText, emitQueueController);
              overlapResolved = true;
            }
            break;
          }

          if (overlapResolved) {
            const chunkText = fbDecoder.decode(value, { stream: true });
            for (const line of chunkText.split("\n")) {
              if (isDoneSSELine(line)) fbSawDone = true;
            }
            enqueueSafe(value);
            continue;
          }

          fbBuf += fbDecoder.decode(value, { stream: true });
          const lines = fbBuf.split("\n");
          fbBuf = lines.pop();
          for (const line of lines) {
            if (isDoneSSELine(line)) fbSawDone = true;
            bufferedLines.push(line);
            fbHeadText += extractTextFromSSELine(line);
          }

          if (
            fbHeadText.length >= accumulatedText.length ||
            (fbHeadText.length > 0 && !hasPotentialOverlap(accumulatedText, fbHeadText))
          ) {
            emitTrimmedLines(bufferedLines, accumulatedText, fbHeadText, emitQueueController);
            if (fbBuf) {
              enqueueSafe(encoder.encode(fbBuf));
              fbBuf = "";
            }
            bufferedLines = [];
            overlapResolved = true;
          }
        }
      } catch (err) {
        if (!cancelled) {
          if (!overlapResolved && bufferedLines.length > 0) {
            emitTrimmedLines(bufferedLines, accumulatedText, fbHeadText, emitQueueController);
            if (fbBuf) {
              enqueueSafe(encoder.encode(fbBuf));
              fbBuf = "";
            }
          }
          const errPayload = `data: ${JSON.stringify({ error: { message: err?.message || "Fallback stream interrupted" } })}\n\n`;
          enqueueSafe(encoder.encode(errPayload));
        }
      } finally {
        detachAbort();
        if (!cancelled) {
          emitEndMarker(fbSawDone);
          closeSafe();
        } else {
          try { controller.close(); } catch {}
        }
      }
    },
    cancel(reason) {
      cancelled = true;
      try { reader.cancel(reason).catch(() => {}); } catch {}
      if (fbReader) {
        try { fbReader.cancel(reason).catch(() => {}); } catch {}
      }
    },
  });

  return new Response(stream, {
    status: primaryResponse.status,
    statusText: primaryResponse.statusText,
    headers: primaryResponse.headers,
  });
}

function linkAbortSignal(controller, externalSignal) {
  if (!externalSignal) return () => {};
  if (externalSignal.aborted) {
    controller.abort(externalSignal.reason);
    return () => {};
  }
  const onAbort = () => controller.abort(externalSignal.reason);
  externalSignal.addEventListener("abort", onAbort, { once: true });
  return () => externalSignal.removeEventListener("abort", onAbort);
}

function isSSEResponse(res) {
  if (!res?.body) return false;
  const ct = (res.headers?.get?.("content-type") || "").toLowerCase();
  return ct.includes("text/event-stream");
}

async function probeHedgedResponse(res, signal) {
  if (!isSSEResponse(res)) {
    return { usable: true, response: res };
  }
  const peeked = await peekStreamForContent(res.body, { signal });
  if (peeked.aborted) {
    return { usable: false, aborted: true };
  }
  const hasContent = peeked.outcome === "content";
  const noRetryEmpty = !hasContent && isNoRetryFinish(peeked.finishReason);
  const terminalEmpty = !hasContent && !noRetryEmpty && !peeked.error;
  if (hasContent || noRetryEmpty || terminalEmpty) {
    const response = new Response(reconstructStream(peeked.head, peeked.reader, peeked.pendingRead), {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    return {
      usable: hasContent || noRetryEmpty,
      terminalEmpty,
      response,
      peeked: {
        outcome: peeked.outcome,
        finishReason: peeked.finishReason,
        timedOut: peeked.timedOut,
      },
    };
  }
  try { peeked.reader?.cancel?.().catch(() => {}); } catch {}
  return {
    usable: false,
    error: peeked.error || new Error(`empty generation (${peeked.finishReason || "no-content"})`),
  };
}

export async function raceHedgedCandidates({
  models,
  dispatchCandidate,
  hedgeDelayMs = 450,
  isSuccessResponse = (res) => Boolean(res?.ok),
  signal,
} = {}) {
  if (!Array.isArray(models) || models.length === 0) {
    return { ok: false, responses: [], errors: [], dispatchedCount: 0 };
  }
  if (signal?.aborted) {
    return { ok: false, responses: [], errors: [signal.reason || new Error("Aborted")], dispatchedCount: 0 };
  }

  const responses = [];
  const errors = [];
  let dispatchedCount = 0;

  if (models.length === 1) {
    const ac = new AbortController();
    const unlink = linkAbortSignal(ac, signal);
    dispatchedCount = 1;
    try {
      const res = await dispatchCandidate(models[0], ac.signal);
      let ok = false;
      try {
        ok = Boolean(isSuccessResponse(res));
      } catch (err) {
        res?.body?.cancel?.().catch(() => {});
        throw err;
      }
      if (ok) {
        const probed = await probeHedgedResponse(res, ac.signal);
        if (probed.usable || probed.terminalEmpty) {
          return {
            ok: true,
            model: models[0],
            index: 0,
            response: probed.response,
            dispatchedCount,
            ...(probed.peeked ? { peeked: probed.peeked } : {}),
          };
        }
        if (probed.error) errors.push(probed.error);
      } else if (res) {
        responses.push(res);
      }
    } catch (err) {
      errors.push(err);
    } finally {
      unlink();
    }
    return { ok: false, responses, errors, dispatchedCount };
  }

  return new Promise((resolve) => {
    const controllers = [new AbortController(), new AbortController()];
    const unlinks = [
      linkAbortSignal(controllers[0], signal),
      linkAbortSignal(controllers[1], signal),
    ];
    let settled = false;
    let backupStarted = false;
    let hedgeTimer = null;
    let pendingCount = 0;
    let emptyCandidate = null;

    const disposeResponses = () => {
      for (const r of responses) {
        r?.body?.cancel?.().catch(() => {});
      }
      responses.length = 0;
    };

    const disposeEmptyCandidate = () => {
      if (emptyCandidate) {
        emptyCandidate.response?.body?.cancel?.().catch(() => {});
        emptyCandidate = null;
      }
    };

    const cleanupAll = () => {
      if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
      unlinks[0]();
      unlinks[1]();
    };

    const cancelLoser = (loserIdx) => {
      controllers[loserIdx].abort();
    };

    const checkAllFailed = () => {
      if (!settled && (backupStarted || signal?.aborted) && pendingCount === 0) {
        settled = true;
        cleanupAll();
        if (emptyCandidate && !signal?.aborted) {
          const winner = emptyCandidate;
          emptyCandidate = null;
          disposeResponses();
          resolve({ ok: true, ...winner, dispatchedCount });
          return;
        }
        disposeEmptyCandidate();
        resolve({ ok: false, responses, errors, dispatchedCount });
      }
    };

    const triggerBackupOrCheckFailed = (idx) => {
      if (idx === 0 && !backupStarted && !signal?.aborted) {
        if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
        backupStarted = true;
        launch(1);
        return;
      }
      checkAllFailed();
    };

    const launch = (idx) => {
      if (settled || signal?.aborted) {
        if (signal?.aborted && !settled) {
          settled = true;
          cleanupAll();
          disposeEmptyCandidate();
          errors.push(signal.reason || new Error("Aborted"));
          resolve({ ok: false, responses, errors, dispatchedCount });
        }
        return;
      }
      dispatchedCount++;
      pendingCount++;
      let slotSettled = false;
      const finishSlot = () => {
        if (!slotSettled) {
          slotSettled = true;
          pendingCount--;
        }
      };
      Promise.resolve()
        .then(() => dispatchCandidate(models[idx], controllers[idx].signal))
        .then(async (res) => {
          if (settled) {
            finishSlot();
            res?.body?.cancel?.().catch(() => {});
            return;
          }
          let ok = false;
          try {
            ok = Boolean(isSuccessResponse(res));
          } catch (err) {
            finishSlot();
            res?.body?.cancel?.().catch(() => {});
            errors.push(err);
            triggerBackupOrCheckFailed(idx);
            return;
          }
          if (!ok) {
            finishSlot();
            if (res) responses.push(res);
            triggerBackupOrCheckFailed(idx);
            return;
          }
          const probed = await probeHedgedResponse(res, controllers[idx].signal);
          finishSlot();
          if (settled) {
            probed.response?.body?.cancel?.().catch(() => {});
            return;
          }
          if (signal?.aborted) {
            probed.response?.body?.cancel?.().catch(() => {});
            disposeEmptyCandidate();
            settled = true;
            cleanupAll();
            errors.push(signal.reason || new Error("Aborted"));
            resolve({ ok: false, responses, errors, dispatchedCount });
            return;
          }
          if (probed.usable) {
            settled = true;
            cleanupAll();
            disposeEmptyCandidate();
            disposeResponses();
            cancelLoser(idx === 0 ? 1 : 0);
            resolve({
              ok: true,
              model: models[idx],
              index: idx,
              response: probed.response,
              dispatchedCount,
              ...(probed.peeked ? { peeked: probed.peeked } : {}),
            });
            return;
          }
          if (probed.terminalEmpty) {
            if (!emptyCandidate) {
              emptyCandidate = {
                model: models[idx],
                index: idx,
                response: probed.response,
                peeked: probed.peeked,
              };
            } else {
              probed.response?.body?.cancel?.().catch(() => {});
            }
          } else if (probed.error) {
            errors.push(probed.error);
          }
          triggerBackupOrCheckFailed(idx);
        })
        .catch((err) => {
          finishSlot();
          if (settled) return;
          errors.push(err);
          triggerBackupOrCheckFailed(idx);
        });
    };

    launch(0);
    hedgeTimer = setTimeout(() => {
      hedgeTimer = null;
      if (!settled && !backupStarted && !signal?.aborted) {
        backupStarted = true;
        launch(1);
      }
    }, Math.max(0, hedgeDelayMs));
  });
}
