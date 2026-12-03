const HINT_MARKER = "[Known Fix Hint]";
const NON_ZERO_EXIT_RE = /\b(?:exit[_\s]?code|exited with code|return code)\s*[:=]?\s*[1-9]\d*\b/i;
const MAX_REGEX_PATTERN_LENGTH = 256;
const MAX_SCANNED_ERROR_CHARS = 8192;
const UNSAFE_NESTED_QUANTIFIER_RE = /(\+|\*|\{[0-9,]+\})\s*\)[+*?{]/;

const BUILTIN_HINTS = [
  {
    id: "builtin-econnrefused",
    pattern: "ECONNREFUSED",
    cause: "Target service or port is not listening",
    fix: "Verify the daemon is running and check host/port configuration",
  },
  {
    id: "builtin-enoent",
    pattern: "ENOENT",
    cause: "Referenced file or directory does not exist",
    fix: "Verify the absolute path exists before reading or executing",
  },
  {
    id: "builtin-eacces",
    pattern: /EACCES|EPERM/,
    cause: "Insufficient filesystem or port permissions",
    fix: "Check file ownership, mode bits, or non-privileged port binding",
  },
  {
    id: "builtin-module-not-found",
    pattern: /ERR_MODULE_NOT_FOUND|Cannot find module/i,
    cause: "Missing dependency or unresolvable ESM import path",
    fix: "Check relative extension (.js) and run npm install in the package root",
  },
  {
    id: "builtin-sqlite-busy",
    pattern: /SQLITE_BUSY|database is locked/i,
    cause: "Concurrent SQLite write contention exceeded lock timeout",
    fix: "Enable WAL mode and set PRAGMA busy_timeout = 5000",
  },
  {
    id: "builtin-oom",
    pattern: /JavaScript heap out of memory|ENOMEM/i,
    cause: "Process exceeded available heap or system memory",
    fix: "Stream large payloads or raise NODE_OPTIONS=--max-old-space-size",
  },
  {
    id: "builtin-rate-limit",
    pattern: /429 Too Many Requests|rate limit exceeded/i,
    cause: "Upstream API rate limit reached",
    fix: "Apply exponential backoff or rotate to a fallback account/provider",
  },
  {
    id: "builtin-etimedout",
    pattern: /ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/,
    cause: "Network connection or upstream response timed out",
    fix: "Check network reachability, proxy settings, and upstream health",
  },
];

const registeredByHash = new Map();
const registeredList = [];

export function computeErrorSignatureHash(text) {
  if (typeof text !== "string" || !text) return "";
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/\b\d+\b/g, "#")
    .replace(/\s+/g, " ")
    .slice(0, 512);
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function isSafeRegexPattern(pattern) {
  return (
    typeof pattern === "string" &&
    pattern.length <= MAX_REGEX_PATTERN_LENGTH &&
    !UNSAFE_NESTED_QUANTIFIER_RE.test(pattern)
  );
}

function compileHintEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const cause = typeof entry.cause === "string" ? entry.cause.trim() : "";
  const fix = typeof entry.fix === "string" ? entry.fix.trim() : "";
  if (!cause || !fix) return null;

  let matcher = null;
  let patternStr = "";
  if (entry.pattern instanceof RegExp) {
    patternStr = entry.pattern.source;
    matcher = isSafeRegexPattern(patternStr) ? entry.pattern : patternStr.toLowerCase();
  } else if (typeof entry.pattern === "string" && entry.pattern.trim()) {
    patternStr = entry.pattern.trim();
    if (patternStr.startsWith("/") && patternStr.lastIndexOf("/") > 0) {
      const lastSlash = patternStr.lastIndexOf("/");
      const body = patternStr.slice(1, lastSlash);
      const flags = patternStr.slice(lastSlash + 1);
      if (isSafeRegexPattern(body)) {
        try {
          matcher = new RegExp(body, flags);
        } catch {
          matcher = patternStr.toLowerCase();
        }
      } else {
        matcher = patternStr.toLowerCase();
      }
    } else {
      matcher = patternStr.toLowerCase();
    }
  }

  const signatureHash =
    typeof entry.signatureHash === "string" && entry.signatureHash.trim()
      ? entry.signatureHash.trim().toLowerCase()
      : typeof entry.signature_hash === "string" && entry.signature_hash.trim()
        ? entry.signature_hash.trim().toLowerCase()
        : computeErrorSignatureHash(patternStr || `${cause} ${fix}`);

  if (!matcher && !signatureHash) return null;

  return {
    id: typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `hint-${signatureHash}`,
    signatureHash,
    pattern: patternStr,
    matcher,
    cause,
    fix,
    formatted: `${HINT_MARKER} ${cause} -> ${fix}`,
  };
}

