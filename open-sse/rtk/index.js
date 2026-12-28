// RTK port: compress tool_result content in LLM request bodies
// Applied in chatCore on the source-format body, before translateRequest.
import { RAW_CAP, MIN_COMPRESS_SIZE, NORMALIZE_MIN_CHARS } from "./constants.js";
import { autoDetectFilter } from "./autodetect.js";
import { safeApply } from "./applyFilter.js";
import { hashCompressionKey, getCachedCompression, setCachedCompression } from "./compressCas.js";
import { extractErrorLog } from "./toolPruner.js";
import { CLAUDE_TOOL_SUFFIX, AG_TOOL_SUFFIX } from "../config/appConstants.js";

const RE_ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const RE_ANSI_OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g;

const READ_TOOL_NAMES = new Set(["read", "read_file", "readfile", "read_file_v2", "view", "view_file"]);
const CLOAKED_TOOL_SUFFIXES = Array.from(new Set(
  [CLAUDE_TOOL_SUFFIX, AG_TOOL_SUFFIX, "_ag"]
    .filter((suffix) => typeof suffix === "string" && suffix.length > 0)
    .map((suffix) => suffix.toLowerCase())
));

function isReadTool(name) {
  if (typeof name !== "string") return false;
  let normalized = name.toLowerCase();
  for (const suffix of CLOAKED_TOOL_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      normalized = normalized.slice(0, -suffix.length);
      break;
    }
  }
  return READ_TOOL_NAMES.has(normalized);
}

export function normalizeToolResult(text) {
  if (typeof text !== "string" || text.length < NORMALIZE_MIN_CHARS) return text;

  let out = text;
  if (out.includes("\x1b")) {
    out = out.replace(RE_ANSI_OSC, "").replace(RE_ANSI_CSI, "");
  }
  out = out.split("\n").map(normalizeLine).join("\n");

  return out.length < text.length ? out : text;
}

function normalizeLine(line) {
  let l = line.endsWith("\r") ? line.slice(0, -1) : line;
  const lastCr = l.lastIndexOf("\r");
  if (lastCr !== -1) l = l.slice(lastCr + 1);
  return l.trimEnd();
}

function buildToolNameMap(items) {
  const map = new Map();
  for (const msg of items) {
    if (!msg) continue;
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === "tool_use" && block.id && block.name) map.set(block.id, block.name);
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc?.id && tc?.function?.name) map.set(tc.id, tc.function.name);
      }
    }
    if (msg.type === "function_call" && msg.call_id && msg.name) map.set(msg.call_id, msg.name);
  }
  return map;
}

// Compress tool_result content in-place. Returns stats or null if disabled/failed.
export function compressMessages(body, enabled, { errorExtract = false } = {}) {
  if (!enabled) return null;
  if (!body) return null;

  // Kiro format: conversationState.history + conversationState.currentMessage
  if (body.conversationState) {
    return compressKiroFormat(body, enabled, { errorExtract });
  }

  // Support both OpenAI/Claude "messages" and OpenAI Responses "input"
  const items = Array.isArray(body.messages) ? body.messages
    : Array.isArray(body.input) ? body.input
    : null;
  if (!items) return null;

  const toolNames = buildToolNameMap(items);
  const stats = { bytesBefore: 0, bytesAfter: 0, hits: [], cacheHits: 0 };
  try {
    for (let i = 0; i < items.length; i++) {
      const msg = items[i];
      if (!msg) continue;

      // Shape 4: OpenAI Responses — top-level { type:"function_call_output", output: string | [{type:"input_text", text}] }
      if (msg.type === "function_call_output") {
        const toolName = toolNames.get(msg.call_id);
        if (typeof msg.output === "string") {
          msg.output = compressText(msg.output, stats, "openai-responses-string", toolName);
        } else if (Array.isArray(msg.output)) {
          for (let k = 0; k < msg.output.length; k++) {
            const part = msg.output[k];
            if (part && part.type === "input_text" && typeof part.text === "string") {
              part.text = compressText(part.text, stats, "openai-responses-array", toolName);
            }
          }
        }
        continue;
      }

      // Shape 1: OpenAI tool message — { role:"tool", content: "string" }
      if (msg.role === "tool" && typeof msg.content === "string") {
        msg.content = compressText(msg.content, stats, "openai-tool", toolNames.get(msg.tool_call_id));
        continue;
      }

      if (!Array.isArray(msg.content)) continue;

      // Shape 1b: OpenAI tool message — { role:"tool", content:[{type:"text", text:"..."}] }
      if (msg.role === "tool") {
        const toolName = toolNames.get(msg.tool_call_id);
        for (let k = 0; k < msg.content.length; k++) {
          const part = msg.content[k];
          if (part && part.type === "text" && typeof part.text === "string") {
            part.text = compressText(part.text, stats, "openai-tool-array", toolName);
          }
        }
        continue;
      }

      // Shape 2/3: blocks array with tool_result entries
      for (let j = 0; j < msg.content.length; j++) {
        const block = msg.content[j];
        if (!block || block.type !== "tool_result") continue;
        if (block.is_error === true) {
          if (errorExtract && typeof block.content === "string") {
            block.content = compressErrorText(block.content, stats, "claude-error-string");
          } else if (errorExtract && Array.isArray(block.content)) {
            for (let k = 0; k < block.content.length; k++) {
              const part = block.content[k];
              if (part && part.type === "text" && typeof part.text === "string") {
                part.text = compressErrorText(part.text, stats, "claude-error-array");
              }
            }
          }
          continue;
        }

        const toolName = toolNames.get(block.tool_use_id);
        if (typeof block.content === "string") {
          // Shape 2: claude string form
          block.content = compressText(block.content, stats, "claude-string", toolName);
        } else if (Array.isArray(block.content)) {
          // Shape 3: claude array form — compress each text part
          for (let k = 0; k < block.content.length; k++) {
            const part = block.content[k];
            if (part && part.type === "text" && typeof part.text === "string") {
              part.text = compressText(part.text, stats, "claude-array", toolName);
            }
          }
        }
      }
    }
  } catch (e) {
    console.warn("[RTK] compressMessages error:", e.message);
    return null;
  }
  return stats;
}

