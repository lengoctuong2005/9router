import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearCompressionCas,
  getCachedCompression,
  getCompressionCasStats,
  hashCompressionKey,
  setCachedCompression,
} from "../../open-sse/rtk/compressCas.js";
import { compressMessages } from "../../open-sse/rtk/index.js";
import { compressWithPxpipe, detectDisallowedPxpipeContent } from "../../open-sse/rtk/pxpipe.js";
import { compressWithHeadroom } from "../../open-sse/rtk/headroom.js";
import {
  clearCacheRoi,
  getCacheRoiSnapshot,
  recordCacheRoiOutcome,
  recordStageCompression,
  shouldBypassStageForProvider,
} from "../../open-sse/rtk/cacheRoi.js";

describe("P1-2 Token Saver: compressCas", () => {
  beforeEach(() => {
    clearCompressionCas();
  });

  it("hashes keys deterministically and evicts oldest entry when bounded", () => {
    const k1 = hashCompressionKey("rtk", "claude-string", "payload-1");
    const k2 = hashCompressionKey("rtk", "claude-string", "payload-1");
    expect(k1).toBe(k2);
    expect(k1).toHaveLength(64);

    setCachedCompression("k1", "v1", { maxEntries: 2 });
    setCachedCompression("k2", "v2", { maxEntries: 2 });
    expect(getCachedCompression("k1")).toBe("v1");
    setCachedCompression("k3", "v3", { maxEntries: 2 });

    expect(getCachedCompression("k2")).toBeUndefined();
    expect(getCachedCompression("k1")).toBe("v1");
    expect(getCachedCompression("k3")).toBe("v3");

    const stats = getCompressionCasStats();
    expect(stats.size).toBe(2);
    expect(stats.evictions).toBe(1);
    expect(stats.hits).toBe(3);
    expect(stats.misses).toBe(1);
  });
});

describe("P1-2 Token Saver: RTK compress-once CAS", () => {
  beforeEach(() => {
    clearCompressionCas();
  });

  it("compresses distinct tool_result once and reuses byte-identical output on subsequent turns", () => {
    const gitStatus = [
      "On branch main",
      "Changes not staged for commit:",
      ...Array.from({ length: 40 }, (_, i) => `\tmodified:   src/module-${i}.js`),
    ].join("\n");

    const turn1 = {
      messages: [
        { role: "user", content: [{ type: "tool_result", content: gitStatus }] },
      ],
    };
    const stats1 = compressMessages(turn1, true);
    expect(stats1.hits.length).toBeGreaterThan(0);
    expect(stats1.cacheHits).toBe(0);

    const compressedTurn1 = turn1.messages[0].content[0].content;

    const turn2 = {
      messages: [
        { role: "user", content: [{ type: "tool_result", content: gitStatus }] },
        { role: "assistant", content: "Noted." },
      ],
    };
    const stats2 = compressMessages(turn2, true);
    expect(stats2.cacheHits).toBe(1);
    expect(turn2.messages[0].content[0].content).toBe(compressedTurn1);
  });
});

describe("P1-2 Token Saver: PXPIPE content-type gate", () => {
  const pad = (prefix) => `${prefix}\n${"line of context\n".repeat(120)}`;

  it("blocks git diffs, stacktraces, JSON schemas, and structured config unless allowCodeImaging is true", async () => {
    const diffText = pad("diff --git a/foo.js b/foo.js\n--- a/foo.js\n+++ b/foo.js\n@@ -1,3 +1,3 @@\n-old\n+new");
    const jsTrace = pad("Error: boom\n    at runTask (/app/src/worker.js:42:9)\n    at main (/app/src/index.js:10:3)");
    const pyTrace = pad('Traceback (most recent call last):\n  File "app.py", line 12, in <module>\n    run()');
    const jsonSchema = JSON.stringify({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { id: { type: "string" }, pad: { type: "string", description: "x".repeat(1200) } },
      required: ["id"],
    });
    const yamlConfig = [
      "server:",
      "host: 0.0.0.0",
      "port: 20128",
      "timeout_ms: 5000",
      "retries: 3",
      ...Array.from({ length: 80 }, (_, i) => `key_${i}: value_${i}`),
    ].join("\n");

    expect(detectDisallowedPxpipeContent(diffText)).toBe("diff");
    expect(detectDisallowedPxpipeContent(jsTrace)).toBe("stacktrace");
    expect(detectDisallowedPxpipeContent(pyTrace)).toBe("stacktrace");
    expect(detectDisallowedPxpipeContent(jsonSchema)).toBe("json_schema");
    expect(detectDisallowedPxpipeContent(yamlConfig)).toBe("structured_config");

    const transform = vi.fn(async () => ({
      applied: true,
      reason: "applied",
      body: new TextEncoder().encode(JSON.stringify({ model: "claude-fable-5", messages: [] })),
      info: { compressedChars: 1500, imageCount: 1, imagePixels: 750000 },
    }));

    const blocked = await compressWithPxpipe(
      { model: "claude-fable-5", messages: [{ role: "user", content: diffText }] },
      { enabled: true, format: "claude", minChars: 500, transform }
    );
    expect(blocked.body).toBeNull();
    expect(blocked.summary.reason).toBe("content_type_blocked");
    expect(blocked.summary.detectedType).toBe("diff");
    expect(transform).not.toHaveBeenCalled();

    const allowed = await compressWithPxpipe(
      { model: "claude-fable-5", messages: [{ role: "user", content: diffText }] },
      { enabled: true, format: "claude", minChars: 500, transform, allowCodeImaging: true }
    );
    expect(allowed.summary.applied).toBe(true);
    expect(transform).toHaveBeenCalledTimes(1);
  });
});

