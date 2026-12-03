import dns from "node:dns/promises";
import net from "node:net";
import tls from "node:tls";
import { resolveUpstreamConnectTimeoutMs } from "../config/runtimeConfig.js";
import { assertPublicUrlResolved } from "../../src/shared/utils/ssrfGuard.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const MAX_WARM_TARGETS = 16;
const DNS_CACHE_TTL_MS = 60 * 1000;
const WARM_COOLDOWN_MS = 10 * 1000;

const warmTargets = new Map();
const dnsCache = new Map();
const stats = {
  recorded: 0,
  warmAttempts: 0,
  warmHits: 0,
  warmErrors: 0,
  dnsCacheHits: 0,
  skippedStrictProxy: 0,
};

export function resetPreConnectPoolForTests() {
  warmTargets.clear();
  dnsCache.clear();
  stats.recorded = 0;
  stats.warmAttempts = 0;
  stats.warmHits = 0;
  stats.warmErrors = 0;
  stats.dnsCacheHits = 0;
  stats.skippedStrictProxy = 0;
}

export function getPreConnectStats() {
  return {
    ...stats,
    trackedOrigins: warmTargets.size,
    dnsCacheSize: dnsCache.size,
    origins: [...warmTargets.values()].map((item) => ({
      origin: item.origin,
      hits: item.hits,
      lastUsedAt: item.lastUsedAt,
      lastWarmedAt: item.lastWarmedAt,
      hasProxy: Boolean(item.proxyOptions),
    })),
  };
}

function normalizeOriginUrl(rawUrl) {
  try {
    const parsed = new URL(typeof rawUrl === "string" ? rawUrl : String(rawUrl));
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function touchLru(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function recordActiveOrigin(rawUrl, proxyOptions = null, nowMs = Date.now()) {
  const origin = normalizeOriginUrl(rawUrl);
  if (!origin) return null;
  const existing = warmTargets.get(origin);
  const entry = {
    origin,
    hits: (existing?.hits || 0) + 1,
    lastUsedAt: nowMs,
    lastWarmedAt: existing?.lastWarmedAt || 0,
    proxyOptions: proxyOptions || existing?.proxyOptions || null,
  };
  touchLru(warmTargets, origin, entry, MAX_WARM_TARGETS);
  stats.recorded += 1;
  return entry;
}

export async function resolveCachedDns(hostname, nowMs = Date.now()) {
  const cleanHost = String(hostname || "").trim().toLowerCase();
  if (!cleanHost) return null;
  if (net.isIP(cleanHost)) return { address: cleanHost, cached: true };
  const cached = dnsCache.get(cleanHost);
  if (cached && cached.expiresAt > nowMs) {
    stats.dnsCacheHits += 1;
    return { address: cached.address, cached: true };
  }
  const looked = await dns.lookup(cleanHost, { verbatim: true });
  const record = { address: looked.address, expiresAt: nowMs + DNS_CACHE_TTL_MS };
  touchLru(dnsCache, cleanHost, record, MAX_WARM_TARGETS * 2);
  return { address: looked.address, cached: false };
}

function tcpOrTlsPreconnect(parsedUrl, address, timeoutMs) {
  const isHttps = parsedUrl.protocol === "https:";
  const port = Number(parsedUrl.port) || (isHttps ? 443 : 80);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve({ ok: true, origin: parsedUrl.origin, port, tls: isHttps });
    };

    const socket = isHttps
      ? tls.connect({
          host: address || parsedUrl.hostname,
          port,
          servername: net.isIP(parsedUrl.hostname) ? undefined : parsedUrl.hostname,
          ALPNProtocols: ["h2", "http/1.1"],
        })
      : net.connect({ host: address || parsedUrl.hostname, port });

    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      finish(new Error("Pre-connect timeout"));
    });
    socket.once(isHttps ? "secureConnect" : "connect", () => {
      const alpn = isHttps ? socket.alpnProtocol || "http/1.1" : "http/1.1";
      socket.end();
      socket.destroy();
      if (!settled) {
        settled = true;
        resolve({ ok: true, origin: parsedUrl.origin, port, tls: isHttps, alpn });
      }
    });
    socket.once("error", (err) => {
      socket.destroy();
      finish(err);
    });
  });
}

