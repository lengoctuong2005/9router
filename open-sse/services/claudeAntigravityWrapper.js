const COMPACT_PAYLOAD_THRESHOLD_BYTES = 780000;
const MAX_DEFERRED_TOOL_UNPRUNED_COUNT = 36;
const MIDDLE_RESULT_CHAR_LIMIT = 12000;
const MIDDLE_RESULT_HEAD_CHARS = 8000;
const MIDDLE_RESULT_TAIL_CHARS = 2000;

function isClaudeMessagesPayload(body, headers = {}) {
  if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return false;
  if (body.anthropic_version || body.output_config || body.thinking || Array.isArray(body.system)) return true;
  const lowerHeaders = Object.keys(headers || {}).reduce((acc, k) => {
    acc[k.toLowerCase()] = headers[k];
    return acc;
  }, {});
  if (lowerHeaders["anthropic-version"] || lowerHeaders["anthropic-beta"]) return true;
  if (Array.isArray(body.tools) && body.tools.some((t) => t && ("input_schema" in t || "defer_loading" in t))) {
    return true;
  }
  return false;
}

export function collectReferencedToolNames(body) {
  const referenced = new Set(["ToolSearch", "tool_search", "mcp_tool_search"]);
  if (body?.tool_choice?.name) {
    referenced.add(body.tool_choice.name);
  }
  for (const msg of body?.messages || []) {
    if (!Array.isArray(msg?.content)) continue;
    for (const block of msg.content) {
      if (!block || typeof block !== "object") continue;
      if ((block.type === "tool_use" || block.type === "server_tool_use") && block.name) {
        referenced.add(block.name);
      } else if (block.type === "tool_reference" && (block.tool_name || block.name)) {
        referenced.add(block.tool_name || block.name);
      } else if (block.type === "tool_result" && Array.isArray(block.content)) {
        for (const sub of block.content) {
          if (sub?.type === "tool_reference" && (sub.tool_name || sub.name)) {
            referenced.add(sub.tool_name || sub.name);
          }
        }
      }
    }
  }
  return referenced;
}

function normalizeClaudeTools(tools, referencedTools) {
  if (!Array.isArray(tools) || tools.length === 0) return tools;
  const clientTools = tools.filter((tool) => {
    if (!tool || typeof tool !== "object") return false;
    if (!tool.name || typeof tool.name !== "string") return false;
    if (tool.type && tool.type !== "custom" && tool.type !== "function" && !tool.input_schema) {
      return false;
    }
    return true;
  });
  const hasDeferred = clientTools.some((t) => t.defer_loading === true);
  const filtered = hasDeferred && clientTools.length > MAX_DEFERRED_TOOL_UNPRUNED_COUNT
    ? clientTools.filter((t) => t.defer_loading !== true || referencedTools.has(t.name))
    : clientTools;

  return filtered.map((tool) => {
    const cleaned = {
      name: tool.name,
      description: typeof tool.description === "string" ? tool.description : "",
      input_schema: tool.input_schema && typeof tool.input_schema === "object"
        ? tool.input_schema
        : { type: "object", properties: {} },
    };
    if (tool.cache_control) cleaned.cache_control = tool.cache_control;
    return cleaned;
  });
}

function truncateLongToolText(text) {
  if (typeof text !== "string" || text.length <= MIDDLE_RESULT_CHAR_LIMIT) return text;
  const omitted = text.length - MIDDLE_RESULT_HEAD_CHARS - MIDDLE_RESULT_TAIL_CHARS;
  return `${text.slice(0, MIDDLE_RESULT_HEAD_CHARS)}\n...[truncated ${omitted} chars from historical tool output]...\n${text.slice(-MIDDLE_RESULT_TAIL_CHARS)}`;
}

function compactHistoricalToolResults(messages) {
  if (!Array.isArray(messages) || messages.length <= 6) return messages;
  const cutoff = messages.length - 6;
  return messages.map((msg, idx) => {
    if (idx === 0 || idx >= cutoff || !Array.isArray(msg?.content)) return msg;
    let mutated = false;
    const nextContent = msg.content.map((block) => {
      if (!block || block.type !== "tool_result") return block;
      if (typeof block.content === "string" && block.content.length > MIDDLE_RESULT_CHAR_LIMIT) {
        mutated = true;
        return { ...block, content: truncateLongToolText(block.content) };
      }
      if (Array.isArray(block.content)) {
        let innerMutated = false;
        const inner = block.content.map((sub) => {
          if (sub?.type === "text" && typeof sub.text === "string" && sub.text.length > MIDDLE_RESULT_CHAR_LIMIT) {
            innerMutated = true;
            return { ...sub, text: truncateLongToolText(sub.text) };
          }
          return sub;
        });
        if (innerMutated) {
          mutated = true;
          return { ...block, content: inner };
        }
      }
      return block;
    });
    return mutated ? { ...msg, content: nextContent } : msg;
  });
}

export function normalizeClaudeCodePayload(body, headers = {}) {
  if (!isClaudeMessagesPayload(body, headers)) return body;
  const referencedTools = collectReferencedToolNames(body);
  if (Array.isArray(body.tools)) {
    body.tools = normalizeClaudeTools(body.tools, referencedTools);
  }
  try {
    const byteLen = Buffer.byteLength(JSON.stringify(body));
    if (byteLen > COMPACT_PAYLOAD_THRESHOLD_BYTES) {
      body.messages = compactHistoricalToolResults(body.messages);
    }
  } catch {
    return body;
  }
  return body;
}

export default normalizeClaudeCodePayload;