describe("P1-2 Token Saver: Headroom CAS caching", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearCompressionCas();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("caches Headroom compression results by (headroom, format, model, contentHash)", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        messages: [{ role: "user", content: "shortened" }],
        tokens_before: 1000,
        tokens_after: 200,
        tokens_saved: 800,
      }),
    }));
    globalThis.fetch = fetchMock;

    const body1 = { messages: [{ role: "user", content: "very long history text" }] };
    const diag1 = {};
    const res1 = await compressWithHeadroom(body1, {
      enabled: true,
      url: "http://127.0.0.1:8787",
      model: "gpt-5",
      format: "openai",
      diagnostics: diag1,
    });
    expect(res1.tokens_saved).toBe(800);
    expect(body1.messages[0].content).toBe("shortened");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const body2 = { messages: [{ role: "user", content: "very long history text" }] };
    const diag2 = {};
    const res2 = await compressWithHeadroom(body2, {
      enabled: true,
      url: "http://127.0.0.1:8787",
      model: "gpt-5",
      format: "openai",
      diagnostics: diag2,
    });
    expect(res2.tokens_saved).toBe(800);
    expect(body2.messages[0].content).toBe("shortened");
    expect(diag2.cacheHit).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const body3 = { messages: [{ role: "user", content: "very long history text" }] };
    const diag3 = {};
    const res3 = await compressWithHeadroom(body3, {
      enabled: true,
      url: "http://127.0.0.1:9999",
      model: "gpt-5",
      format: "openai",
      diagnostics: diag3,
    });
    expect(res3.tokens_saved).toBe(800);
    expect(diag3.cacheHit).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("P1-2 Token Saver: Cache-ROI telemetry & auto-bypass", () => {
  beforeEach(() => {
    clearCacheRoi();
  });

  it("auto-bypasses a stage for a provider after >= 3 negative net ROI outcomes and logs warning", () => {
    const warn = vi.fn();
    const log = { warn };

    recordStageCompression({ provider: "anthropic", stage: "headroom", tokensSaved: 100 });
    recordCacheRoiOutcome({ provider: "anthropic", stage: "headroom", tokensSaved: 100, cacheMissPenaltyUsd: 0.01, log });
    expect(shouldBypassStageForProvider("anthropic", "headroom")).toBe(false);

    recordStageCompression({ provider: "anthropic", stage: "headroom", tokensSaved: 100 });
    recordCacheRoiOutcome({ provider: "anthropic", stage: "headroom", tokensSaved: 100, cacheMissPenaltyUsd: 0.01, log });
    expect(shouldBypassStageForProvider("anthropic", "headroom")).toBe(false);
    expect(warn).not.toHaveBeenCalled();

    recordStageCompression({ provider: "anthropic", stage: "headroom", tokensSaved: 100 });
    recordCacheRoiOutcome({ provider: "anthropic", stage: "headroom", tokensSaved: 100, cacheMissPenaltyUsd: 0.01, log });
    expect(shouldBypassStageForProvider("anthropic", "headroom")).toBe(true);
    expect(shouldBypassStageForProvider("openai", "headroom")).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);

    const snapshot = getCacheRoiSnapshot();
    expect(snapshot["anthropic:headroom"].outcomes).toBe(3);
    expect(snapshot["anthropic:headroom"].tokensSaved).toBe(300);
    expect(snapshot["anthropic:headroom"].cacheMissPenaltyUsd).toBeCloseTo(0.03, 6);
    expect(snapshot["anthropic:headroom"].netSavingsUsd).toBeLessThan(0);
    expect(snapshot["anthropic:headroom"].bypassed).toBe(true);
  });

  it("recovers automatically from bypass after cooldown TTL expires", () => {
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 3; i++) {
      recordStageCompression({ provider: "anthropic", stage: "headroom", tokensSaved: 100 });
      recordCacheRoiOutcome({ provider: "anthropic", stage: "headroom", tokensSaved: 100, cacheMissPenaltyUsd: 0.01, now: t0, cooldownMs: 5 * 60 * 1000 });
    }
    expect(shouldBypassStageForProvider("anthropic", "headroom", t0 + 1000)).toBe(true);
    expect(shouldBypassStageForProvider("anthropic", "headroom", t0 + 5 * 60 * 1000)).toBe(false);

    const snapshot = getCacheRoiSnapshot();
    expect(snapshot["anthropic:headroom"].bypassed).toBe(false);
    expect(snapshot["anthropic:headroom"].outcomes).toBe(0);
    expect(snapshot["anthropic:headroom"].netSavingsUsd).toBe(0);
  });
});

