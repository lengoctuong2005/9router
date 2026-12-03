// Tool call helper functions for translator

import crypto from "node:crypto";
import { FORMATS } from "../formats.js";

// Anthropic tool_use.id must match: ^[a-zA-Z0-9_-]+$
const TOOL_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export function clampToolCallId(id, maxLen = 40) {
  if (typeof id !== "string" || !id || !Number.isFinite(maxLen) || maxLen <= 0 || id.length <= maxLen) {
    return id;
  }
  const digest = crypto.createHash("sha256").update(id).digest("hex").slice(0, 8);
  const prefixLen = Math.max(1, maxLen - digest.length - 1);
  return `${id.slice(0, prefixLen)}_${digest}`;
}

// Fallback streaming tool_call id when provider omits one (index optional)
export function fallbackToolCallId(index) {
  return index === undefined ? `call_${Date.now()}` : `call_${index}_${Date.now()}`;
}

// Generate deterministic tool call ID from position + tool name (cache-friendly)
export function generateToolCallId(msgIndex = 0, tcIndex = 0, toolName = "") {
  const name = toolName ? `_${toolName.replace(/[^a-zA-Z0-9_-]/g, "")}` : "";
  return `call_msg${msgIndex}_tc${tcIndex}${name}`;
}

// Sanitize ID to match Anthropic pattern: keep only alphanumeric, underscore, hyphen
function sanitizeToolId(id) {
  if (!id || typeof id !== "string") return null;
  const sanitized = id.replace(/[^a-zA-Z0-9_-]/g, "");
  return sanitized.length > 0 ? sanitized : null;
}

function allocateUniqueToolId(rawId, fallbackId, usedIds, maxIdLength = null) {
  let sanitized = sanitizeToolId(rawId);
  let fallback = sanitizeToolId(fallbackId) || "call_0";
  if (maxIdLength !== null) {
    if (sanitized && sanitized.length > maxIdLength) sanitized = clampToolCallId(sanitized, maxIdLength);
    if (fallback.length > maxIdLength) fallback = clampToolCallId(fallback, maxIdLength);
  }
  let candidate = sanitized && !usedIds.has(sanitized) ? sanitized : fallback;
  if (usedIds.has(candidate)) {
    let suffix = 1;
    while (true) {
      const next = maxIdLength !== null
        ? clampToolCallId(`${candidate}_${suffix}`, maxIdLength)
        : `${candidate}_${suffix}`;
      if (!usedIds.has(next)) {
        candidate = next;
        break;
      }
      suffix++;
    }
  }
  usedIds.add(candidate);
  return candidate;
}

export function ensureToolCallIds(body, options = {}) {
  if (!body?.messages || !Array.isArray(body.messages)) return body;
  const maxIdLength = Number.isFinite(options?.maxIdLength) && options.maxIdLength > 0
    ? options.maxIdLength
    : null;

  let activeRemap = new Map();
  let activeOrderedIds = [];
  let answeredInTurn = new Set();

  for (let i = 0; i < body.messages.length; i++) {
    const msg = body.messages[i];

    if (msg.role === "assistant") {
      const usedIds = new Set();
      activeRemap = new Map();
      activeOrderedIds = [];
      answeredInTurn = new Set();

      if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
        for (let j = 0; j < msg.tool_calls.length; j++) {
          const tc = msg.tool_calls[j];
          const rawId = tc.id;
          const needsRegen =
            !rawId ||
            !TOOL_ID_PATTERN.test(rawId) ||
            usedIds.has(rawId) ||
            (maxIdLength !== null && rawId.length > maxIdLength);
          if (needsRegen) {
            const fallback = generateToolCallId(i, j, tc.function?.name);
            const finalId = allocateUniqueToolId(rawId, fallback, usedIds, maxIdLength);
            if (typeof rawId === "string" && rawId.length > 0 && finalId !== rawId && !activeRemap.has(rawId)) {
              activeRemap.set(rawId, finalId);
            }
            tc.id = finalId;
          } else {
            usedIds.add(rawId);
          }
          activeOrderedIds.push(tc.id);
          if (!tc.type) {
            tc.type = "function";
          }
          if (tc.function?.arguments && typeof tc.function.arguments !== "string") {
            tc.function.arguments = JSON.stringify(tc.function.arguments);
          }
        }
      }

      if (Array.isArray(msg.content)) {
        for (let k = 0; k < msg.content.length; k++) {
          const block = msg.content[k];
          if (block?.type === "tool_use") {
            const rawId = block.id;
            const needsRegen =
              !rawId ||
              !TOOL_ID_PATTERN.test(rawId) ||
              usedIds.has(rawId) ||
              (maxIdLength !== null && rawId.length > maxIdLength);
            if (needsRegen) {
              const fallback = generateToolCallId(i, k, block.name);
              const finalId = allocateUniqueToolId(rawId, fallback, usedIds, maxIdLength);
              if (typeof rawId === "string" && rawId.length > 0 && finalId !== rawId && !activeRemap.has(rawId)) {
                activeRemap.set(rawId, finalId);
              }
              block.id = finalId;
            } else {
              usedIds.add(rawId);
            }
            activeOrderedIds.push(block.id);
          }
        }
      }
      continue;
    }

    if (msg.role === "tool") {
      const rawId = msg.tool_call_id;
      const mapped = typeof rawId === "string" ? activeRemap.get(rawId) : null;
      if (mapped && !answeredInTurn.has(mapped)) {
        msg.tool_call_id = mapped;
        answeredInTurn.add(mapped);
      } else if (
        !rawId ||
        !TOOL_ID_PATTERN.test(rawId) ||
        answeredInTurn.has(rawId) ||
        (maxIdLength !== null && rawId.length > maxIdLength)
      ) {
        const nextUnanswered = activeOrderedIds.find(id => !answeredInTurn.has(id));
        if (nextUnanswered) {
          msg.tool_call_id = nextUnanswered;
          answeredInTurn.add(nextUnanswered);
        } else {
          const base = sanitizeToolId(rawId) || generateToolCallId(i, 0);
          msg.tool_call_id = maxIdLength !== null ? clampToolCallId(base, maxIdLength) : base;
        }
      } else {
        answeredInTurn.add(rawId);
      }
    }

    if (Array.isArray(msg.content)) {
      for (let k = 0; k < msg.content.length; k++) {
        const block = msg.content[k];
        if (block?.type === "tool_result") {
          const rawId = block.tool_use_id;
          const mapped = typeof rawId === "string" ? activeRemap.get(rawId) : null;
          if (mapped && !answeredInTurn.has(mapped)) {
            block.tool_use_id = mapped;
            answeredInTurn.add(mapped);
          } else if (
            !rawId ||
            !TOOL_ID_PATTERN.test(rawId) ||
            answeredInTurn.has(rawId) ||
            (maxIdLength !== null && rawId.length > maxIdLength)
          ) {
            const nextUnanswered = activeOrderedIds.find(id => !answeredInTurn.has(id));
            if (nextUnanswered) {
              block.tool_use_id = nextUnanswered;
              answeredInTurn.add(nextUnanswered);
            } else {
              const base = sanitizeToolId(rawId) || generateToolCallId(i, k);
              block.tool_use_id = maxIdLength !== null ? clampToolCallId(base, maxIdLength) : base;
            }
          } else {
            answeredInTurn.add(rawId);
          }
        }
      }
    }
  }

  return body;
}

