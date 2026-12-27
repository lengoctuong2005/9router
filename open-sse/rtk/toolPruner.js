const ERROR_LOG_MIN_BYTES = 4096;
const ERROR_LOG_MIN_LINES = 60;
const ERROR_LOG_MAX_OUT_LINES = 120;
const ERROR_LINE_RE = /(\berror\b|\bfail(?:ed|ure)?\b|\bexception\b|\btraceback\b|\bpanic\b|\bassert(?:ion)?\b|\berr!\b|exit code [1-9]|command failed|syntaxerror|typeerror|referenceerror|enoent|econnrefused|^\s*at\s+\S+:\d+|^\s*file\s+".+",\s*line\s+\d+)/i;

const ALWAYS_KEEP_TOOLS = new Set([
  "toolsearch",
  "tool_search",
  "mcp_tool_search",
  "skill",
  "agent",
]);

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "your", "into",
  "will", "what", "when", "where", "which", "about", "there", "their", "then",
  "than", "also", "just", "only", "more", "some", "been", "were", "they", "them",
]);

export function extractErrorLog(text) {
  if (typeof text !== "string" || text.length < ERROR_LOG_MIN_BYTES) return null;
  const lines = text.split("\n");
  if (lines.length < ERROR_LOG_MIN_LINES) return null;

  const keep = new Uint8Array(lines.length);
  let matched = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (ERROR_LINE_RE.test(lines[i])) {
      matched += 1;
      const start = Math.max(0, i - 2);
      const end = Math.min(lines.length - 1, i + 2);
      for (let j = start; j <= end; j += 1) keep[j] = 1;
    }
  }

  if (matched === 0) {
    if (lines.length < 120) return null;
    for (let i = 0; i < 15; i += 1) keep[i] = 1;
  }

  const tailStart = Math.max(0, lines.length - 12);
  for (let i = tailStart; i < lines.length; i += 1) keep[i] = 1;

  const out = [];
  let omitted = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (keep[i]) {
      if (omitted > 0) {
        out.push(`... [${omitted} lines omitted] ...`);
        omitted = 0;
      }
      out.push(lines[i]);
      if (out.length >= ERROR_LOG_MAX_OUT_LINES) {
        const rest = lines.length - i - 1;
        if (rest > 0) out.push(`... [${rest} trailing lines omitted] ...`);
        break;
      }
    } else {
      omitted += 1;
    }
  }

  const result = out.join("\n");
  if (!result || result.length >= text.length) return null;
  return result;
}

function tokenize(text) {
  if (typeof text !== "string" || !text) return [];
  const expanded = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  const raw = expanded.match(/[a-z0-9]{2,}/g) || [];
  const out = [];
  for (const w of raw) {
    if (!STOP_WORDS.has(w)) out.push(w);
  }
  return out;
}

function extractTextSnippet(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const p of content) {
    if (typeof p === "string") parts.push(p);
    else if (typeof p?.text === "string") parts.push(p.text);
  }
  return parts.join(" ");
}

function collectContextAndUsedTools(body) {
  const used = new Set();
  const recentTexts = [];

  const tc = body?.tool_choice;
  if (typeof tc === "object" && tc) {
    const forced = tc.function?.name || tc.name;
    if (typeof forced === "string" && forced) used.add(forced.toLowerCase());
  }
  const allowedFns =
    body?.toolConfig?.functionCallingConfig?.allowedFunctionNames ||
    body?.request?.toolConfig?.functionCallingConfig?.allowedFunctionNames;
  if (Array.isArray(allowedFns)) {
    for (const n of allowedFns) {
      if (typeof n === "string" && n) used.add(n.toLowerCase());
    }
  }

  const list = Array.isArray(body?.messages)
    ? body.messages
    : Array.isArray(body?.input)
      ? body.input
      : Array.isArray(body?.contents)
        ? body.contents
        : Array.isArray(body?.request?.contents)
          ? body.request.contents
          : [];

  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (!m || typeof m !== "object") continue;

    if (m.type === "function_call" && typeof m.name === "string") {
      used.add(m.name.toLowerCase());
    }
    if (Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls) {
        const name = call?.function?.name || call?.name;
        if (typeof name === "string" && name) used.add(name.toLowerCase());
      }
    }
    const blocks = Array.isArray(m.content) ? m.content : Array.isArray(m.parts) ? m.parts : null;
    if (blocks) {
      for (const b of blocks) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "tool_use" && typeof b.name === "string") used.add(b.name.toLowerCase());
        if (b.functionCall?.name) used.add(String(b.functionCall.name).toLowerCase());
      }
    }

    if (i >= list.length - 4 && (m.role === "user" || m.role === "assistant" || m.role === "model" || m.type === "message")) {
      const txt = extractTextSnippet(m.content ?? m.parts ?? m.text);
      if (txt) recentTexts.push(txt.slice(-1500));
    }
  }

  return { used, queryTokens: new Set(tokenize(recentTexts.join(" "))) };
}