export async function preConnectTarget(rawUrl, options = {}) {
  const origin = normalizeOriginUrl(rawUrl);
  if (!origin) return { ok: false, skipped: "invalid_url" };
  const parsed = new URL(origin);
  const host = parsed.hostname.toLowerCase();
  const allowLoopbackOnly = options.allowLoopback === true && LOOPBACK_HOSTS.has(host);
  let resolved = null;
  if (options.allowPrivate !== true && !allowLoopbackOnly) {
    resolved = await assertPublicUrlResolved(origin);
  }
  const nowMs = options.nowMs ?? Date.now();
  const entry = warmTargets.get(origin);

  if (!options.force && entry && entry.lastWarmedAt && nowMs - entry.lastWarmedAt < WARM_COOLDOWN_MS) {
    return { ok: true, cached: true, origin };
  }

  const proxyOptions = options.proxyOptions ?? entry?.proxyOptions ?? null;
  const proxyIntended = Boolean(
    proxyOptions?.proxyPoolId
      || proxyOptions?.enabled === true
      || proxyOptions?.connectionProxyEnabled === true
      || proxyOptions?.url
      || proxyOptions?.connectionProxyUrl
      || proxyOptions?.vercelRelayUrl
  );

  if (typeof options.warmWithDispatcher === "function") {
    stats.warmAttempts += 1;
    try {
      const res = await options.warmWithDispatcher(origin, proxyOptions);
      if (res?.skipped === "strict_proxy") {
        stats.skippedStrictProxy += 1;
        return res;
      }
      if (entry) entry.lastWarmedAt = nowMs;
      else recordActiveOrigin(origin, proxyOptions, nowMs).lastWarmedAt = nowMs;
      stats.warmHits += 1;
      return { ok: true, origin, ...res };
    } catch (err) {
      stats.warmErrors += 1;
      return { ok: false, origin, error: err.message };
    }
  }

  if (proxyOptions?.strictProxy === true || proxyIntended) {
    stats.skippedStrictProxy += 1;
    return { ok: false, skipped: "strict_proxy_requires_dispatcher", origin };
  }

  stats.warmAttempts += 1;
  try {
    const timeoutMs = Math.max(500, Math.min(10000, Number(options.timeoutMs) || resolveUpstreamConnectTimeoutMs()));
    let address = resolved?.addresses?.[0]?.address || null;
    if (!address) {
      const looked = await resolveCachedDns(parsed.hostname, nowMs);
      address = looked?.address;
    }
    const result = await tcpOrTlsPreconnect(parsed, address, timeoutMs);
    const updated = entry || recordActiveOrigin(origin, null, nowMs);
    if (updated) updated.lastWarmedAt = nowMs;
    stats.warmHits += 1;
    return result;
  } catch (err) {
    stats.warmErrors += 1;
    return { ok: false, origin, error: err.message };
  }
}

export async function warmTopProviders({ topN = 3, ...options } = {}) {
  const candidates = [...warmTargets.values()]
    .sort((a, b) => (b.hits - a.hits) || (b.lastUsedAt - a.lastUsedAt))
    .slice(0, Math.max(1, Math.min(8, Number(topN) || 3)));

  const results = [];
  for (const c of candidates) {
    try {
      results.push(await preConnectTarget(c.origin, { ...options, proxyOptions: c.proxyOptions }));
    } catch (err) {
      results.push({ ok: false, origin: c.origin, error: err?.message || "Pre-connect failed" });
    }
  }
  return { ok: true, warmed: results.filter((r) => r.ok).length, results };
}
