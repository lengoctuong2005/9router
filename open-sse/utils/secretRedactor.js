const SENSITIVE_HEADER_EXACT = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-goog-api-key",
  "x-9r-cli-token",
  "x-9r-peer-token",
  "api-key",
  "token",
  "secret",
  "session",
]);

const SENSITIVE_HEADER_SUBSTRINGS = [
  "authorization",
  "cookie",
  "x-api-key",
  "x-goog-api-key",
  "x-9r-cli-token",
  "x-9r-peer-token",
  "api-key",
  "token",
  "secret",
  "session",
];

const NESTED_SENSITIVE_KEY_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-goog-api-key|x-9r-cli-token|x-9r-peer-token|api-key|x-.*-(?:token|secret|key)|password|passwd|secret|token|api_?key|apikey|access_?token|refresh_?token|id_?token|auth_?token|private_?key|client_?secret|session)$/i;

const MAX_DEPTH = 12;

export function redactSecretText(text) {
  if (typeof text !== "string" || !text) return "";
  let out = text;
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED]"
  );
  out = out.replace(/\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]");
  out = out.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{6,})?\b/g, "[REDACTED]");
  out = out.replace(/\bsk[-_](?:live[-_]|test[-_]|proj[-_]|ant[-_])?[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, "[REDACTED]");
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, "[REDACTED]");
  out = out.replace(/\bAIza[0-9A-Za-z\-_]{20,}\b/g, "[REDACTED]");
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]");
  out = out.replace(/\/bot\d{4,20}:[A-Za-z0-9_-]{16,}\//g, "/bot[REDACTED]/");
  out = out.replace(/\b\d{5,20}:AA[A-Za-z0-9_-]{20,}\b/g, "[REDACTED]");
  out = out.replace(/\.vault-key\b/gi, "[REDACTED]");
  out = out.replace(/\/bot\d{5,}:[^/\s"'<>]+/gi, "/bot[REDACTED]");
  out = out.replace(/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, "[REDACTED]");
  out = out.replace(
    /([?&](?:api_key|key|token|access_token|refresh_token|id_token|secret)=)(?!\[REDACTED\])[^&#\s"'<>]+/gi,
    "$1[REDACTED]"
  );
  out = out.replace(
    /(["'])([A-Za-z0-9_.-]*(?:password|passwd|secret|token|api_?key|apikey|access_?token|refresh_?token|id_?token|auth_?token|private_?key|client_?secret|bottoken))\1(\s*:\s*)(?!["']?\[REDACTED\])(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}\]]+)/gi,
    '$1$2$1$3"[REDACTED]"'
  );
  out = out.replace(
    /\b([A-Za-z0-9_.-]*(?:password|passwd|secret|token|api_?key|apikey|access_?token|refresh_?token|id_?token|auth_?token|private_?key|client_?secret))\s*([:=])\s*(?!\[REDACTED\])(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}\]]+)/gi,
    "$1=[REDACTED]"
  );
  return out;
}

function isSensitiveHeaderKey(key) {
  const lower = String(key || "").toLowerCase();
  return SENSITIVE_HEADER_EXACT.has(lower) || SENSITIVE_HEADER_SUBSTRINGS.some((s) => lower.includes(s));
}

export function sanitizeSensitiveHeaders(headers, { omit = false } = {}) {
  if (!headers || typeof headers !== "object") return {};
  const entries = typeof headers.entries === "function" ? Array.from(headers.entries()) : Object.entries(headers);
  const out = {};
  for (const [k, v] of entries) {
    if (isSensitiveHeaderKey(k)) {
      if (!omit) out[k] = "[REDACTED]";
    } else if (typeof v === "string") {
      out[k] = redactSecretText(v);
    } else {
      out[k] = redactSecretsInValue(v, 1);
    }
  }
  return out;
}

export function redactSecretsInValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSecretText(value);
  if (typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[TRUNCATED]";
  if (seen.has(value)) return "[CIRCULAR]";

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactSecretsInValue(item, depth + 1, seen));
    }

    if (typeof value.entries === "function") {
      const out = {};
      for (const [k, v] of value.entries()) {
        out[k] = isSensitiveHeaderKey(k) ? "[REDACTED]" : redactSecretsInValue(v, depth + 1, seen);
      }
      return out;
    }

    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const lower = String(k).toLowerCase();
      if (lower === "headers" && v && typeof v === "object") {
        out[k] = sanitizeSensitiveHeaders(v);
      } else if (NESTED_SENSITIVE_KEY_RE.test(lower)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactSecretsInValue(v, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

const SCRUB_ENV_KEY_RE =
  /(?:KEY|TOKEN|SECRET|PASS(?:WORD|WD|PHRASE)?|CREDENTIAL|COOKIE|PRIVATE|VAULT|JWT|(?:^|_)AUTH(?:$|_|KEY|TOKEN))/i;
const SCRUB_ENV_EXEMPT = new Set(["XAUTHORITY", "SSH_AUTH_SOCK"]);

export function scrubChildEnv(baseEnv = process.env, extraAllowed = []) {
  const allow = new Set(SCRUB_ENV_EXEMPT);
  if (Array.isArray(extraAllowed)) {
    for (const k of extraAllowed) {
      if (typeof k === "string" && k) allow.add(k);
    }
  }
  const clean = {};
  if (!baseEnv || typeof baseEnv !== "object") return clean;
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v !== "string") continue;
    if (!allow.has(k) && SCRUB_ENV_KEY_RE.test(k)) continue;
    clean[k] = v;
  }
  return clean;
}