describe("P1-2 Token Saver: chatCore non-stream ROI and turn-1 cache creation", () => {
  beforeEach(() => {
    clearCacheRoi();
    clearCompressionCas();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("records ROI on non-streaming responses and skips cache-miss penalty on turn-1 cache creation", async () => {
    let usageToReturn = { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 5000, cache_read_input_tokens: 0 };

    vi.doMock("../../open-sse/executors/index.js", () => ({
      getExecutor: () => ({
        noAuth: true,
        execute: async ({ body }) => ({
          url: "https://api.example.com/v1/messages",
          headers: {},
          transformedBody: body,
          responseFormat: "claude",
          response: new Response(JSON.stringify({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: usageToReturn,
          }), { status: 200, headers: { "content-type": "application/json" } }),
        }),
      }),
    }));
    vi.doMock("@/lib/usageDb.js", () => ({
      trackPendingRequest: vi.fn(),
      appendRequestLog: vi.fn(async () => {}),
      saveRequestDetail: vi.fn(async () => {}),
      saveRequestUsage: vi.fn(async () => {}),
    }));

    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const { getCacheRoiSnapshot: getSnapshot, clearCacheRoi: clearRoi } = await import("../../open-sse/rtk/cacheRoi.js");
    clearRoi();

    const longToolOutput = [
      "On branch main",
      "Changes not staged for commit:",
      ...Array.from({ length: 40 }, (_, i) => `\tmodified:   src/file-${i}.js`),
    ].join("\n");

    await handleChatCore({
      body: {
        model: "claude/claude-sonnet-4-6",
        stream: false,
        messages: [
          { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: longToolOutput }] },
        ],
      },
      modelInfo: { provider: "claude", model: "claude-sonnet-4-6" },
      credentials: {},
      rtkEnabled: true,
      clientRawRequest: { headers: {}, endpoint: "/v1/messages" },
    });

    const snap1 = getSnapshot();
    expect(snap1["claude:rtk"]?.outcomes).toBe(1);
    expect(snap1["claude:rtk"]?.cacheMissPenaltyUsd).toBe(0);
    expect(snap1["claude:rtk"]?.netSavingsUsd).toBeGreaterThan(0);

    await handleChatCore({
      body: {
        model: "claude/claude-sonnet-4-6",
        stream: false,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: `${longToolOutput}\nextra-turn-2` }] },
        ],
      },
      modelInfo: { provider: "claude", model: "claude-sonnet-4-6" },
      credentials: {},
      rtkEnabled: true,
      clientRawRequest: { headers: {}, endpoint: "/v1/messages" },
    });

    const snap2 = getSnapshot();
    expect(snap2["claude:rtk"]?.outcomes).toBe(2);
    expect(snap2["claude:rtk"]?.cacheMissPenaltyUsd).toBeGreaterThan(0);
  });
});
