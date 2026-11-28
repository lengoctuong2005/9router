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

function readCacheHeader(headers) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    return headers.get("x-9r-cache");
  }
  if (typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === "x-9r-cache") return v;
    }
  }
  return null;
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
  const optIn = cacheable === true;
  const temp = body?.temperature;
  if (typeof temp === "number" && temp > 0.1 && !optIn) {
    return false;
  }
  return true;
}

function setLruEntry(key, response, ttlMs) {
  if (typeof response?.clone !== "function") return;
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
    stats.coalesced++;
    const sharedRes = await inFlightStore.get(effectiveKey);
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
