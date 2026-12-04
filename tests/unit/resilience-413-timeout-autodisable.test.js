import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { BaseExecutor, compactAntigravityBodyToLimit, downscaleAntigravityInlineMedia } from "../../open-sse/executors/base.js";
import { ERROR_TYPES, isPermanentAccountUnusableError } from "../../open-sse/config/errorConfig.js";
import { resolveUpstreamHeadersTimeoutMs } from "../../open-sse/config/runtimeConfig.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import { optimizeVisionPayload } from "../../open-sse/rtk/visionTileOptimizer.js";
import { extractRequestConfig } from "../../open-sse/handlers/chatCore/requestDetail.js";
import { recordProviderAuthOutcome, getQuarantineState, unquarantineProvider } from "../../src/lib/providers/healthHeatmap.js";
import { isModelBlockedByAgCaps } from "../../src/sse/services/auth.js";
import {
  recordAccountLatencyOutcome,
  getAccountConcurrencySnapshot,
  resetAccountConcurrency,
} from "../../src/sse/services/accountConcurrency.js";

describe("timeout separation, 413 compaction, flexible capabilities, and auto-disable", () => {
  beforeEach(() => {
    resetAccountConcurrency();
  });

  it("defaults headers timeout to 180s and treats 504 headers timeout as requestScoped", () => {
    const prevH = process.env.FETCH_HEADERS_TIMEOUT_MS;
    const prevC = process.env.FETCH_CONNECT_TIMEOUT_MS;
    delete process.env.FETCH_HEADERS_TIMEOUT_MS;
    delete process.env.FETCH_CONNECT_TIMEOUT_MS;
    try {
      expect(resolveUpstreamHeadersTimeoutMs()).toBe(180000);
      expect(checkFallbackError(504, "fetch headers timeout", 0, "agy")).toMatchObject({
        shouldFallback: false,
        cooldownMs: 0,
        requestScoped: true,
      });
    } finally {
      if (prevH !== undefined) process.env.FETCH_HEADERS_TIMEOUT_MS = prevH;
      if (prevC !== undefined) process.env.FETCH_CONNECT_TIMEOUT_MS = prevC;
    }
  });

  it("does not replay a request twice on the same URL when headers timeout fires", async () => {
    const executor = new BaseExecutor("test", {
      baseUrl: "https://example.invalid/v1",
      timeoutMs: 40,
      retry: { maxRetries: 2, baseDelay: 5, retryOn: [502] },
    });
    const calls = vi.fn(async (_url, opts) => {
      await new Promise((_resolve, reject) => {
        opts.signal.addEventListener("abort", () => reject(opts.signal.reason || new DOMException("Aborted", "AbortError")), { once: true });
      });
    });

    await expect(
      executor.execute({
        model: "gemini-4-neon-xhigh",
        body: { messages: [{ role: "user", content: "hi" }] },
        stream: true,
        credentials: { apiKey: "k" },
        directFetch: calls,
      })
    ).rejects.toMatchObject({ code: "FETCH_HEADERS_TIMEOUT" });
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("preserves functionCall/functionResponse pairs during pass 2 compaction and truncates oversized tail functionResponse", () => {
    const body = {
      request: {
        contents: [
          { role: "user", parts: [{ text: "start " + "a".repeat(200) }] },
          { role: "model", parts: [{ functionCall: { name: "read", args: { path: "x" } } }] },
          { role: "user", parts: [{ functionResponse: { name: "read", response: { result: "b".repeat(500) } } }] },
          { role: "model", parts: [{ text: "final model" }] },
          { role: "user", parts: [{ functionResponse: { name: "bash", response: { result: "c".repeat(12000) } } }] },
        ],
      },
    };
    const mutated = compactAntigravityBodyToLimit(body, 2000);
    expect(mutated).toBe(true);
    const hasOrphanResponse = body.request.contents.some((turn, idx) => {
      const hasResp = turn.parts?.some((p) => p.functionResponse);
      if (!hasResp || idx === 0) return false;
      const prevHasCall = body.request.contents[idx - 1]?.parts?.some((p) => p.functionCall);
      return idx < body.request.contents.length - 1 && !prevHasCall;
    });
    expect(hasOrphanResponse).toBe(false);
    const tailResp = body.request.contents.at(-1).parts[0].functionResponse.response.result;
    expect(tailResp.length).toBeLessThan(8500);
  });

  it("downscales large webp inlineData in place without duplicating proto3 mime keys", async () => {
    const rawWebp = execFileSync("ffmpeg", [
      "-nostdin", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc2=size=2400x1800:duration=1",
      "-frames:v", "1", "-c:v", "libwebp", "-lossless", "1", "-f", "webp", "pipe:1",
    ]);
    const origB64 = rawWebp.toString("base64");
    const body = {
      request: {
        contents: [
          { role: "user", parts: [{ inlineData: { mime_type: "image/webp", data: origB64 } }] },
        ],
      },
    };
    const shrunk = await downscaleAntigravityInlineMedia(body, 10000);
    expect(shrunk).toBe(true);
    const inline = body.request.contents[0].parts[0].inlineData;
    expect(inline.data.length).toBeLessThan(origB64.length);
    expect(inline.mime_type).toBe("image/webp");
    expect(inline.mimeType).toBeUndefined();
  });

  it("maps 413 error type, inspects Antigravity request.contents in visionTileOptimizer, and captures system in requestDetail", async () => {
    expect(ERROR_TYPES[413]).toEqual({ type: "request_too_large", code: "request_too_large" });

    const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const agBody = {
      request: {
        contents: [
          { role: "user", parts: [{ inlineData: { mime_type: "image/png", data: png1x1 } }] },
        ],
      },
    };
    const vis = await optimizeVisionPayload(agBody, { provider: "agy" });
    expect(vis.imagesInspected).toBe(1);

    const cfg = extractRequestConfig({ model: "m", system: "sys prompt", messages: [] }, true);
    expect(cfg.system).toBe("sys prompt");
  });

  it("evaluates antigravityCapabilities flexibly without cross-blocking Opus or stale snapshots", () => {
    expect(isModelBlockedByAgCaps({ hasNeon4: false, hasOpus55: true }, "claude-opus-5-5-high")).toBe(false);
    expect(isModelBlockedByAgCaps({ hasNeon4: false, hasOpus55: true }, "gemini-4-neon-xhigh")).toBe(true);
    expect(
      isModelBlockedByAgCaps(
        { hasNeon4: false, updatedAt: new Date(Date.now() - 48 * 3600 * 1000).toISOString() },
        "gemini-4-neon-xhigh"
      )
    ).toBe(false);
    expect(
      isModelBlockedByAgCaps(
        { availableModels: ["gemini-4-hydrogen-low", "claude-opus-5-5-high"], updatedAt: new Date().toISOString() },
        "claude-opus-5-5-max"
      )
    ).toBe(false);
    expect(
      isModelBlockedByAgCaps(
        { availableModels: ["gemini-4-hydrogen-low"], updatedAt: new Date().toISOString() },
        "gemini-4-neon-xhigh"
      )
    ).toBe(true);
  });

  it("flags permanent unusable errors for auto-disable and stops quarantine re-probing until manually unquarantined", async () => {
    expect(isPermanentAccountUnusableError(403, "This service has been disabled in this account for violation of Terms of Service.")).toBe(true);
    expect(isPermanentAccountUnusableError(403, "Verify your account to continue.")).toBe(true);
    expect(isPermanentAccountUnusableError(401, "invalid_grant: Token has been expired or revoked.")).toBe(true);
    expect(isPermanentAccountUnusableError(429, "Rate limit exceeded")).toBe(false);
    expect(isPermanentAccountUnusableError(404, "Requested entity was not found.")).toBe(false);
    expect(checkFallbackError(403, "This service has been disabled in this account for violation of Terms of Service.", 0, "agy")).toMatchObject({
      shouldFallback: true,
      accountWide: true,
      autoDisable: true,
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-quarantine-"));
    const dbPath = path.join(tmpDir, "q.sqlite");
    try {
      const res = await recordProviderAuthOutcome({
        connectionId: "conn-tos-1",
        provider: "agy",
        email: "tos@example.com",
        statusCode: 403,
        errorText: "This service has been disabled in this account for violation of Terms of Service.",
        dbPath,
        now: 1_000_000,
      });
      expect(res.quarantined).toBe(true);
      expect(res.nextProbeAt).toBeNull();
      expect(res.probeReady).toBe(false);

      const later = await getQuarantineState({ dbPath, now: 1_000_000 + 86_400_000 });
      expect(later["conn-tos-1"].probeReady).toBe(false);

      await unquarantineProvider({ connectionId: "conn-tos-1", dbPath });
      const afterManualEnable = await getQuarantineState({ dbPath, now: 1_000_000 + 86_400_000 });
      expect(afterManualEnable["conn-tos-1"].quarantined).toBe(false);
      expect(afterManualEnable["conn-tos-1"].strikes).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports static concurrency limit in snapshot when adaptiveAccountConcurrency is disabled", () => {
    recordAccountLatencyOutcome("conn-a", { latencyMs: 25000, ok: true, maxLimit: 6 });
    const snapStatic = getAccountConcurrencySnapshot(Date.now(), {
      maxConcurrentPerAccount: 6,
      adaptiveAccountConcurrency: false,
    });
    expect(snapStatic.accounts[0].effectiveLimit).toBe(6);

    const snapAdaptive = getAccountConcurrencySnapshot(Date.now(), {
      maxConcurrentPerAccount: 6,
      adaptiveAccountConcurrency: true,
    });
    expect(snapAdaptive.accounts[0].effectiveLimit).toBeLessThan(6);
  });

  it("enforces fail-closed status guard so 400/429/500/prompt-refusal never auto-disable accounts", () => {
    expect(isPermanentAccountUnusableError(400, "Your prompt mentions violation of Terms of Service")).toBe(false);
    expect(isPermanentAccountUnusableError(400, "account disabled in user text")).toBe(false);
    expect(isPermanentAccountUnusableError(403, "Response refused due to violation of Terms of Service")).toBe(false);
    expect(isPermanentAccountUnusableError(429, "account suspended")).toBe(false);
    expect(isPermanentAccountUnusableError(500, "invalid_grant")).toBe(false);
    expect(isPermanentAccountUnusableError(undefined, "account suspended")).toBe(false);
    expect(isPermanentAccountUnusableError(400, "invalid_grant: Token has been expired or revoked.", { allowOAuthBadRequest: true })).toBe(true);
    expect(isPermanentAccountUnusableError(400, "refresh_token_reused", { allowOAuthBadRequest: true })).toBe(true);

    const fb400 = checkFallbackError(400, "User prompt said account suspended and invalid_grant", 0, "agy");
    expect(fb400.autoDisable).toBeUndefined();
    expect(fb400.shouldFallback).toBe(false);

    const fb403 = checkFallbackError(403, "This service has been disabled in this account", 0, "agy");
    expect(fb403.autoDisable).toBe(true);
  });

  it("rejects non-image payloads and respects AbortSignal in downscaleAntigravityInlineMedia", async () => {
    const fakePayload = Buffer.from("not-an-image-file-content".repeat(3000)).toString("base64");
    const fakeBody = {
      request: {
        contents: [
          { role: "user", parts: [{ inlineData: { mime_type: "image/webp", data: fakePayload } }] },
        ],
      },
    };
    expect(await downscaleAntigravityInlineMedia(fakeBody, 100)).toBe(false);
    expect(fakeBody.request.contents[0].parts[0].inlineData.data).toBe(fakePayload);

    const abortedCtrl = new AbortController();
    abortedCtrl.abort(new Error("cancelled"));
    expect(await downscaleAntigravityInlineMedia(fakeBody, 100, abortedCtrl.signal)).toBe(false);
  });

  it("does not splice half of a model functionCall pair when consecutive user turns precede it", () => {
    const body = {
      request: {
        contents: [
          { role: "user", parts: [{ text: "u0 " + "x".repeat(200) }] },
          { role: "user", parts: [{ text: "u1 " + "y".repeat(200) }] },
          { role: "model", parts: [{ functionCall: { name: "grep", args: {} } }] },
          { role: "user", parts: [{ functionResponse: { name: "grep", response: { ok: true } } }] },
          { role: "model", parts: [{ text: "done" }] },
        ],
      },
    };
    compactAntigravityBodyToLimit(body, 250);
    const hasOrphan = body.request.contents.some((turn, idx) => {
      if (!turn.parts?.some((p) => p.functionResponse)) return false;
      return !body.request.contents[idx - 1]?.parts?.some((p) => p.functionCall);
    });
    expect(hasOrphan).toBe(false);
  });

  it("allows ungated Antigravity image/alias/search models and handles dot/hyphen version normalization", () => {
    const caps = {
      availableModels: ["gemini-4-hydrogen-low", "claude-opus-5.5-high"],
      updatedAt: new Date().toISOString(),
    };
    expect(isModelBlockedByAgCaps(caps, "claude-opus-5-5-thinking[1m]")).toBe(false);
    expect(isModelBlockedByAgCaps(caps, "gemini-3-pro-image-16x9")).toBe(false);
    expect(isModelBlockedByAgCaps(caps, "gemini-2.5-flash-search")).toBe(false);
    expect(isModelBlockedByAgCaps(caps, "gemini-4-neon-xhigh[1m]")).toBe(true);
    expect(isModelBlockedByAgCaps(caps, "claude-sonnet-5-5-high")).toBe(true);
  });
});
