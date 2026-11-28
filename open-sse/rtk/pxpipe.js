// PXPIPE: render bulky Claude-format context as dense PNGs via pxpipe-proxy's
// library API (transformAnthropicMessages). Fail-open like every token saver:
// any error/timeout returns { body: null, summary } and leaves the request untouched.
import { FORMATS } from "../translator/formats.js";

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MIN_CHARS = 25000;
// pxpipe's own profitability gate assumes ~4 chars/token; reuse it for the
// estimated before/after numbers surfaced in stats (marked "estimated" in UI).
const EST_CHARS_PER_TOKEN = 4;

function bodyChars(body) {
  try {
    return JSON.stringify(body)?.length || 0;
  } catch {
    return 0;
  }
}

function estTokens(chars) {
  return Math.round(chars / EST_CHARS_PER_TOKEN);
}

function skipped(reason, extra = {}) {
  return { body: null, summary: { applied: false, reason, ...extra } };
}

export function detectDisallowedPxpipeContent(text) {
  if (typeof text !== "string" || text.length < 32) return null;

  if (
    /^diff --git /m.test(text) ||
    (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(text) && (/^--- /m.test(text) || /^\+\+\+ /m.test(text)))
  ) {
    return "diff";
  }

  if (/Traceback \(most recent call last\):/i.test(text) || /^\s*at\s+\S+\s+\([^():\n]+:\d+(?::\d+)?\)/m.test(text)) {
    return "stacktrace";
  }

  if (/"\$schema"\s*:/.test(text) || (/"properties"\s*:/.test(text) && /"required"\s*:/.test(text))) {
    return "json_schema";
  }

  const trimmed = text.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") return "structured_config";
    } catch {}
  }

  const lines = trimmed.split(/\r?\n/);
  const yamlKvCount = lines.filter((line) => /^[a-zA-Z_][\w.-]*:\s*(?:\S.*)?$/.test(line)).length;
  if (yamlKvCount >= 4 && yamlKvCount >= lines.length * 0.4) {
    return "structured_config";
  }

  const codeLineCount = lines.filter((line) =>
    /^\s*(?:import\s+.+\s+from\s+|export\s+(?:default\s+|const\s+|function\s+|class\s+)|function\s+\w+\s*\(|const\s+\w+\s*=|class\s+\w+|def\s+\w+\s*\(|async\s+def\s+\w+|func\s+\w+\s*\()/.test(
      line
    )
  ).length;
  if (codeLineCount >= 3) {
    return "source_code";
  }

  return null;
}

function collectCandidateTexts(body) {
  const texts = [];
  const pushContent = (content) => {
    if (typeof content === "string") {
      texts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (!block) continue;
        if (block.type === "text" && typeof block.text === "string") {
          texts.push(block.text);
        } else if (block.type === "tool_result") {
          pushContent(block.content);
        }
      }
    }
  };
  if (body?.system) pushContent(body.system);
  if (Array.isArray(body?.messages)) {
    for (const msg of body.messages) {
      if (msg?.content) pushContent(msg.content);
    }
  }
  return texts;
}

function detectBlockedBodyContent(body) {
  for (const text of collectCandidateTexts(body)) {
    const detectedType = detectDisallowedPxpipeContent(text);
    if (detectedType) return detectedType;
  }
  return null;
}

// Transform a Claude-format request body through pxpipe. Returns
// { body: <new body object> | null, summary } — body is null when nothing changed.
// opts.transform is injected by the host (src side) so open-sse stays free of
// filesystem/install concerns and remains usable standalone.
export async function compressWithPxpipe(body, { enabled, format, model, minChars, timeoutMs, transform, allowCodeImaging } = {}) {
  if (!enabled) return skipped("disabled");
  if (typeof transform !== "function") return skipped("not_installed");
  if (!body) return skipped("missing_body");
  if (format !== FORMATS.CLAUDE) return skipped("unsupported_format", { detail: format });

  const startedAt = Date.now();
  const originalChars = bodyChars(body);
  const threshold = Number(minChars) > 0 ? Number(minChars) : DEFAULT_MIN_CHARS;
  if (originalChars < threshold) {
    return skipped("below_threshold", { originalChars, threshold });
  }

  if (allowCodeImaging !== true) {
    const detectedType = detectBlockedBodyContent(body);
    if (detectedType) {
      return skipped("content_type_blocked", { detectedType, originalChars });
    }
  }

  try {
    const encoded = new TextEncoder().encode(JSON.stringify(body));
    const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
    // transformAnthropicMessages is local CPU work and can't be aborted; race a
    // timer and discard the result if it loses (input body is never mutated).
    const result = await Promise.race([
      transform({
        body: encoded,
        model,
        options: { minCompressChars: threshold },
      }),
      new Promise((resolve) => setTimeout(() => resolve(null), budget)),
    ]);
    if (!result) return skipped("timeout", { originalChars, durationMs: Date.now() - startedAt });
    if (!result.applied) {
      return skipped(result.reason || "passthrough", {
        detail: result.detail,
        originalChars,
        durationMs: Date.now() - startedAt,
      });
    }

    const newBody = JSON.parse(new TextDecoder().decode(result.body));
    const compressedBodyChars = bodyChars(newBody);
    const info = result.info || {};
    const imagedChars = info.compressedChars || 0;
    // The transformed body is BIGGER in bytes (base64 PNGs) but cheaper in tokens:
    // images bill by pixels (Anthropic: pixels/750), not by encoded length. So the
    // after-estimate is remaining-text tokens + image tokens — never chars/4 of the
    // new body. Provider-billed usage recorded per request stays the ground truth.
    const imageTokensEst = info.imageTokens
      || (info.imagePixels ? Math.round(info.imagePixels / 750) : (info.imageCount || 0) * 4761);
    const summary = {
      applied: true,
      reason: "applied",
      originalChars,
      compressedBodyChars,
      imagedChars,
      imageCount: info.imageCount || 0,
      imageBytes: info.imageBytes || 0,
      tokensBeforeEst: info.baselineTokens || estTokens(originalChars),
      tokensAfterEst: estTokens(Math.max(0, originalChars - imagedChars)) + imageTokensEst,
      durationMs: Date.now() - startedAt,
      cacheOwnsControl: result.cache?.ownsCacheControl === true,
    };
    summary.tokensSavedEst = Math.max(0, summary.tokensBeforeEst - summary.tokensAfterEst);
    summary.savedPct = summary.tokensBeforeEst > 0
      ? +((summary.tokensSavedEst / summary.tokensBeforeEst) * 100).toFixed(2)
      : 0;
    return { body: newBody, summary };
  } catch (e) {
    return skipped("transform_error", { detail: e?.message || String(e), originalChars, durationMs: Date.now() - startedAt });
  }
}

export function formatPxpipeLog(summary) {
  if (!summary) return null;
  if (!summary.applied) return null;
  return `imaged ${summary.imagedChars}ch → ${summary.imageCount} image(s) | est ${summary.tokensBeforeEst}→${summary.tokensAfterEst} tokens (-${summary.savedPct}%) | ${summary.durationMs}ms`;
}