// Get tool_call ids from assistant message (OpenAI format: tool_calls, Claude format: tool_use in content)
export function getToolCallIds(msg) {
  if (msg.role !== "assistant") return [];

  const ids = [];

  // OpenAI format: tool_calls array
  if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (tc.id) ids.push(tc.id);
    }
  }

  // Claude format: tool_use blocks in content
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block.type === "tool_use" && block.id) {
        ids.push(block.id);
      }
    }
  }

  return ids;
}

export function hasToolResults(msg, toolCallIds, nextMessagesSlice) {
  if (!toolCallIds || !toolCallIds.length) return false;

  const foundIds = new Set();

  if (msg) {
    if (msg.role === "tool" && msg.tool_call_id) {
      foundIds.add(msg.tool_call_id);
    } else if (msg.role === "user" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === "tool_result" && block.tool_use_id) {
          foundIds.add(block.tool_use_id);
        }
      }
    }
  }

  if (Array.isArray(nextMessagesSlice) && nextMessagesSlice.length > 0) {
    const first = nextMessagesSlice[0];
    if (first?.role === "user" && Array.isArray(first.content)) {
      for (const m of nextMessagesSlice) {
        if (!m || m.role !== "user" || !Array.isArray(m.content)) break;
        if (!m.content.some(b => b?.type === "tool_result")) break;
        for (const block of m.content) {
          if (block?.type === "tool_result" && block.tool_use_id) {
            foundIds.add(block.tool_use_id);
          }
        }
      }
    } else {
      for (const m of nextMessagesSlice) {
        if (!m || m.role !== "tool") break;
        if (m.tool_call_id) foundIds.add(m.tool_call_id);
      }
    }
  }

  return toolCallIds.every(id => foundIds.has(id));
}

function isMeaningfulToolResult(block) {
  if (!block || typeof block !== "object") return false;
  if (block.is_error === true) return true;
  if (typeof block.content === "string") return block.content.length > 0;
  if (Array.isArray(block.content)) return block.content.length > 0;
  return block.content != null;
}

