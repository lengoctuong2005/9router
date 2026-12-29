import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { HTTP_STATUS, RETRY_CONFIG, DEFAULT_RETRY_CONFIG, resolveRetryEntry, resolveUpstreamConnectTimeoutMs, resolveUpstreamHeadersTimeoutMs } from "../config/runtimeConfig.js";
import { shouldRefreshCredentials } from "../services/oauthCredentialManager.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { dbg } from "../utils/debugLog.js";
import { ANTHROPIC_API_VERSION, OPENAI_COMPAT_BASE, ANTHROPIC_COMPAT_BASE } from "../providers/shared.js";
import { resolveOpenAICompatibleApiType } from "../services/provider.js";
import { inspectImageHeader } from "../rtk/visionTileOptimizer.js";

const DEFAULT_ANTIGRAVITY_COMPACT_BYTES = 4194304;
const DEFAULT_ANTIGRAVITY_MAX_BYTES = 16777216;
const ALLOWED_DOWNSCALE_MIMES = new Set(["image/webp", "image/png", "image/jpeg", "image/jpg", "image/gif"]);
const FFMPEG_INPUT_DEMUXER = { png: "png_pipe", jpeg: "jpeg_pipe", webp: "webp_pipe", gif: "gif" };
const MAX_SINGLE_IMAGE_DECODE_BYTES = 16 * 1024 * 1024;
const MAX_SINGLE_IMAGE_B64_CHARS = Math.ceil((MAX_SINGLE_IMAGE_DECODE_BYTES * 4) / 3) + 4;
const MAX_IMAGE_DIMENSION = 16384;
const MAX_IMAGE_PIXELS = 33_554_432;
const MAX_DOWNSCALE_IMAGES_PER_REQUEST = 24;
const FFMPEG_DOWNSCALE_TIMEOUT_MS = 5000;
const FFMPEG_TOTAL_BUDGET_MS = 10000;
const MAX_CONCURRENT_FFMPEG = 2;

let activeFfmpegJobs = 0;
const ffmpegWaiters = [];

function acquireFfmpegSlot(signal) {
  if (signal?.aborted) return Promise.resolve(null);
  if (activeFfmpegJobs < MAX_CONCURRENT_FFMPEG) {
    activeFfmpegJobs += 1;
    return Promise.resolve(() => {
      activeFfmpegJobs = Math.max(0, activeFfmpegJobs - 1);
      const next = ffmpegWaiters.shift();
      if (next) next();
    });
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      const idx = ffmpegWaiters.indexOf(grant);
      if (idx >= 0) ffmpegWaiters.splice(idx, 1);
      resolve(null);
    };
    const grant = () => {
      signal?.removeEventListener?.("abort", onAbort);
      if (signal?.aborted) {
        const next = ffmpegWaiters.shift();
        if (next) next();
        resolve(null);
        return;
      }
      activeFfmpegJobs += 1;
      resolve(() => {
        activeFfmpegJobs = Math.max(0, activeFfmpegJobs - 1);
        const next = ffmpegWaiters.shift();
        if (next) next();
      });
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
    ffmpegWaiters.push(grant);
  });
}

function truncatePartString(value, limit = 4000, head = 2500, tail = 1000) {
  if (typeof value !== "string" || value.length <= limit) return value;
  return `${value.slice(0, head)}\n...[truncated]...\n${value.slice(-tail)}`;
}

function hasFunctionCallPart(turn) {
  return Array.isArray(turn?.parts) && turn.parts.some((p) => p && typeof p === "object" && p.functionCall);
}

function hasFunctionResponsePart(turn) {
  return Array.isArray(turn?.parts) && turn.parts.some((p) => p && typeof p === "object" && p.functionResponse);
}

function downscaleImageBufferWithFfmpeg(inputBuffer, inputFormat, { maxEdge = 1280, quality = 65, timeoutMs = FFMPEG_DOWNSCALE_TIMEOUT_MS, signal } = {}) {
  const demuxer = FFMPEG_INPUT_DEMUXER[inputFormat];
  if (!demuxer || signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.("abort", onAbort);
      resolve(val);
    };
    const child = execFile(
      "ffmpeg",
      [
        "-nostdin",
        "-loglevel",
        "error",
        "-threads",
        "1",
        "-max_pixels",
        String(MAX_IMAGE_PIXELS),
        "-protocol_whitelist",
        "pipe",
        "-f",
        demuxer,
        "-i",
        "pipe:0",
        "-vf",
        `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease`,
        "-frames:v",
        "1",
        "-c:v",
        "libwebp",
        "-quality",
        String(quality),
        "-f",
        "webp",
        "pipe:1",
      ],
      { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: Math.max(500, timeoutMs), killSignal: "SIGKILL" },
      (err, stdout) => {
        if (err || !Buffer.isBuffer(stdout) || stdout.length === 0) {
          finish(null);
          return;
        }
        finish(stdout);
      }
    );
    const onAbort = () => {
      try { child.kill("SIGKILL"); } catch {}
      finish(null);
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
    child.stdin?.on("error", () => {});
    try {
      child.stdin?.end(inputBuffer);
    } catch {
      onAbort();
    }
  });
}