function matchesCompiledHint(compiled, errorText, lowerText, textHash) {
  if (compiled.signatureHash && textHash && compiled.signatureHash === textHash) {
    return true;
  }
  if (!compiled.matcher) return false;
  if (compiled.matcher instanceof RegExp) {
    compiled.matcher.lastIndex = 0;
    return compiled.matcher.test(errorText);
  }
  return lowerText.includes(compiled.matcher);
}

export function registerDejaVuHints(entries, options = {}) {
  if (options?.replace === true) {
    registeredList.length = 0;
    registeredByHash.clear();
  }
  if (!Array.isArray(entries)) return 0;
  let count = 0;
  for (const raw of entries) {
    const compiled = compileHintEntry(raw);
    if (!compiled) continue;
    const existingIdx = registeredList.findIndex((item) => item.signatureHash === compiled.signatureHash);
    if (existingIdx >= 0) {
      registeredList[existingIdx] = compiled;
    } else {
      registeredList.push(compiled);
    }
    registeredByHash.set(compiled.signatureHash, compiled);
    count += 1;
  }
  return count;
}

export function replaceDejaVuHints(entries) {
  return registerDejaVuHints(entries, { replace: true });
}

const compiledBuiltins = BUILTIN_HINTS.map(compileHintEntry).filter(Boolean);

export function matchDejaVuHint(errorText, customHints) {
  if (typeof errorText !== "string" || errorText.length === 0) return null;
  const scannedText = errorText.length > MAX_SCANNED_ERROR_CHARS ? errorText.slice(0, MAX_SCANNED_ERROR_CHARS) : errorText;
  const textHash = computeErrorSignatureHash(scannedText);
  const lowerText = scannedText.toLowerCase();

  if (Array.isArray(customHints) && customHints.length > 0) {
    for (const raw of customHints) {
      const compiled = compileHintEntry(raw);
      if (compiled && matchesCompiledHint(compiled, scannedText, lowerText, textHash)) {
        return {
          id: compiled.id,
          signatureHash: compiled.signatureHash,
          pattern: compiled.pattern,
          cause: compiled.cause,
          fix: compiled.fix,
          formatted: compiled.formatted,
        };
      }
    }
  }

  const hashHit = registeredByHash.get(textHash);
  if (hashHit) {
    return {
      id: hashHit.id,
      signatureHash: hashHit.signatureHash,
      pattern: hashHit.pattern,
      cause: hashHit.cause,
      fix: hashHit.fix,
      formatted: hashHit.formatted,
    };
  }

  for (const compiled of registeredList) {
    if (matchesCompiledHint(compiled, scannedText, lowerText, textHash)) {
      return {
        id: compiled.id,
        signatureHash: compiled.signatureHash,
        pattern: compiled.pattern,
        cause: compiled.cause,
        fix: compiled.fix,
        formatted: compiled.formatted,
      };
    }
  }

  for (const compiled of compiledBuiltins) {
    if (matchesCompiledHint(compiled, scannedText, lowerText, textHash)) {
      return {
        id: compiled.id,
        signatureHash: compiled.signatureHash,
        pattern: compiled.pattern,
        cause: compiled.cause,
        fix: compiled.fix,
        formatted: compiled.formatted,
      };
    }
  }

  return null;
}

function appendHintToText(text, customHints, stats, shape) {
  if (typeof text !== "string" || text.length === 0) return text;
  if (text.includes(HINT_MARKER)) return text;
  const hit = matchDejaVuHint(text, customHints);
  if (!hit) return text;
  stats.injectedCount += 1;
  stats.hits.push({ shape, id: hit.id, signatureHash: hit.signatureHash });
  return `${text}\n${hit.formatted}`;
}