export function fixMissingToolResponses(body) {
  if (!body?.messages || !Array.isArray(body.messages)) return body;

  const newMessages = [];

  for (let i = 0; i < body.messages.length; i++) {
    const msg = body.messages[i];
    newMessages.push(msg);

    const toolCallIds = getToolCallIds(msg);
    if (toolCallIds.length === 0) continue;

    const nextMsg = body.messages[i + 1];
    const hasClaudeToolUse = Array.isArray(msg.content) && msg.content.some(b => b?.type === "tool_use" && b.id);
    const hasAdjacentClaudeToolResult = nextMsg?.role === "user" && Array.isArray(nextMsg.content) && nextMsg.content.some(b => b?.type === "tool_result");
    const isClaude = hasClaudeToolUse || hasAdjacentClaudeToolResult;

    const answeredIds = new Set();

    if (isClaude) {
      let k = i + 1;
      while (
        k < body.messages.length
        && body.messages[k]?.role === "user"
        && Array.isArray(body.messages[k].content)
        && body.messages[k].content.some(b => b?.type === "tool_result")
      ) {
        k++;
      }

      const seenIndex = new Map();
      const dedupedToolResults = [];
      const otherBlocks = [];
      let hadDuplicates = false;

      for (let mIdx = i + 1; mIdx < k; mIdx++) {
        for (const block of body.messages[mIdx].content) {
          if (block?.type === "tool_result") {
            const id = block.tool_use_id;
            if (id && seenIndex.has(id)) {
              hadDuplicates = true;
              const prevIdx = seenIndex.get(id);
              if (!isMeaningfulToolResult(dedupedToolResults[prevIdx]) && isMeaningfulToolResult(block)) {
                dedupedToolResults[prevIdx] = block;
              }
            } else {
              if (id) {
                seenIndex.set(id, dedupedToolResults.length);
                answeredIds.add(id);
              }
              dedupedToolResults.push(block);
            }
          } else {
            otherBlocks.push(block);
          }
        }
      }

      const missingIds = [];
      for (const id of toolCallIds) {
        if (!answeredIds.has(id)) {
          answeredIds.add(id);
          missingIds.push(id);
        }
      }

      const injectedBlocks = missingIds.map(id => ({
        type: "tool_result",
        tool_use_id: id,
        content: ""
      }));

      if (k > i + 1) {
        if (k - (i + 1) > 1 || missingIds.length > 0 || hadDuplicates) {
          newMessages.push({
            ...nextMsg,
            content: [...dedupedToolResults, ...injectedBlocks, ...otherBlocks]
          });
        } else {
          newMessages.push(nextMsg);
        }
        i = k - 1;
      } else if (missingIds.length > 0) {
        newMessages.push({
          role: "user",
          content: injectedBlocks
        });
      }
    } else {
      let k = i + 1;
      while (k < body.messages.length && body.messages[k]?.role === "tool") k++;

      const seenToolIdx = new Map();
      const dedupedToolMsgs = [];
      for (let mIdx = i + 1; mIdx < k; mIdx++) {
        const toolMsg = body.messages[mIdx];
        const id = toolMsg.tool_call_id;
        if (id) answeredIds.add(id);
        if (id && seenToolIdx.has(id)) {
          const prevIdx = seenToolIdx.get(id);
          const prev = dedupedToolMsgs[prevIdx];
          const prevHasContent = typeof prev.content === "string" ? prev.content.length > 0 : Boolean(prev.content);
          const currHasContent = typeof toolMsg.content === "string" ? toolMsg.content.length > 0 : Boolean(toolMsg.content);
          if (!prevHasContent && currHasContent) {
            dedupedToolMsgs[prevIdx] = toolMsg;
          }
        } else {
          if (id) seenToolIdx.set(id, dedupedToolMsgs.length);
          dedupedToolMsgs.push(toolMsg);
        }
      }
      newMessages.push(...dedupedToolMsgs);
      i = k - 1;

      for (const id of toolCallIds) {
        if (!answeredIds.has(id)) {
          answeredIds.add(id);
          newMessages.push({
            role: "tool",
            tool_call_id: id,
            content: ""
          });
        }
      }
    }
  }

  body.messages = newMessages;
  return body;
}

// Default `type: "custom"` on Claude-format tools that arrive without one.
// Anthropic's Claude tool schema requires `type` to be explicitly set; strict gateways
// (e.g., MiniMax Anthropic-compatible endpoint, error 2013) reject legacy payloads that
// omit it with HTTP 400. Tools that already carry a truthy `type` (e.g., `computer_use`,
// `bash`, `web_search_20250305`) are passed through untouched.
//
// Spread order matters: `{ ...tool, type: "custom" }` (spread first, override last)
// ensures that falsy `type` values (null, undefined, "") in the original tool don't
// overwrite the default. `{ type: "custom", ...tool }` would let `type: null` survive.
export function defaultClaudeToolType(tools) {
  if (!Array.isArray(tools)) return tools;
  return tools.map(tool => tool?.type ? tool : { ...tool, type: "custom" });
}

// Whether Claude-format tools need explicit `type` defaulting before dispatch.
// Only gateways that declare the `requireClaudeToolType` quirk (MiniMax) reject typeless
// tools. Applying the default globally breaks Claude-format endpoints that only accept the
// legacy typeless tool shape — DeepSeek's Anthropic-compatible endpoint answers HTTP 400
// "unknown variant `custom`" and every Claude Code request routed there fails (#3905).
export function shouldDefaultClaudeToolType(provider, finalFormat, tools, PROVIDERS) {
  return (
    finalFormat === FORMATS.CLAUDE
    && Array.isArray(tools)
    && PROVIDERS?.[provider]?.quirks?.requireClaudeToolType === true
  );
}

