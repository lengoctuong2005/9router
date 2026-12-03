import { redactSecretText } from "../utils/secretRedactor.js";

const FILE_READ_TOOLS = new Set([
  "read",
  "read_file",
  "view_file",
  "fs_read",
  "open_file",
  "cat",
  "head",
  "tail",
]);

const COMMAND_TOOLS = new Set([
  "bash",
  "exec",
  "run_command",
  "execute_command",
  "shell",
  "terminal",
  "run_in_terminal",
]);

const MAX_TOOL_COUNT_KEYS = 24;
const MAX_SCHEMA_ITEMS = 12;
const MAX_REPEATED_FILES = 8;

function estimateTokens(value) {
  if (value === null || value === undefined) return 0;
  try {
    const raw = typeof value === "string" ? value : JSON.stringify(value);
    return raw ? Math.ceil(Buffer.byteLength(raw, "utf8") / 4) : 0;
  } catch {
    return 0;
  }
}

function sanitizeToolName(raw) {
  if (typeof raw !== "string") return "";
  return redactSecretText(raw).trim().slice(0, 80);
}

function sanitizeFilePathLabel(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = redactSecretText(raw).replace(/\\/g, "/").trim();
  if (!cleaned) return "";
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length <= 3) return cleaned.slice(0, 140);
  return `.../${parts.slice(-3).join("/")}`.slice(0, 140);
}

