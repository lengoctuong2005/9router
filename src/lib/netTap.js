import { fetchPublic } from "@/shared/utils/ssrfGuard";
import { redactSecretsInValue, redactSecretText, sanitizeSensitiveHeaders } from "open-sse/utils/secretRedactor.js";

const STORE_KEY = Symbol.for("9router.netTapStore");
const MAX_TAP_ENTRIES = 20;
const MAX_BODY_CHARS = 16 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const ALLOWED_REPLAY_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

function getTapStore() {
  if (!globalThis[STORE_KEY]) {
    globalThis[STORE_KEY] = { seq: 0, entries: [] };
  }
  return globalThis[STORE_KEY];
}

export function resetTapStoreForTests() {
  globalThis[STORE_KEY] = { seq: 0, entries: [] };
}

function normalizeBodyValue(rawBody) {
  if (rawBody === undefined || rawBody === null) return "";
  if (typeof rawBody === "string") {
    return redactSecretText(rawBody).slice(0, MAX_BODY_CHARS);
  }
  const redactedObj = redactSecretsInValue(rawBody);
  return JSON.stringify(redactedObj).slice(0, MAX_BODY_CHARS);
}

export function captureTapRequest({
  method = "POST",
  tapPath = "/",
  query = {},
  headers = {},
  body = "",
  nowMs = Date.now(),
} = {}) {
  const store = getTapStore();
  store.seq += 1;
  const cleanMethod = String(method || "POST").toUpperCase().slice(0, 12);
  const cleanPath = redactSecretText(String(tapPath || "/")).slice(0, 512);
  const sanitizedHeaders = sanitizeSensitiveHeaders(headers);
  const sanitizedQuery = redactSecretsInValue(query);
  const sanitizedBody = normalizeBodyValue(body);

  const entry = {
    id: store.seq,
    method: cleanMethod,
    path: cleanPath,
    query: sanitizedQuery,
    headers: sanitizedHeaders,
    body: sanitizedBody,
    capturedAt: nowMs,
  };

  store.entries.unshift(entry);
  if (store.entries.length > MAX_TAP_ENTRIES) {
    store.entries.length = MAX_TAP_ENTRIES;
  }
  return entry;
}

export function getLatestTapEntries({ limit = MAX_TAP_ENTRIES, pathPrefix = "" } = {}) {
  const store = getTapStore();
  const capped = Math.max(1, Math.min(MAX_TAP_ENTRIES, Number(limit) || MAX_TAP_ENTRIES));
  const prefix = typeof pathPrefix === "string" ? pathPrefix.trim() : "";
  const items = prefix ? store.entries.filter((e) => e.path.startsWith(prefix)) : store.entries;
  return { ok: true, count: Math.min(items.length, capped), entries: items.slice(0, capped) };
}

export function getTapEntryById(id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return null;
  return getTapStore().entries.find((e) => e.id === numId) || null;
}

export function clearTapEntries() {
  const store = getTapStore();
  const cleared = store.entries.length;
  store.entries = [];
  return { ok: true, cleared };
}

function getControlUrlPort() {
  try {
    if (process.env.NINEROUTER_CONTROL_URL) {
      const u = new URL(process.env.NINEROUTER_CONTROL_URL);
      return u.port || (u.protocol === "https:" ? "443" : "80");
    }
  } catch {}
  return "";
}

function getAllowedLoopbackPorts() {
  return new Set(
    String(process.env.NINEROUTER_NET_TAP_LOOPBACK_PORTS || "")
      .split(",")
      .map((p) => p.trim())
      .filter((p) => /^\d+$/.test(p))
  );
}

function assertSafeReplayTarget(targetUrl, gatewayPort = process.env.PORT || "20128") {
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new Error("Invalid replay targetUrl");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Unsupported replay targetUrl protocol");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Credentials in replay targetUrl are not allowed");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(host);
  if (isLoopback) {
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    const blockedPorts = new Set(
      [
        "20127",
        "20128",
        String(gatewayPort || "").trim(),
        String(process.env.PORT || "").trim(),
        String(process.env.NINEROUTER_PUBLIC_PORT || "").trim(),
        String(process.env.NINEROUTER_CONTROL_PORT || "").trim(),
        getControlUrlPort(),
      ].filter(Boolean)
    );
    if (blockedPorts.has(port)) {
      throw new Error("Recursive replay to gateway port is blocked");
    }
    if (!getAllowedLoopbackPorts().has(port)) {
      throw new Error("Loopback replay target is disabled; set NINEROUTER_NET_TAP_LOOPBACK_PORTS to allow specific ports");
    }
    return { parsed, isLoopback: true };
  }
  return { parsed, isLoopback: false };
}

async function readBoundedResponseText(res, maxBytes = MAX_RESPONSE_BYTES) {
  if (res?.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let totalBytes = 0;
    let out = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          const remaining = maxBytes - totalBytes;
          if (remaining <= 0) {
            await reader.cancel().catch(() => {});
            break;
          }
          const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          totalBytes += slice.byteLength;
          out += decoder.decode(slice, { stream: true });
          if (value.byteLength > remaining || totalBytes >= maxBytes) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
      }
      out += decoder.decode();
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return out;
  }
  if (typeof res?.text === "function") {
    return (await res.text()).slice(0, maxBytes);
  }
  return "";
}

export async function replayTapEntry({
  id,
  targetUrl,
  methodOverride = "",
  timeoutMs = 10000,
  fetchImpl = null,
} = {}) {
  const entry = id ? getTapEntryById(id) : getTapStore().entries[0];
  if (!entry) {
    throw new Error("No captured tap request found");
  }
  const { parsed, isLoopback } = assertSafeReplayTarget(targetUrl);
  const method = (methodOverride || entry.method || "POST").toUpperCase();
  if (!ALLOWED_REPLAY_METHODS.has(method)) {
    throw new Error(`Disallowed HTTP method for replay: ${method}`);
  }

  const replayHeaders = {};
  for (const [k, v] of Object.entries(entry.headers || {})) {
    const low = k.toLowerCase();
    if (low === "host" || low === "content-length" || low === "connection") continue;
    if (typeof v === "string" && !v.includes("[REDACTED]")) {
      replayHeaders[k] = v;
    }
  }
  if (entry.body && method !== "GET" && method !== "HEAD" && !replayHeaders["content-type"]) {
    replayHeaders["content-type"] = "application/json";
  }

  const init = {
    method,
    headers: replayHeaders,
    signal: AbortSignal.timeout(Math.max(500, Math.min(30000, Number(timeoutMs) || 10000))),
    ...(method !== "GET" && method !== "HEAD" && entry.body ? { body: entry.body } : {}),
  };

  let res;
  if (fetchImpl) {
    res = await fetchImpl(parsed.toString(), init);
  } else if (isLoopback) {
    res = await fetch(parsed.toString(), { ...init, redirect: "manual" });
  } else {
    res = await fetchPublic(parsed.toString(), init);
  }

  const rawText = await readBoundedResponseText(res);
  return {
    ok: res.ok,
    replayedId: entry.id,
    targetUrl: parsed.toString(),
    status: res.status,
    responsePreview: redactSecretText(rawText).slice(0, 4096),
  };
}
