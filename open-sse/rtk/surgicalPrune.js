import path from "node:path";

const DEFAULT_MIN_CHARS = 180;
const SUPERSEDED_PREFIX = "[superseded at turn ";

const READ_TOOL_NAMES = new Set([
  "read",
  "read_file",
  "view_file",
  "view_file_outline",
  "file_read",
]);

const WRITE_TOOL_NAMES = new Set([
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "file_write",
  "file_patch",
  "file_insert",
]);

function normalizeToolName(name) {
  if (typeof name !== "string") return "";
  const trimmed = name.trim();
  const base = trimmed.startsWith("mcp__")
    ? (trimmed.split("__").pop() || trimmed)
    : trimmed;
  return base.toLowerCase();
}

function parseJsonArgs(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function normalizeRepoPath(rawPath, cwd) {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return "";
  const base = cwd && typeof cwd === "string" && cwd.trim() ? cwd.trim() : "";
  const joined = base && !path.posix.isAbsolute(trimmed)
    ? path.posix.join(base.replace(/\\/g, "/"), trimmed.replace(/\\/g, "/"))
    : trimmed.replace(/\\/g, "/");
  return path.posix.normalize(joined);
}

function extractFirstPath(obj) {
  if (!obj || typeof obj !== "object") return "";
  for (const key of ["file_path", "path", "TargetFile", "AbsolutePath", "notebook_path", "Path"]) {
    if (typeof obj[key] === "string" && obj[key].trim()) {
      return obj[key].trim();
    }
  }
  return "";
}

function extractSimpleShellReadPath(cmd) {
  if (typeof cmd !== "string") return "";
  const trimmed = cmd.trim();
  if (!trimmed || /[|><;&`\n]/.test(trimmed)) return "";
  const parts = trimmed.split(/\s+/);
  const bin = path.posix.basename(parts[0] || "").toLowerCase();
  if (!["cat", "head", "tail", "nl"].includes(bin)) return "";
  const fileArgs = [];
  for (let i = 1; i < parts.length; i++) {
    const tok = parts[i];
    if (!tok || tok.startsWith("-")) continue;
    if (/^\d+$/.test(tok) && i >= 2 && ["-n", "-c"].includes(parts[i - 1])) continue;
    fileArgs.push(tok);
  }
  return fileArgs.length === 1 ? fileArgs[0] : "";
}

function classifyToolCall(name, rawInput) {
  const norm = normalizeToolName(name);
  const args = parseJsonArgs(rawInput) || {};
  const cwd = typeof args.cwd === "string" ? args.cwd : "";

  if (READ_TOOL_NAMES.has(norm)) {
    const rawPath = extractFirstPath(args);
    const normPath = normalizeRepoPath(rawPath, cwd);
    return normPath ? { kind: "read", paths: [normPath], displayPath: rawPath, toolName: name } : null;
  }

  if (["bash", "run_command", "run_shell_command", "cmd_run"].includes(norm)) {
    const cmd = args.command || args.CommandLine || args.cmd || "";
    const shellPath = extractSimpleShellReadPath(cmd);
    const normPath = normalizeRepoPath(shellPath, cwd);
    return normPath ? { kind: "read", paths: [normPath], displayPath: shellPath, toolName: name } : null;
  }

  if (norm === "file_batch" && Array.isArray(args.operations)) {
    const paths = [];
    for (const op of args.operations) {
      const rp = extractFirstPath(op);
      const np = normalizeRepoPath(rp, cwd);
      if (np && !paths.includes(np)) paths.push(np);
    }
    return paths.length > 0 ? { kind: "write", paths, displayPath: paths[0], toolName: name } : null;
  }

  if (WRITE_TOOL_NAMES.has(norm)) {
    const rawPath = extractFirstPath(args);
    const normPath = normalizeRepoPath(rawPath, cwd);
    return normPath ? { kind: "write", paths: [normPath], displayPath: rawPath, toolName: name } : null;
  }

  return null;
}

function isErrorResultText(text) {
  if (typeof text !== "string") return false;
  const head = text.slice(0, 240);
  return /^\[?(?:error|guard block|blocked|failed)\b/i.test(head.trim());
}

function getTextLengthAndContent(content) {
  if (typeof content === "string") return { length: content.length, text: content };
  if (Array.isArray(content)) {
    let total = 0;
    const chunks = [];
    for (const part of content) {
      if (part && typeof part.text === "string") {
        total += part.text.length;
        chunks.push(part.text);
      }
    }
    return { length: total, text: chunks.join("\n") };
  }
  return { length: 0, text: "" };
}

function replaceTextInContent(content, marker) {
  if (typeof content === "string") return marker;
  if (Array.isArray(content)) {
    const nonText = content.filter((part) => !(part && (part.type === "text" || typeof part.text === "string")));
    return [{ type: "text", text: marker }, ...nonText];
  }
  return content;
}

function collectEventsAndPruneStandard(items, minChars, stats) {
  const callsById = new Map();
  const reads = [];
  const lastWriteByPath = new Map();

  for (let turnIdx = 0; turnIdx < items.length; turnIdx++) {
    const item = items[turnIdx];
    if (!item || typeof item !== "object") continue;

    if (item.type === "function_call") {
      const info = classifyToolCall(item.name, item.arguments);
      if (info && item.call_id) callsById.set(item.call_id, { ...info, turn: turnIdx + 1 });
      continue;
    }

    if (item.type === "function_call_output") {
      const call = item.call_id ? callsById.get(item.call_id) : null;
      if (!call) continue;
      const isErr = item.status === "error" || item.is_error === true;
      const { text: outputText } = getTextLengthAndContent(item.output);
      if (call.kind === "write") {
        if (!isErr && !isErrorResultText(outputText)) {
          for (const p of call.paths) {
            lastWriteByPath.set(p, { turn: turnIdx + 1, toolName: call.toolName });
          }
        }
      } else if (call.kind === "read" && !isErr) {
        if (!isErrorResultText(outputText) && !outputText.startsWith(SUPERSEDED_PREFIX)) {
          reads.push({
            turn: turnIdx + 1,
            path: call.paths[0],
            displayPath: call.displayPath,
            apply: (marker) => {
              if (typeof item.output === "string") {
                const before = item.output.length;
                if (before < minChars || marker.length >= before) return 0;
                item.output = marker;
                return before - marker.length;
              }
              if (Array.isArray(item.output)) {
                const { length: before } = getTextLengthAndContent(item.output);
                if (before < minChars || marker.length >= before) return 0;
                const nonText = item.output.filter(
                  (p) => !(p && (p.type === "input_text" || p.type === "text" || p.type === "output_text" || typeof p.text === "string"))
                );
                item.output = [{ type: "input_text", text: marker }, ...nonText];
                return before - marker.length;
              }
              return 0;
            },
          });
        }
      }
      continue;
    }

    if (Array.isArray(item.tool_calls)) {
      for (const tc of item.tool_calls) {
        const fn = tc?.function;
        const info = classifyToolCall(fn?.name || tc?.name, fn?.arguments ?? tc?.arguments);
        if (info && tc?.id) callsById.set(tc.id, { ...info, turn: turnIdx + 1 });
      }
    }

    if (item.role === "tool" && item.tool_call_id) {
      const call = callsById.get(item.tool_call_id);
      if (!call) continue;
      const { text } = getTextLengthAndContent(item.content);
      const isErr = item.is_error === true || item.status === "error" || isErrorResultText(text);
      if (call.kind === "write") {
        if (!isErr) {
          for (const p of call.paths) {
            lastWriteByPath.set(p, { turn: turnIdx + 1, toolName: call.toolName });
          }
        }
      } else if (call.kind === "read" && !isErr && !text.startsWith(SUPERSEDED_PREFIX)) {
        reads.push({
          turn: turnIdx + 1,
          path: call.paths[0],
          displayPath: call.displayPath,
          apply: (marker) => {
            const { length: before } = getTextLengthAndContent(item.content);
            if (before < minChars || marker.length >= before) return 0;
            item.content = replaceTextInContent(item.content, marker);
            return before - marker.length;
          },
        });
      }
      continue;
    }

    if (!Array.isArray(item.content)) continue;

    for (const block of item.content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool_use" && block.id) {
        const info = classifyToolCall(block.name, block.input);
        if (info) callsById.set(block.id, { ...info, turn: turnIdx + 1 });
      } else if (block.type === "tool_result" && block.tool_use_id) {
        const call = callsById.get(block.tool_use_id);
        if (!call) continue;
        const { text } = getTextLengthAndContent(block.content);
        const isErr = block.is_error === true || block.status === "error" || isErrorResultText(text);
        if (call.kind === "write") {
          if (!isErr) {
            for (const p of call.paths) {
              lastWriteByPath.set(p, { turn: turnIdx + 1, toolName: call.toolName });
            }
          }
        } else if (call.kind === "read" && !isErr && !text.startsWith(SUPERSEDED_PREFIX)) {
          reads.push({
            turn: turnIdx + 1,
            path: call.paths[0],
            displayPath: call.displayPath,
            apply: (marker) => {
              const { length: before } = getTextLengthAndContent(block.content);
              if (before < minChars || marker.length >= before) return 0;
              block.content = replaceTextInContent(block.content, marker);
              return before - marker.length;
            },
          });
        }
      }
    }
  }

  for (const r of reads) {
    const lastWrite = lastWriteByPath.get(r.path);
    if (!lastWrite || lastWrite.turn <= r.turn) continue;
    const marker = `${SUPERSEDED_PREFIX}${lastWrite.turn}: ${r.displayPath} modified by ${lastWrite.toolName}]`;
    const saved = r.apply(marker);
    if (saved > 0) {
      stats.prunedCount += 1;
      stats.bytesSaved += saved;
      stats.entries.push({
        path: r.path,
        readTurn: r.turn,
        writeTurn: lastWrite.turn,
        bytesSaved: saved,
      });
    }
  }
}

function collectEventsAndPruneKiro(state, minChars, stats) {
  const allMessages = [...(Array.isArray(state?.history) ? state.history : [])];
  if (state?.currentMessage) allMessages.push(state.currentMessage);
  const callsById = new Map();
  const reads = [];
  const lastWriteByPath = new Map();

  for (let turnIdx = 0; turnIdx < allMessages.length; turnIdx++) {
    const msg = allMessages[turnIdx];
    const toolUses = msg?.assistantResponseMessage?.toolUses;
    if (Array.isArray(toolUses)) {
      for (const tu of toolUses) {
        const info = classifyToolCall(tu?.name, tu?.input);
        if (info && tu?.toolUseId) callsById.set(tu.toolUseId, { ...info, turn: turnIdx + 1 });
      }
    }
    const toolResults = msg?.userInputMessage?.userInputMessageContext?.toolResults;
    if (Array.isArray(toolResults)) {
      for (const tr of toolResults) {
        const call = tr?.toolUseId ? callsById.get(tr.toolUseId) : null;
        if (!call) continue;
        const isErr = tr.status === "error";
        const { text } = getTextLengthAndContent(tr.content);
        if (call.kind === "write") {
          if (!isErr && !isErrorResultText(text)) {
            for (const p of call.paths) {
              lastWriteByPath.set(p, { turn: turnIdx + 1, toolName: call.toolName });
            }
          }
        } else if (call.kind === "read" && !isErr && !isErrorResultText(text) && !text.startsWith(SUPERSEDED_PREFIX)) {
          reads.push({
            turn: turnIdx + 1,
            path: call.paths[0],
            displayPath: call.displayPath,
            apply: (marker) => {
              if (!Array.isArray(tr.content)) return 0;
              const { length: before } = getTextLengthAndContent(tr.content);
              if (before < minChars || marker.length >= before) return 0;
              const nonText = tr.content.filter((p) => !(p && typeof p.text === "string"));
              tr.content = [{ text: marker }, ...nonText];
              return before - marker.length;
            },
          });
        }
      }
    }
  }

  for (const r of reads) {
    const lastWrite = lastWriteByPath.get(r.path);
    if (!lastWrite || lastWrite.turn <= r.turn) continue;
    const marker = `${SUPERSEDED_PREFIX}${lastWrite.turn}: ${r.displayPath} modified by ${lastWrite.toolName}]`;
    const saved = r.apply(marker);
    if (saved > 0) {
      stats.prunedCount += 1;
      stats.bytesSaved += saved;
      stats.entries.push({
        path: r.path,
        readTurn: r.turn,
        writeTurn: lastWrite.turn,
        bytesSaved: saved,
      });
    }
  }
}

export function pruneSupersededFileReads(body, opts = {}) {
  const stats = { prunedCount: 0, bytesSaved: 0, entries: [] };
  if (opts?.enabled !== true || !body || typeof body !== "object") {
    return stats;
  }
  const minChars = Number.isFinite(Number(opts.minChars)) && Number(opts.minChars) >= 0
    ? Number(opts.minChars)
    : DEFAULT_MIN_CHARS;
  try {
    if (body.conversationState) {
      collectEventsAndPruneKiro(body.conversationState, minChars, stats);
      return stats;
    }
    const items = Array.isArray(body.messages)
      ? body.messages
      : (Array.isArray(body.input) ? body.input : null);
    if (!items) return stats;
    collectEventsAndPruneStandard(items, minChars, stats);
    return stats;
  } catch {
    return { prunedCount: 0, bytesSaved: 0, entries: [] };
  }
}