function getToolMeta(tool, isGeminiDecl) {
  if (isGeminiDecl) {
    return {
      name: String(tool?.name || ""),
      desc: String(tool?.description || ""),
      isBuiltin: false,
    };
  }
  const type = tool?.type;
  if (type && type !== "function" && type !== "custom") {
    return { name: String(tool?.name || type), desc: "", isBuiltin: true };
  }
  const fn = tool?.function || tool;
  return {
    name: String(fn?.name || tool?.name || ""),
    desc: String(fn?.description || tool?.description || ""),
    isBuiltin: false,
  };
}

function selectToolsArray(tools, maxTools, used, queryTokens, isGeminiDecl) {
  if (!Array.isArray(tools) || tools.length <= maxTools) return null;

  const pinnedIdx = new Set();
  const candidates = [];

  for (let i = 0; i < tools.length; i += 1) {
    const meta = getToolMeta(tools[i], isGeminiDecl);
    const lowerName = meta.name.toLowerCase();
    if (meta.isBuiltin || ALWAYS_KEEP_TOOLS.has(lowerName) || used.has(lowerName)) {
      pinnedIdx.add(i);
      continue;
    }
    let score = 0;
    if (queryTokens.size > 0) {
      for (const tok of tokenize(meta.name)) {
        if (queryTokens.has(tok)) score += 3;
      }
      for (const tok of tokenize(meta.desc)) {
        if (queryTokens.has(tok)) score += 1;
      }
    }
    candidates.push({ idx: i, score });
  }

  const remainingSlots = Math.max(0, maxTools - pinnedIdx.size);
  candidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx));
  for (let i = 0; i < Math.min(remainingSlots, candidates.length); i += 1) {
    pinnedIdx.add(candidates[i].idx);
  }

  if (pinnedIdx.size >= tools.length) return null;
  const kept = tools.filter((_, idx) => pinnedIdx.has(idx));
  return kept;
}

export function pruneToolsForTurn(body, { enabled = false, maxTools = 12 } = {}) {
  if (!enabled || !body || typeof body !== "object") return null;
  const limit = Math.max(4, Math.min(64, Number(maxTools) || 12));

  try {
    const target = Array.isArray(body.tools)
      ? body
      : Array.isArray(body.request?.tools)
        ? body.request
        : null;
    if (!target || !Array.isArray(target.tools) || target.tools.length === 0) return null;

    const { used, queryTokens } = collectContextAndUsedTools(body);

    const hasGeminiDecls = target.tools.some((t) => Array.isArray(t?.functionDeclarations));
    if (hasGeminiDecls) {
      let before = 0;
      let after = 0;
      let bytesBefore = 0;
      let bytesAfter = 0;
      let changed = false;
      const nextTools = target.tools.map((group) => {
        if (!Array.isArray(group?.functionDeclarations)) return group;
        before += group.functionDeclarations.length;
        const kept = selectToolsArray(group.functionDeclarations, limit, used, queryTokens, true);
        if (!kept) {
          after += group.functionDeclarations.length;
          return group;
        }
        changed = true;
        bytesBefore += JSON.stringify(group.functionDeclarations).length;
        bytesAfter += JSON.stringify(kept).length;
        after += kept.length;
        return { ...group, functionDeclarations: kept };
      });
      if (!changed) return null;
      target.tools = nextTools;
      return { before, after, pruned: before - after, bytesSaved: Math.max(0, bytesBefore - bytesAfter) };
    }

    const before = target.tools.length;
    const kept = selectToolsArray(target.tools, limit, used, queryTokens, false);
    if (!kept) return null;
    const bytesBefore = JSON.stringify(target.tools).length;
    const bytesAfter = JSON.stringify(kept).length;
    target.tools = kept;
    return {
      before,
      after: kept.length,
      pruned: before - kept.length,
      bytesSaved: Math.max(0, bytesBefore - bytesAfter),
    };
  } catch {
    return null;
  }
}