function hasErrorSignal(text) {
  return typeof text === "string" && NON_ZERO_EXIT_RE.test(text);
}

function injectKiroHints(body, customHints, stats) {
  const currentMessage = body.conversationState?.currentMessage;
  const toolResults = currentMessage?.userInputMessage?.userInputMessageContext?.toolResults;
  if (!Array.isArray(toolResults)) return stats;

  for (const tr of toolResults) {
    if (!tr || !Array.isArray(tr.content)) continue;
    const isError = tr.status === "error";
    for (const part of tr.content) {
      if (!part || typeof part.text !== "string") continue;
      if (isError || hasErrorSignal(part.text)) {
        part.text = appendHintToText(part.text, customHints, stats, "kiro-tool-result");
      }
    }
  }
  return stats;
}

export function injectDejaVuHints(body, customHints) {
  if (!body || typeof body !== "object") return null;
  const stats = { injectedCount: 0, hits: [] };

  try {
    if (body.conversationState) {
      return injectKiroHints(body, customHints, stats);
    }

    const items = Array.isArray(body.messages)
      ? body.messages
      : Array.isArray(body.input)
        ? body.input
        : null;
    if (!items) return null;

    for (let i = items.length - 1; i >= 0; i--) {
      const msg = items[i];
      if (!msg || typeof msg !== "object") break;

      if (msg.type === "function_call_output") {
        const explicitError = msg.status === "error" || msg.is_error === true;
        if (typeof msg.output === "string") {
          if (explicitError || hasErrorSignal(msg.output)) {
            msg.output = appendHintToText(msg.output, customHints, stats, "openai-responses-string");
          }
        } else if (Array.isArray(msg.output)) {
          const hasErr = explicitError || msg.output.some((p) => p && p.type === "input_text" && typeof p.text === "string" && hasErrorSignal(p.text));
          if (hasErr) {
            for (let k = 0; k < msg.output.length; k++) {
              const part = msg.output[k];
              if (part && part.type === "input_text" && typeof part.text === "string") {
                part.text = appendHintToText(part.text, customHints, stats, "openai-responses-array");
              }
            }
          }
        }
        continue;
      }

      if (msg.role === "tool") {
        const explicitError = msg.is_error === true || msg.status === "error";
        if (typeof msg.content === "string") {
          if (explicitError || hasErrorSignal(msg.content)) {
            msg.content = appendHintToText(msg.content, customHints, stats, "openai-tool");
          }
        } else if (Array.isArray(msg.content)) {
          const hasErr = explicitError || msg.content.some((p) => p && p.type === "text" && typeof p.text === "string" && hasErrorSignal(p.text));
          if (hasErr) {
            for (let k = 0; k < msg.content.length; k++) {
              const part = msg.content[k];
              if (part && part.type === "text" && typeof part.text === "string") {
                part.text = appendHintToText(part.text, customHints, stats, "openai-tool-array");
              }
            }
          }
        }
        continue;
      }

      if (msg.role === "user" && Array.isArray(msg.content) && msg.content.some((b) => b && b.type === "tool_result")) {
        for (let j = 0; j < msg.content.length; j++) {
          const block = msg.content[j];
          if (!block || block.type !== "tool_result") continue;
          const explicitError = block.is_error === true;

          if (typeof block.content === "string") {
            if (explicitError || hasErrorSignal(block.content)) {
              block.content = appendHintToText(block.content, customHints, stats, "claude-string");
            }
          } else if (Array.isArray(block.content)) {
            const blockHasExitError = explicitError || block.content.some((p) => p && typeof p.text === "string" && hasErrorSignal(p.text));
            if (!blockHasExitError) continue;
            for (let k = 0; k < block.content.length; k++) {
              const part = block.content[k];
              if (part && part.type === "text" && typeof part.text === "string") {
                part.text = appendHintToText(part.text, customHints, stats, "claude-array");
              }
            }
          }
        }
        continue;
      }

      break;
    }
  } catch {
    return null;
  }

  return stats;
}