// Compress Kiro format: conversationState.history[].userInputMessage.userInputMessageContext.toolResults[].content[].text
function compressKiroFormat(body, enabled, { errorExtract = false } = {}) {
  const stats = { bytesBefore: 0, bytesAfter: 0, hits: [], cacheHits: 0 };
  try {
    const state = body.conversationState;
    const allMessages = [...(Array.isArray(state?.history) ? state.history : [])];
    if (state?.currentMessage) allMessages.push(state.currentMessage);

    const toolNames = buildKiroToolNameMap(allMessages);
    for (const msg of allMessages) {
      const toolResults = msg?.userInputMessage?.userInputMessageContext?.toolResults;
      if (!Array.isArray(toolResults)) continue;

      for (const tr of toolResults) {
        if (tr.status === "error") {
          if (errorExtract && Array.isArray(tr.content)) {
            for (const part of tr.content) {
              if (part && typeof part.text === "string") {
                part.text = compressErrorText(part.text, stats, "kiro-error-tool-result");
              }
            }
          }
          continue;
        }
        if (!Array.isArray(tr.content)) continue;

        const toolName = toolNames.get(tr.toolUseId);
        for (const part of tr.content) {
          if (part && typeof part.text === "string") {
            part.text = compressText(part.text, stats, "kiro-tool-result", toolName);
          }
        }
      }
    }
  } catch (e) {
    console.warn("[RTK] compressKiroFormat error:", e.message);
    return null;
  }
  return stats;
}

function buildKiroToolNameMap(messages) {
  const map = new Map();
  for (const msg of messages) {
    const uses = msg?.assistantResponseMessage?.toolUses;
    if (!Array.isArray(uses)) continue;
    for (const use of uses) {
      if (use?.toolUseId && use?.name) map.set(use.toolUseId, use.name);
    }
  }
  return map;
}

function compressText(text, stats, shape, toolName) {
  const bytesIn = text.length;
  stats.bytesBefore += bytesIn;

  if (bytesIn < MIN_COMPRESS_SIZE || bytesIn > RAW_CAP) {
    stats.bytesAfter += bytesIn;
    return text;
  }

  if (isReadTool(toolName)) {
    stats.bytesAfter += bytesIn;
    return text;
  }

  const normalizeMode = toolName ? "norm" : "raw";
  const cacheKey = hashCompressionKey("rtk", shape, normalizeMode, text);
  const cached = getCachedCompression(cacheKey);
  if (cached !== undefined) {
    stats.cacheHits += 1;
    stats.bytesAfter += cached.text.length;
    if (cached.filter) {
      stats.hits.push({ shape, filter: cached.filter, saved: bytesIn - cached.text.length, cached: true });
    }
    return cached.text;
  }

  const base = toolName ? normalizeToolResult(text) : text;
  const fn = autoDetectFilter(base);
  let out = fn ? safeApply(fn, base) : base;

  if (!out || out.length === 0 || out.length >= bytesIn) out = base;
  if (!out || out.length === 0 || out.length >= bytesIn) {
    stats.bytesAfter += bytesIn;
    setCachedCompression(cacheKey, { text, filter: null });
    return text;
  }

  const filterName = fn && out !== base ? fn.filterName || fn.name : "normalize";
  setCachedCompression(cacheKey, { text: out, filter: filterName });
  stats.bytesAfter += out.length;
  stats.hits.push({ shape, filter: filterName, saved: bytesIn - out.length });
  return out;
}

// Convenience: format a log line from stats
export function formatRtkLog(stats) {
  if (!stats || !stats.hits || stats.hits.length === 0) return null;
  const saved = stats.bytesBefore - stats.bytesAfter;
  const pct = stats.bytesBefore > 0 ? ((saved / stats.bytesBefore) * 100).toFixed(1) : "0";
  const filters = Array.from(new Set(stats.hits.map(h => h.filter))).join(",");
  return `[RTK] saved ${saved}B / ${stats.bytesBefore}B (${pct}%) via [${filters}] hits=${stats.hits.length}`;
}

function compressErrorText(text, stats, shape) {
  const bytesIn = text.length;
  stats.bytesBefore += bytesIn;
  if (bytesIn > RAW_CAP) {
    stats.bytesAfter += bytesIn;
    return text;
  }
  const cacheKey = hashCompressionKey("rtk-err", shape, text);
  const cached = getCachedCompression(cacheKey);
  if (cached !== undefined) {
    stats.cacheHits += 1;
    stats.bytesAfter += cached.text.length;
    if (cached.filter) {
      stats.hits.push({ shape, filter: cached.filter, saved: bytesIn - cached.text.length, cached: true });
    }
    return cached.text;
  }
  const out = extractErrorLog(text);
  if (!out) {
    stats.bytesAfter += bytesIn;
    setCachedCompression(cacheKey, { text, filter: null });
    return text;
  }
  setCachedCompression(cacheKey, { text: out, filter: "error-extract" });
  stats.bytesAfter += out.length;
  stats.hits.push({ shape, filter: "error-extract", saved: bytesIn - out.length });
  return out;
}

export { injectDejaVuHints } from "./dejaVuHint.js";
export { pruneSupersededFileReads } from "./surgicalPrune.js";
export { pruneToolsForTurn, extractErrorLog } from "./toolPruner.js";
