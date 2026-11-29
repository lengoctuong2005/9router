import crypto from "node:crypto";

export const MAX_CACHE_ENTRIES = 512;
export const DEFAULT_TTL_MS = 60_000;

const cacheStore = new Map();
const inFlightStore = new Map();
const stats = {
  hits: 0,
  misses: 0,
  coalesced: 0,
};

function readHeader(headers, targetName) {
  if (!headers) return null;
  const lowerTarget = targetName.toLowerCase();
  if (typeof headers.get === "function") {
    return headers.get(targetName);
  }
  if (typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lowerTarget) return v;
    }
  }
  return null;
}

function isEventStreamResponse(response) {
  const ct = readHeader(response?.headers, "content-type");
  return typeof ct === "string" && ct.toLowerCase().includes("text/event-stream");
}

function hasToolSignals(body) {
  if (!body || typeof body !== "object") return false;
  if (Array.isArray(body.tools) && body.tools.length > 0) return true;
  if (Array.isArray(body.functions) && body.functions.length > 0) return true;
  if (body.tool_choice != null || body.function_call != null) return true;
  if (body.toolConfig != null || body.tool_config != null) return true;

  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!msg || typeof msg !== "object") continue;
      if (msg.role === "tool" || msg.role === "function") return true;
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) return true;
      if (msg.function_call != null) return true;
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (
            block &&
            typeof block === "object" &&
            (block.type === "tool_use" ||
              block.type === "tool_result" ||
              block.type === "server_tool_use" ||
              block.type === "mcp_tool_use" ||
              block.type === "mcp_tool_result")
          ) {
            return true;
          }
        }
      }
    }
  }

  if (Array.isArray(body.contents)) {
    for (const item of body.contents) {
      if (!item || !Array.isArray(item.parts)) continue;
      for (const part of item.parts) {
        if (part && typeof part === "object" && (part.functionCall != null || part.functionResponse != null)) {
          return true;
        }
      }
    }
  }

  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!item || typeof item !== "object") continue;
      if (
        item.role === "tool" ||
        item.type === "function_call" ||
        item.type === "function_call_output" ||
        item.type === "tool_call" ||
        item.type === "tool_result"
      ) {
        return true;
      }
    }
  }

  return false;
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  const entries = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    entries.push(`${JSON.stringify(k)}:${stableStringify(value[k])}`);
  }
  return `{${entries.join(",")}}`;
}

function hashScope(scope) {
  if (!scope) return "local";
  return crypto.createHash("sha256").update(String(scope)).digest("hex").slice(0, 16);
}

export function buildRequestDedupKey({ model, body, scope } = {}) {
  const payload = {
    scope: hashScope(scope),
    model: model ?? body?.model ?? "",
    body: body ?? null,
  };
  return crypto.createHash("sha256").update(stableStringify(payload)).digest("hex");
}

function isCacheEligible({ body, cacheable }) {
  if (cacheable === false) return false;
  if (body?.stream === true) return false;
  if (hasToolSignals(body)) return false;
  if (cacheable === true) return true;
  return body?.temperature === 0;
}

function setLruEntry(key, response, ttlMs) {
  if (typeof response?.clone !== "function") return;
  if (isEventStreamResponse(response)) return;
  if (cacheStore.has(key)) {
    cacheStore.delete(key);
  } else if (cacheStore.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cacheStore.keys().next().value;
    if (oldestKey !== undefined) cacheStore.delete(oldestKey);
  }
  cacheStore.set(key, {
    response: response.clone(),
    expiresAt: Date.now() + ttlMs,
  });
}

export async function getCachedOrExecute({
  key,
  body,
  headers,
  scope,
  cacheable,
  ttlMs = DEFAULT_TTL_MS,
  execute,
}) {
  if (!isCacheEligible({ body, cacheable })) {
    return execute();
  }

  const effectiveKey = key || buildRequestDedupKey({ body, scope });
  const effectiveTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS;
  const now = Date.now();

  const cached = cacheStore.get(effectiveKey);
  if (cached) {
    if (now <= cached.expiresAt) {
      cacheStore.delete(effectiveKey);
      cacheStore.set(effectiveKey, cached);
      stats.hits++;
      return cached.response.clone();
    }
    cacheStore.delete(effectiveKey);
  }

  if (inFlightStore.has(effectiveKey)) {
    const sharedRes = await inFlightStore.get(effectiveKey);
    if (isEventStreamResponse(sharedRes)) {
      return execute();
    }
    stats.coalesced++;
    return typeof sharedRes?.clone === "function" ? sharedRes.clone() : sharedRes;
  }

  stats.misses++;
  const promise = (async () => {
    const res = await execute();
    if (res && res.ok) {
      setLruEntry(effectiveKey, res, effectiveTtl);
    }
    return res;
  })();

  inFlightStore.set(effectiveKey, promise);
  try {
    const res = await promise;
    if (isEventStreamResponse(res)) {
      return res;
    }
    return typeof res?.clone === "function" ? res.clone() : res;
  } finally {
    inFlightStore.delete(effectiveKey);
  }
}

export function clearLocalDedupCache() {
  cacheStore.clear();
  inFlightStore.clear();
  stats.hits = 0;
  stats.misses = 0;
  stats.coalesced = 0;
}

export function getLocalDedupStats() {
  return {
    size: cacheStore.size,
    maxEntries: MAX_CACHE_ENTRIES,
    inFlight: inFlightStore.size,
    hits: stats.hits,
    misses: stats.misses,
    coalesced: stats.coalesced,
  };
}
