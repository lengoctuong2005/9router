import { setTimeout as delay } from "node:timers/promises";
import { HTTP_STATUS, RETRY_CONFIG, DEFAULT_RETRY_CONFIG, resolveRetryEntry, FETCH_CONNECT_TIMEOUT_MS, resolveUpstreamConnectTimeoutMs } from "../config/runtimeConfig.js";
import { shouldRefreshCredentials } from "../services/oauthCredentialManager.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { dbg } from "../utils/debugLog.js";
import { ANTHROPIC_API_VERSION, OPENAI_COMPAT_BASE, ANTHROPIC_COMPAT_BASE } from "../providers/shared.js";
import { resolveOpenAICompatibleApiType } from "../services/provider.js";

function truncatePartString(value, limit = 4000, head = 2500, tail = 1000) {
  if (typeof value !== "string" || value.length <= limit) return value;
  return `${value.slice(0, head)}\n...[truncated]...\n${value.slice(-tail)}`;
}

export function compactAntigravityBodyToLimit(transformedBody, maxBytes) {
  const contents = transformedBody?.request?.contents;
  if (!Array.isArray(contents) || contents.length === 0) return false;

  let mutated = false;
  const keepCutoff = Math.max(0, contents.length - 2);
  for (let i = 0; i < keepCutoff; i++) {
    const parts = contents[i]?.parts;
    if (!Array.isArray(parts)) continue;
    for (let j = 0; j < parts.length; j++) {
      const part = parts[j];
      if (!part || typeof part !== "object") continue;
      if (part.inlineData) {
        parts[j] = { text: "[omitted historical media]" };
        mutated = true;
      } else if (typeof part.text === "string" && part.text.length > 4000) {
        part.text = truncatePartString(part.text);
        mutated = true;
      } else if (part.functionResponse?.response != null) {
        if (typeof part.functionResponse.response === "string" && part.functionResponse.response.length > 4000) {
          part.functionResponse.response = truncatePartString(part.functionResponse.response);
          mutated = true;
        } else if (typeof part.functionResponse.response === "object") {
          const serialized = JSON.stringify(part.functionResponse.response);
          if (serialized.length > 4000) {
            part.functionResponse.response = { result: truncatePartString(serialized) };
            mutated = true;
          }
        }
      }
    }
  }

  if (Buffer.byteLength(JSON.stringify(transformedBody)) <= maxBytes) {
    return mutated;
  }

  while (contents.length > 2 && Buffer.byteLength(JSON.stringify(transformedBody)) > maxBytes) {
    contents.splice(1, 1);
    mutated = true;
  }

  return mutated;
}

/**
 * BaseExecutor - Base class for provider executors
 */
export class BaseExecutor {
  constructor(provider, config) {
    this.provider = provider;
    this.config = config;
    this.noAuth = config?.noAuth || false;
  }

  getProvider() {
    return this.provider;
  }

  getBaseUrls() {
    return this.config.baseUrls || (this.config.baseUrl ? [this.config.baseUrl] : []);
  }

  getFallbackCount() {
    return this.getBaseUrls().length || 1;
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    if (this.provider?.startsWith?.("openai-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || OPENAI_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      const path = resolveOpenAICompatibleApiType(this.provider, credentials) === "responses" ? "/responses" : "/chat/completions";
      return `${normalized}${path}`;
    }
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || ANTHROPIC_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      return `${normalized}/messages`;
    }
    const baseUrls = this.getBaseUrls();
    return baseUrls[urlIndex] || baseUrls[0] || this.config.baseUrl;
  }

