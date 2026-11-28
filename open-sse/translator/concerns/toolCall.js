// Tool call helper functions for translator

import { FORMATS } from "../formats.js";

// Anthropic tool_use.id must match: ^[a-zA-Z0-9_-]+$
const TOOL_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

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

// Ensure all tool_calls have valid id field and arguments is string (some providers require it)
export function ensureToolCallIds(body) {
  if (!body.messages || !Array.isArray(body.messages)) return body;

  for (let i = 0; i < body.messages.length; i++) {
    const msg = body.messages[i];
    if (msg.role === "assistant" && msg.tool_calls && Array.isArray(msg.tool_calls)) {
      for (let j = 0; j < msg.tool_calls.length; j++) {
        const tc = msg.tool_calls[j];
        // Validate or regenerate ID for Anthropic compatibility
        if (!tc.id || !TOOL_ID_PATTERN.test(tc.id)) {
          const sanitized = sanitizeToolId(tc.id);
          tc.id = sanitized || generateToolCallId(i, j, tc.function?.name);
        }
        if (!tc.type) {
          tc.type = "function";
        }
        // Ensure arguments is JSON string, not object
        if (tc.function?.arguments && typeof tc.function.arguments !== "string") {
          tc.function.arguments = JSON.stringify(tc.function.arguments);
        }
      }
    }

    // Validate tool_call_id in tool messages (role: "tool")
    if (msg.role === "tool" && msg.tool_call_id && !TOOL_ID_PATTERN.test(msg.tool_call_id)) {
      const sanitized = sanitizeToolId(msg.tool_call_id);
      msg.tool_call_id = sanitized || generateToolCallId(i, 0);
    }

    // Also validate tool_use blocks in content (Claude format)
    if (Array.isArray(msg.content)) {
      for (let k = 0; k < msg.content.length; k++) {
        const block = msg.content[k];
        if (block.type === "tool_use" && block.id && !TOOL_ID_PATTERN.test(block.id)) {
          const sanitized = sanitizeToolId(block.id);
          block.id = sanitized || generateToolCallId(i, k, block.name);
        }
        // Validate tool_use_id in tool_result blocks
        if (block.type === "tool_result" && block.tool_use_id && !TOOL_ID_PATTERN.test(block.tool_use_id)) {
          const sanitized = sanitizeToolId(block.tool_use_id);
          block.tool_use_id = sanitized || generateToolCallId(i, k);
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
      for (const block of first.content) {
        if (block?.type === "tool_result" && block.tool_use_id) {
          foundIds.add(block.tool_use_id);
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

    if (hasAdjacentClaudeToolResult) {
      for (const block of nextMsg.content) {
        if (block?.type === "tool_result" && block.tool_use_id) {
          answeredIds.add(block.tool_use_id);
        }
      }
    } else if (!isClaude) {
      let k = i + 1;
      while (k < body.messages.length && body.messages[k]?.role === "tool") {
        const toolMsg = body.messages[k];
        newMessages.push(toolMsg);
        if (toolMsg.tool_call_id) answeredIds.add(toolMsg.tool_call_id);
        k++;
      }
      i = k - 1;
    }

    const missingIds = [];
    for (const id of toolCallIds) {
      if (!answeredIds.has(id)) {
        answeredIds.add(id);
        missingIds.push(id);
      }
    }

    if (missingIds.length === 0) continue;

    if (isClaude) {
      const injectedBlocks = missingIds.map(id => ({
        type: "tool_result",
        tool_use_id: id,
        content: ""
      }));
      if (hasAdjacentClaudeToolResult) {
        let lastResultIdx = -1;
        for (let b = 0; b < nextMsg.content.length; b++) {
          if (nextMsg.content[b]?.type === "tool_result") lastResultIdx = b;
        }
        const clonedContent = [...nextMsg.content];
        clonedContent.splice(lastResultIdx + 1, 0, ...injectedBlocks);
        newMessages.push({ ...nextMsg, content: clonedContent });
        i++;
      } else {
        newMessages.push({
          role: "user",
          content: injectedBlocks
        });
      }
    } else {
      for (const id of missingIds) {
        newMessages.push({
          role: "tool",
          tool_call_id: id,
          content: ""
        });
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