function collectMediaRefsFromPart(part, refs) {
  if (!part || typeof part !== "object") return;
  const inline = part.inlineData;
  if (inline && typeof inline.data === "string" && inline.data.length >= 40000 && inline.data.length <= MAX_SINGLE_IMAGE_B64_CHARS) {
    const mimeKey = inline.mime_type !== undefined ? "mime_type" : "mimeType";
    const mime = String(inline[mimeKey] || "").toLowerCase();
    if (ALLOWED_DOWNSCALE_MIMES.has(mime)) {
      refs.push({
        b64Len: inline.data.length,
        getB64: () => inline.data,
        applyWebp: (nextB64) => {
          inline.data = nextB64;
          inline[mimeKey] = "image/webp";
        },
      });
    }
    return;
  }
  if ((part.type === "image" || part.type === "input_image") && part.source?.type === "base64" && typeof part.source.data === "string" && part.source.data.length >= 40000 && part.source.data.length <= MAX_SINGLE_IMAGE_B64_CHARS) {
    const mime = String(part.source.media_type || "").toLowerCase();
    if (ALLOWED_DOWNSCALE_MIMES.has(mime)) {
      refs.push({
        b64Len: part.source.data.length,
        getB64: () => part.source.data,
        applyWebp: (nextB64) => {
          part.source.data = nextB64;
          part.source.media_type = "image/webp";
        },
      });
    }
    return;
  }
  const urlVal = part.type === "image_url" ? part.image_url?.url : (part.type === "input_image" ? part.image_url : null);
  if (typeof urlVal === "string" && urlVal.length >= 40000 && urlVal.length <= MAX_SINGLE_IMAGE_B64_CHARS + 64) {
    const match = urlVal.match(/^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i);
    if (match && ALLOWED_DOWNSCALE_MIMES.has(match[1].toLowerCase())) {
      refs.push({
        b64Len: match[2].length,
        getB64: () => match[2],
        applyWebp: (nextB64) => {
          const nextUrl = `data:image/webp;base64,${nextB64}`;
          if (part.type === "image_url") part.image_url.url = nextUrl;
          else part.image_url = nextUrl;
        },
      });
    }
  }
}

export async function downscalePayloadInlineMedia(body, targetBytes = DEFAULT_ANTIGRAVITY_COMPACT_BYTES, signal = null, options = {}) {
  if (!body || typeof body !== "object" || signal?.aborted) return false;
  const maxEdge = Number.isFinite(options.maxEdge) && options.maxEdge > 0 ? options.maxEdge : 1280;
  const quality = Number.isFinite(options.quality) && options.quality > 0 ? options.quality : 65;

  const mediaRefs = [];
  const geminiLists = [body.request?.contents, body.contents];
  for (const contents of geminiLists) {
    if (!Array.isArray(contents)) continue;
    for (const turn of contents) {
      if (!Array.isArray(turn?.parts)) continue;
      for (const part of turn.parts) collectMediaRefsFromPart(part, mediaRefs);
    }
  }
  const msgLists = [body.messages, body.input];
  for (const msgs of msgLists) {
    if (!Array.isArray(msgs)) continue;
    for (const msg of msgs) {
      if (!Array.isArray(msg?.content)) continue;
      for (const block of msg.content) {
        collectMediaRefsFromPart(block, mediaRefs);
        if (block?.type === "tool_result" && Array.isArray(block.content)) {
          for (const sub of block.content) collectMediaRefsFromPart(sub, mediaRefs);
        }
      }
    }
  }
  if (mediaRefs.length === 0) return false;

  mediaRefs.sort((a, b) => b.b64Len - a.b64Len);
  let currentBytes = Buffer.byteLength(JSON.stringify(body));
  const deadline = Date.now() + FFMPEG_TOTAL_BUDGET_MS;
  let mutated = false;
  let processed = 0;

  for (const ref of mediaRefs) {
    if (signal?.aborted || processed >= MAX_DOWNSCALE_IMAGES_PER_REQUEST || currentBytes <= targetBytes) break;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 300) break;
    const b64Str = ref.getB64();
    const rawBuf = Buffer.from(b64Str, "base64");
    if (rawBuf.length === 0 || rawBuf.length > MAX_SINGLE_IMAGE_DECODE_BYTES) continue;
    const header = inspectImageHeader(rawBuf);
    if (!header || !FFMPEG_INPUT_DEMUXER[header.format]) continue;
    if (header.width > MAX_IMAGE_DIMENSION || header.height > MAX_IMAGE_DIMENSION || header.width * header.height > MAX_IMAGE_PIXELS) continue;
    const releaseSlot = await acquireFfmpegSlot(signal);
    if (!releaseSlot) break;
    processed += 1;
    let shrunk = null;
    try {
      const stepTimeout = Math.min(FFMPEG_DOWNSCALE_TIMEOUT_MS, Math.max(500, deadline - Date.now()));
      shrunk = await downscaleImageBufferWithFfmpeg(rawBuf, header.format, { maxEdge, quality, timeoutMs: stepTimeout, signal });
    } finally {
      releaseSlot();
    }
    if (!shrunk) continue;
    const nextB64 = shrunk.toString("base64");
    if (nextB64.length < b64Str.length) {
      currentBytes -= b64Str.length - nextB64.length;
      ref.applyWebp(nextB64);
      mutated = true;
    }
  }

  return mutated;
}