function parseArgsObject(raw) {
  if (!raw) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractFilePathFromArgs(args) {
  if (!args || typeof args !== "object") return "";
  for (const key of ["file_path", "path", "target_file", "filename", "filePath"]) {
    if (typeof args[key] === "string" && args[key].trim()) {
      return sanitizeFilePathLabel(args[key]);
    }
  }
  return "";
}

function extractMcpServer(toolName) {
  const doubleMatch = toolName.match(/^mcp__([A-Za-z0-9._-]+)__/);
  if (doubleMatch) return doubleMatch[1];
  const singleMatch = toolName.match(/^mcp_([A-Za-z0-9._-]+)_/);
  if (singleMatch) return singleMatch[1];
  return null;
}

function normalizeMessagesList(body) {
  if (Array.isArray(body?.messages)) return body.messages;
  if (Array.isArray(body?.input)) return body.input;
  if (Array.isArray(body?.params?.messages)) return body.params.messages;
  if (Array.isArray(body?.request?.contents)) return body.request.contents;
  if (Array.isArray(body?.contents)) return body.contents;
  return [];
}

function extractToolsList(body) {
  const candidates = [
    body?.tools,
    body?.functions,
    body?.params?.tools,
    body?.request?.tools,
  ];
  for (const list of candidates) {
    if (Array.isArray(list) && list.length > 0) return list;
  }
  return [];
}

function getToolDefName(tool) {
  if (!tool || typeof tool !== "object") return "";
  if (typeof tool.name === "string") return sanitizeToolName(tool.name);
  if (typeof tool.function?.name === "string") return sanitizeToolName(tool.function.name);
  return "";
}

export function analyzeRequestTokenAutopsy(requestBody) {
  try {
    if (!requestBody || typeof requestBody !== "object") return null;

  let systemTokens = 0;
  for (const field of ["system", "instructions", "systemInstruction"]) {
    if (requestBody[field] !== undefined) {
      systemTokens += estimateTokens(requestBody[field]);
    }
  }

  const tools = extractToolsList(requestBody);
  let mcpSchemaTokens = 0;
  const schemaByTool = new Map();
  for (const tool of tools) {
    const tokens = estimateTokens(tool);
    mcpSchemaTokens += tokens;
    const name = getToolDefName(tool);
    if (name) {
      schemaByTool.set(name, (schemaByTool.get(name) || 0) + tokens);
    }
  }

  const messages = normalizeMessagesList(requestBody);
  const callById = new Map();
  const toolCallCounts = new Map();
  const fileReads = new Map();
  let fileReadTokens = 0;
  let repeatedReadTokens = 0;
  let commandOutputTokens = 0;
  let totalMessageTokens = 0;

  const recordToolUse = (id, rawName, rawInput) => {
    const name = sanitizeToolName(rawName);
    if (!name) return;
    toolCallCounts.set(name, (toolCallCounts.get(name) || 0) + 1);
    const lower = name.replace(/^mcp__(?:[A-Za-z0-9._-]+)__|^mcp_(?:[A-Za-z0-9._-]+)_/, "").toLowerCase();
    const args = parseArgsObject(rawInput);
    const pathLabel = FILE_READ_TOOLS.has(lower) ? extractFilePathFromArgs(args) : "";
    const kind = FILE_READ_TOOLS.has(lower)
      ? "file_read"
      : COMMAND_TOOLS.has(lower)
        ? "command"
        : "other";
    if (kind === "file_read" && pathLabel) {
      const existing = fileReads.get(pathLabel) || { path: pathLabel, count: 0, tokens: 0, wastedTokens: 0 };
      existing.count += 1;
      fileReads.set(pathLabel, existing);
    }
    if (id) {
      callById.set(String(id), { kind, pathLabel, isRepeat: kind === "file_read" && pathLabel ? (fileReads.get(pathLabel)?.count || 0) > 1 : false });
    }
  };

  const recordToolResult = (callId, payload) => {
    const tokens = estimateTokens(payload);
    const meta = callId ? callById.get(String(callId)) : null;
    if (!meta) return;
    if (meta.kind === "file_read") {
      fileReadTokens += tokens;
      if (meta.pathLabel && fileReads.has(meta.pathLabel)) {
        const entry = fileReads.get(meta.pathLabel);
        entry.tokens += tokens;
        if (meta.isRepeat) {
          entry.wastedTokens += tokens;
          repeatedReadTokens += tokens;
        }
      } else if (meta.isRepeat) {
        repeatedReadTokens += tokens;
      }
    } else if (meta.kind === "command") {
      commandOutputTokens += tokens;
    }
  };

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    totalMessageTokens += estimateTokens(msg);
    if (msg.role === "system" || msg.role === "developer") {
      systemTokens += estimateTokens(msg.content);
      continue;
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        recordToolUse(tc?.id, tc?.function?.name || tc?.name, tc?.function?.arguments || tc?.arguments);
      }
    }
    if (msg.role === "tool" && msg.tool_call_id) {
      recordToolResult(msg.tool_call_id, msg.content);
    }
    if (msg.type === "function_call") {
      recordToolUse(msg.call_id || msg.id, msg.name, msg.arguments);
    } else if (msg.type === "function_call_output") {
      recordToolResult(msg.call_id, msg.output);
    }
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "tool_use" || block.type === "tool_call") {
          recordToolUse(block.id, block.name, block.input);
        } else if (block.type === "tool_result") {
          recordToolResult(block.tool_use_id || block.tool_call_id, block.content);
        }
      }
    }
    if (Array.isArray(msg.parts)) {
      for (const part of msg.parts) {
        if (!part || typeof part !== "object") continue;
        if (part.functionCall) {
          recordToolUse(part.functionCall.id, part.functionCall.name, part.functionCall.args);
        } else if (part.functionResponse) {
          recordToolResult(part.functionResponse.id, part.functionResponse.response);
        }
      }
    }
  }

  const totalEstTokens = systemTokens + mcpSchemaTokens + totalMessageTokens;
  const accounted = systemTokens + mcpSchemaTokens + fileReadTokens + commandOutputTokens;
  const otherTokens = Math.max(0, totalEstTokens - accounted);

  const schemaBreakdown = [...schemaByTool.entries()]
    .map(([name, tokens]) => ({
      name,
      server: extractMcpServer(name) || "builtin",
      tokens,
      calls: toolCallCounts.get(name) || 0,
    }))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, MAX_SCHEMA_ITEMS);

  const repeatedFiles = [...fileReads.values()]
    .filter((item) => item.count >= 2)
    .sort((a, b) => b.wastedTokens - a.wastedTokens || b.count - a.count)
    .slice(0, MAX_REPEATED_FILES);

  const toolCallsObj = {};
  for (const [name, count] of [...toolCallCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_TOOL_COUNT_KEYS)) {
    toolCallsObj[name] = count;
  }

  const wasteFlags = [];
  if (repeatedFiles.some((f) => f.count > 2)) {
    wasteFlags.push("repeated_file_read");
  }
  const serverTotals = new Map();
  for (const [name, tokens] of schemaByTool.entries()) {
    const server = extractMcpServer(name);
    if (!server) continue;
    const prev = serverTotals.get(server) || { tokens: 0, calls: 0 };
    prev.tokens += tokens;
    prev.calls += toolCallCounts.get(name) || 0;
    serverTotals.set(server, prev);
  }
  for (const [, st] of serverTotals.entries()) {
    if (st.tokens >= 2000 && st.calls === 0) {
      wasteFlags.push("unused_mcp_schema");
      break;
    }
  }
  if (systemTokens >= 4000) {
    wasteFlags.push("heavy_system_rules");
  }

  return {
    totalEstTokens,
    systemTokens,
    mcpSchemaTokens,
    fileReadTokens,
    repeatedReadTokens,
    commandOutputTokens,
    otherTokens,
    toolCalls: toolCallsObj,
    schemas: schemaBreakdown,
    repeatedFiles,
    wasteFlags,
  };
  } catch {
    return null;
  }
}