  buildHeaders(credentials, stream = true) {
    const headers = {
      "Content-Type": "application/json",
      ...this.config.headers
    };

    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      // Anthropic-compatible providers use x-api-key header
      if (credentials.apiKey) {
        headers["x-api-key"] = credentials.apiKey;
      } else if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      }
      if (!headers["anthropic-version"]) {
        headers["anthropic-version"] = ANTHROPIC_API_VERSION;
      }
    } else {
      // Standard Bearer token auth for other providers
      if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      } else if (credentials.apiKey) {
        headers["Authorization"] = `Bearer ${credentials.apiKey}`;
      }
    }

    if (stream) {
      headers["Accept"] = "text/event-stream";
    }

    return headers;
  }

  // Override in subclass for provider-specific transformations
  transformRequest(model, body, stream, credentials) {
    return body;
  }

  shouldRetry(status, urlIndex) {
    return status === HTTP_STATUS.RATE_LIMITED && urlIndex + 1 < this.getFallbackCount();
  }

  // Override in subclass for provider-specific refresh
  async refreshCredentials(credentials, log, proxyOptions = null) {
    return null;
  }

  needsRefresh(credentials) {
    return shouldRefreshCredentials(this.provider, credentials);
  }

  parseError(response, bodyText) {
    return { status: response.status, message: bodyText || `HTTP ${response.status}` };
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null, providerOverrides = null, directFetch = null }) {
    const fallbackCount = this.getFallbackCount();
    let lastError = null;
    let lastStatus = 0;
    const retryAttemptsByUrl = {};
    const forceFreshSocketByUrl = {};

    // Merge default retry config with provider-specific config
    const retryConfig = { ...DEFAULT_RETRY_CONFIG, ...this.config.retry };

    // Schedule retry via retryConfig[statusKey]. Returns true when caller should `urlIndex--; continue`
    // response (optional) lets a subclass hook compute a dynamic delay (e.g. antigravity Retry-After).
    const tryRetry = async (urlIndex, statusKey, reason, response = null) => {
      const { attempts, delayMs } = resolveRetryEntry(retryConfig[statusKey]);
      if (attempts <= 0 || retryAttemptsByUrl[urlIndex] >= attempts) return false;
      // Hook: subclass may derive delay from the response (headers/body). null → skip retry, use fallback.
      let waitMs = delayMs;
      if (response && this.computeRetryDelay) {
        const dynamic = await this.computeRetryDelay(response, retryAttemptsByUrl[urlIndex] + 1, delayMs);
        if (dynamic === false) return false; // hook vetoes retry (e.g. Retry-After too long)
        if (dynamic != null) waitMs = dynamic;
      }
      retryAttemptsByUrl[urlIndex]++;
      log?.debug?.("RETRY", `${reason} retry ${retryAttemptsByUrl[urlIndex]}/${attempts} after ${waitMs / 1000}s`);
      await response?.body?.cancel?.().catch(() => {});
      await delay(waitMs, undefined, { signal });
      return true;
    };

    for (let urlIndex = 0; urlIndex < fallbackCount; urlIndex++) {
      signal?.throwIfAborted();
      const url = this.buildUrl(model, stream, urlIndex, credentials);
      const transformedBody = this.transformRequest(model, body, stream, credentials);
      let headers = this.buildHeaders(credentials, stream, url, model, transformedBody);
      if (providerOverrides?.headers) Object.assign(headers, providerOverrides.headers);
      if (typeof this.sanitizeOutboundHeaders === "function") {
        headers = this.sanitizeOutboundHeaders(headers);
      }

      if (!retryAttemptsByUrl[urlIndex]) retryAttemptsByUrl[urlIndex] = 0;

      const connectCtrl = new AbortController();
      const defaultTimeoutMs = Math.max(FETCH_CONNECT_TIMEOUT_MS, resolveUpstreamConnectTimeoutMs() + 5000);
      const timeoutMs = this.config?.timeoutMs || (stream === false ? Math.max(defaultTimeoutMs, 120000) : defaultTimeoutMs);
      const connectTimer = setTimeout(() => connectCtrl.abort(new Error("fetch connect timeout")), timeoutMs);
      const mergedSignal = signal ? AbortSignal.any([signal, connectCtrl.signal]) : connectCtrl.signal;

      try {
        let bodyStr = JSON.stringify(transformedBody);
        const parsedMaxBytes = Number.parseInt(process.env.ANTIGRAVITY_MAX_REQUEST_BYTES || "", 10);
        const maxAntigravityBytes = Number.isFinite(parsedMaxBytes) && parsedMaxBytes > 0 ? parsedMaxBytes : 4194304;
        if ((this.provider === "antigravity" || this.provider === "agy") && transformedBody?.requestType !== "image_gen" && Buffer.byteLength(bodyStr) > maxAntigravityBytes) {
          compactAntigravityBodyToLimit(transformedBody, maxAntigravityBytes);
          bodyStr = JSON.stringify(transformedBody);
          if (Buffer.byteLength(bodyStr) > maxAntigravityBytes) {
            clearTimeout(connectTimer);
            return {
              response: Response.json({ error: { type: "request_too_large", message: `Antigravity request exceeds the local ${maxAntigravityBytes}-byte limit. Reduce tools or history explicitly.` } }, { status: 413 }),
              url, headers, transformedBody,
            };
          }
        }
        const fetchT0 = Date.now();
        const fetchPerfT0 = performance.now();
        dbg("FETCH", `${this.provider.toUpperCase()} → ${url} | body=${bodyStr.length}B | connectTimeout=${timeoutMs}ms`);
        const effectiveProxyOptions = forceFreshSocketByUrl[urlIndex]
          ? { ...(proxyOptions || {}), forceFreshSocket: true }
          : proxyOptions;
        const response = await proxyAwareFetch(url, {
          method: "POST",
          headers,
          body: bodyStr,
          signal: mergedSignal,
          // Protocol adapters that need their own transport (opencode's TLS
          // fingerprint) override the direct path; proxies still take priority.
          ...(directFetch ? { directFetch } : {}),
        }, effectiveProxyOptions);
        clearTimeout(connectTimer);
        const upstreamTtfbMs = Number((performance.now() - fetchPerfT0).toFixed(2));
        const ct = response.headers?.get?.("content-type") || "";
        const cl = response.headers?.get?.("content-length") || "?";
        dbg("FETCH", `${this.provider.toUpperCase()} ← ${response.status} | ttft=${Date.now() - fetchT0}ms | ct=${ct} | cl=${cl}`);

        const retryAfter = response.headers?.get?.("retry-after")?.trim();
        if (response.status === HTTP_STATUS.RATE_LIMITED && retryAfter &&
            (/^\d+$/.test(retryAfter) ? Number(retryAfter) > 0 : Date.parse(retryAfter) > Date.now())) {
          return { response, url, headers, transformedBody, upstreamTtfbMs };
        }

        if (await tryRetry(urlIndex, response.status, `status ${response.status}`, response)) {
          // A 502 from an edge is typically a poisoned keep-alive socket — retry fresh.
          if (response.status === HTTP_STATUS.BAD_GATEWAY) forceFreshSocketByUrl[urlIndex] = true;
          urlIndex--;
          continue;
        }

        if (this.shouldRetry(response.status, urlIndex)) {
          log?.debug?.("RETRY", `${response.status} on ${url}, trying fallback ${urlIndex + 1}`);
          lastStatus = response.status;
          await response.body?.cancel?.().catch(() => {});
          continue;
        }

        return { response, url, headers, transformedBody, upstreamTtfbMs };
      } catch (error) {
        clearTimeout(connectTimer);
        signal?.throwIfAborted();
        lastError = error;
        const isConnectTimeout = connectCtrl.signal.aborted && !signal?.aborted;
        dbg("FETCH", `${this.provider.toUpperCase()} ✖ ${error.name}: ${error.message}${isConnectTimeout ? " (connect timeout)" : ""}`);
        // Connect timeout is internal — convert to retryable network error, don't propagate AbortError
        if (error.name === "AbortError" && !isConnectTimeout) throw error;

        if (isConnectTimeout) {
          if (!forceFreshSocketByUrl[urlIndex]) {
            forceFreshSocketByUrl[urlIndex] = true;
            urlIndex--;
            continue;
          }
          if (urlIndex + 1 < fallbackCount) {
            log?.debug?.("RETRY", `Connect timeout on ${url}, trying fallback ${urlIndex + 1}`);
            continue;
          }
          throw error;
        }

        if (await tryRetry(urlIndex, HTTP_STATUS.BAD_GATEWAY, `network "${error.message}"`)) {
          forceFreshSocketByUrl[urlIndex] = true;
          urlIndex--;
          continue;
        }

        if (urlIndex + 1 < fallbackCount) {
          log?.debug?.("RETRY", `Error on ${url}, trying fallback ${urlIndex + 1}`);
          continue;
        }
        throw error;
      }
    }

    throw lastError || new Error(`All ${fallbackCount} URLs failed with status ${lastStatus}`);
  }
}

export default BaseExecutor;