export async function downscaleAntigravityInlineMedia(transformedBody, targetBytes = DEFAULT_ANTIGRAVITY_COMPACT_BYTES, signal = null, options = {}) {
  return downscalePayloadInlineMedia(transformedBody, targetBytes, signal, options);
}

export function compactAntigravityBodyToLimit(transformedBody, maxBytes, { includeRecentMedia = false } = {}) {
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
        const mime = part.inlineData.mime_type || part.inlineData.mimeType || "media";
        parts[j] = { text: `[omitted historical ${mime}]` };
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
    const first = contents[1];
    const second = contents[2];
    const pairedToolTurn = hasFunctionCallPart(first) && hasFunctionResponsePart(second);
    const alternatingPair =
      contents.length >= 4 &&
      first?.role &&
      second?.role &&
      first.role !== second.role &&
      !hasFunctionCallPart(second);
    if (pairedToolTurn || alternatingPair) {
      if (contents.length - 2 < 2) break;
      contents.splice(1, 2);
      mutated = true;
      continue;
    }
    if (hasFunctionCallPart(first)) break;
    if (contents[0]?.role && second?.role && contents[0].role === second.role) break;
    contents.splice(1, 1);
    mutated = true;
  }

  if (Buffer.byteLength(JSON.stringify(transformedBody)) <= maxBytes) {
    return mutated;
  }

  for (let i = Math.max(0, contents.length - 2); i < contents.length; i++) {
    const parts = contents[i]?.parts;
    if (!Array.isArray(parts)) continue;
    for (let j = 0; j < parts.length; j++) {
      const part = parts[j];
      if (!part || typeof part !== "object") continue;
      if (includeRecentMedia && part.inlineData && (i < contents.length - 1 || parts.length > 1)) {
        const mime = part.inlineData.mime_type || part.inlineData.mimeType || "media";
        parts[j] = { text: `[omitted oversized ${mime}]` };
        mutated = true;
        if (Buffer.byteLength(JSON.stringify(transformedBody)) <= maxBytes) return mutated;
        continue;
      }
      if (!part.functionResponse?.response) continue;
      if (typeof part.functionResponse.response === "string" && part.functionResponse.response.length > 8000) {
        part.functionResponse.response = truncatePartString(part.functionResponse.response, 8000, 5000, 2000);
        mutated = true;
      } else if (typeof part.functionResponse.response === "object") {
        const serialized = JSON.stringify(part.functionResponse.response);
        if (serialized.length > 8000) {
          part.functionResponse.response = { result: truncatePartString(serialized, 8000, 5000, 2000) };
          mutated = true;
        }
      }
    }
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

      // Subclass may answer locally instead of sending (e.g. a request the upstream
      // already refused recently — same answer, zero upstream calls).
      if (this.beforeUpstreamFetch) {
        const local = await this.beforeUpstreamFetch(transformedBody, { model, body, stream, credentials, url });
        if (local) return { response: local, url, headers, transformedBody };
      }

      // Abort if upstream doesn't return response headers within connection timeout
      const connectCtrl = new AbortController();
      const defaultTimeoutMs = Math.max(resolveUpstreamHeadersTimeoutMs(), resolveUpstreamConnectTimeoutMs() + 5000);
      const timeoutMs = this.config?.timeoutMs || defaultTimeoutMs;
      let connectTimer = null;
      const mergedSignal = signal ? AbortSignal.any([signal, connectCtrl.signal]) : connectCtrl.signal;

      try {
        let bodyStr = JSON.stringify(transformedBody);
        const parsedMaxBytes = Number.parseInt(process.env.ANTIGRAVITY_MAX_REQUEST_BYTES || "", 10);
        const maxAntigravityBytes = Number.isFinite(parsedMaxBytes) && parsedMaxBytes > 0 ? parsedMaxBytes : DEFAULT_ANTIGRAVITY_MAX_BYTES;
        const compactTriggerBytes = Math.min(DEFAULT_ANTIGRAVITY_COMPACT_BYTES, maxAntigravityBytes);
        if ((this.provider === "antigravity" || this.provider === "agy") && transformedBody?.requestType !== "image_gen" && Buffer.byteLength(bodyStr) > compactTriggerBytes) {
          const mediaShrunk = await downscaleAntigravityInlineMedia(transformedBody, compactTriggerBytes, signal);
          if (mediaShrunk) bodyStr = JSON.stringify(transformedBody);
          if (Buffer.byteLength(bodyStr) > compactTriggerBytes) {
            if (compactAntigravityBodyToLimit(transformedBody, compactTriggerBytes)) {
              bodyStr = JSON.stringify(transformedBody);
            }
          }
          if (Buffer.byteLength(bodyStr) > maxAntigravityBytes) {
            const aggressiveShrunk = await downscaleAntigravityInlineMedia(transformedBody, compactTriggerBytes, signal, { maxEdge: 640, quality: 40 });
            if (aggressiveShrunk) bodyStr = JSON.stringify(transformedBody);
            if (Buffer.byteLength(bodyStr) > maxAntigravityBytes && compactAntigravityBodyToLimit(transformedBody, maxAntigravityBytes, { includeRecentMedia: true })) {
              bodyStr = JSON.stringify(transformedBody);
            }
          }
          signal?.throwIfAborted();
          const finalBytes = Buffer.byteLength(bodyStr);
          if (finalBytes > maxAntigravityBytes) {
            return {
              response: Response.json({
                error: {
                  type: "request_too_large",
                  message: `Antigravity request (${finalBytes} bytes) exceeds the local ${maxAntigravityBytes}-byte limit. Reduce attachments, tools, or history.`,
                },
              }, { status: 413 }),
              localPreflight413: true,
              url, headers, transformedBody,
            };
          }
        }
        connectTimer = setTimeout(() => {
          const err = new Error(`Upstream did not send response headers within ${timeoutMs} ms (fetch headers timeout)`);
          err.code = "FETCH_HEADERS_TIMEOUT";
          connectCtrl.abort(err);
        }, timeoutMs);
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

        const retryAllowed = this.beforeUpstreamRetry
          ? await this.beforeUpstreamRetry(response, { model, body, credentials, urlIndex, transformedBody })
          : true;

        if (retryAllowed && await tryRetry(urlIndex, response.status, `status ${response.status}`, response)) {
          // A 502 from an edge is typically a poisoned keep-alive socket — retry fresh.
          if (response.status === HTTP_STATUS.BAD_GATEWAY) forceFreshSocketByUrl[urlIndex] = true;
          urlIndex--;
          continue;
        }

        if (retryAllowed && this.shouldRetry(response.status, urlIndex)) {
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
        const isHeadersTimeout = connectCtrl.signal.aborted && !signal?.aborted;
        dbg("FETCH", `${this.provider.toUpperCase()} ✖ ${error.name}: ${error.message}${isHeadersTimeout ? " (headers timeout)" : ""}`);
        if (error.name === "AbortError" && !isHeadersTimeout) throw error;

        if (isHeadersTimeout) {
          if (urlIndex + 1 < fallbackCount) {
            log?.debug?.("RETRY", `Headers timeout on ${url}, trying fallback ${urlIndex + 1}`);
            continue;
          }
          const timeoutErr = connectCtrl.signal.reason instanceof Error
            ? connectCtrl.signal.reason
            : Object.assign(new Error("fetch headers timeout"), { code: "FETCH_HEADERS_TIMEOUT", cause: error });
          throw timeoutErr;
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
