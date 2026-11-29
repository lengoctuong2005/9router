import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;

function resetAllSingletons() {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  delete globalThis._9routerSettingsCache;
  delete globalThis._9routerNodesCache;
  delete global._connectionMapCache;
  delete global._apiKeyMapCache;
  delete global._todayCostCache;
  delete global._usagePruneCounter;
  delete globalThis._9routerAtomicBudget;
  delete globalThis._9routerBudgetAlertEmitter;
}

function mockChatDeps({ settings, handleChatCoreImpl, combos = {}, getModelInfoImpl, getProviderCredentialsImpl }) {
  vi.doMock("open-sse/index.js", () => ({}));
  vi.doMock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: handleChatCoreImpl }));
  vi.doMock("@/lib/localDb", () => ({ getSettings: vi.fn(async () => settings) }));
  vi.doMock("../../src/sse/services/tokenRefresh.js", () => ({
    checkAndRefreshToken: async (_p, c) => c,
    updateProviderCredentials: vi.fn(),
  }));
  vi.doMock("../../src/sse/services/auth.js", () => ({
    getProviderCredentials: getProviderCredentialsImpl || vi.fn(async () => ({ connectionId: "c1", connectionName: "c1" })),
    markAccountUnavailable: vi.fn(async () => ({ shouldFallback: true })),
    clearAccountError: vi.fn(),
    extractApiKey: () => null,
    isValidApiKey: async () => true,
  }));
  vi.doMock("../../src/sse/services/keyAccess.js", () => ({
    getKeyAccessContext: async () => null,
    enforceKeyAccess: async () => null,
    filterAdapterModels: async (_k, m) => m,
  }));
  vi.doMock("../../src/sse/services/model.js", () => ({
    getModelInfo: getModelInfoImpl || (async (m) => {
      if (combos[m]) return { provider: null, model: m };
      const idx = m.indexOf("/");
      if (idx === -1) return { provider: null, model: m };
      return { provider: m.slice(0, idx), model: m.slice(idx + 1) };
    }),
    getComboModels: async (name) => combos[name] || null,
  }));
  vi.doMock("open-sse/services/capacityAdapter.js", () => ({
    augmentModelsWithCapacityAdapter: (m) => m,
    withCapacityAdapterStripping: (fn) => fn,
    getActiveAdapterStrategy: () => "fallback",
  }));
  vi.doMock("open-sse/utils/bypassHandler.js", () => ({
    handleBypassRequest: () => null,
  }));
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-hard-budget-"));
  process.env.DATA_DIR = path.join(tempDir, "data");
  resetAllSingletons();
  vi.resetModules();
});

afterEach(() => {
  vi.doUnmock("@/lib/db/driver.js");
  resetAllSingletons();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("hard budget enforcement (WAL + fail-closed + settlement + debt)", () => {
  it("fails closed when reservation/ledger errors occur on capped requests, while preserving uncapped requests", { timeout: 15000 }, async () => {
    const handleChatCoreMock = vi.fn(async () => ({
      success: true,
      response: Response.json({ ok: true }, { status: 200 }),
    }));

    vi.doMock("@/lib/db/driver.js", () => ({
      getAdapter: async () => {
        throw new Error("WAL disk I/O error");
      },
    }));

    mockChatDeps({
      settings: {
        requireApiKey: false,
        dailyBudgetUsd: 5.0,
        verificationReservePct: 0,
        runawayRpmLimit: 0,
        runawayErrorRepeatLimit: 0,
      },
      handleChatCoreImpl: handleChatCoreMock,
    });

    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    const cappedRes = await handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-4o", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
      })
    );
    expect(cappedRes.status).toBe(503);
    expect(handleChatCoreMock).not.toHaveBeenCalled();

    vi.resetModules();
    mockChatDeps({
      settings: {
        requireApiKey: false,
        dailyBudgetUsd: 0,
        perKeyDailyBudgetUsd: 0,
        sessionBudgetUsd: 0,
        runawayRpmLimit: 0,
        runawayErrorRepeatLimit: 0,
      },
      handleChatCoreImpl: handleChatCoreMock,
    });
    const { handleChat: handleChatUncapped } = await import("../../src/sse/handlers/chat.js");
    const uncappedRes = await handleChatUncapped(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "custom/unknown-model-xyz", messages: [{ role: "user", content: "hi" }] }),
      })
    );
    expect(uncappedRes.status).toBe(200);
    expect(handleChatCoreMock).toHaveBeenCalledTimes(1);
  });

  it("rejects capped reservations when the driver cannot lock across processes", async () => {
    vi.doMock("@/lib/db/driver.js", () => ({
      getAdapter: async () => ({ driver: "sql.js", exec: vi.fn(), run: vi.fn(), get: vi.fn(), all: vi.fn(() => []) }),
    }));
    const { reserveBudgetSlot } = await import("@/lib/budget/atomicBudget.js");
    await expect(reserveBudgetSlot({ settings: { dailyBudgetUsd: 1 }, estimatedCostUsd: 0.1 })).rejects.toThrow(/atomic|driver/i);
  });

  it("does not estimate output below the requested token bound", async () => {
    const { estimateWorstCaseCostUsd } = await import("@/lib/budget/atomicBudget.js");
    const result = estimateWorstCaseCostUsd({
      body: { max_tokens: 2000 },
      pricing: { input: 1, output: 1 },
      capabilities: { maxOutput: 1000 },
    });
    expect(!result.ok || result.maxOutputTokens >= 2000).toBe(true);
  });

  it("refuses unknown-cost models and respects candidate multipliers (n) under caps", async () => {
    const handleChatCoreMock = vi.fn(async () => ({
      success: true,
      response: Response.json({
        ok: true,
        usage: { prompt_tokens: 10, completion_tokens: 20 },
      }),
    }));

    mockChatDeps({
      settings: {
        requireApiKey: false,
        dailyBudgetUsd: 0.02,
        verificationReservePct: 0,
        runawayRpmLimit: 0,
        runawayErrorRepeatLimit: 0,
      },
      handleChatCoreImpl: handleChatCoreMock,
    });

    const { ensureBudgetHydrated } = await import("@/lib/budget/atomicBudget.js");
    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    await ensureBudgetHydrated();

    const unknownRes = await handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "custom/unknown-model-xyz", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
      })
    );
    expect(unknownRes.status).toBe(400);
    expect(handleChatCoreMock).not.toHaveBeenCalled();

    const multiCandBlocked = await handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-4o", max_tokens: 1000, n: 4, messages: [{ role: "user", content: "hi" }] }),
      })
    );
    expect(multiCandBlocked.status).toBe(429);
    expect(handleChatCoreMock).not.toHaveBeenCalled();

    const singleCandAllowed = await handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-4o", max_tokens: 1000, n: 1, messages: [{ role: "user", content: "hi" }] }),
      })
    );
    expect(singleCandAllowed.status).toBe(200);
    expect(handleChatCoreMock).toHaveBeenCalledTimes(1);
  });

  it("enforces reservation on nested combos and account retries without unreserved billable work", async () => {
    let coreCalls = 0;
    const handleChatCoreMock = vi.fn(async ({ modelInfo }) => {
      coreCalls++;
      if (modelInfo.model === "gpt-4o" && coreCalls === 1) {
        return { success: false, status: 500, error: "upstream 500", response: Response.json({ error: "500" }, { status: 500 }) };
      }
      return {
        success: true,
        response: Response.json({
          ok: true,
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        }),
      };
    });

    let credIdx = 0;
    const getCreds = vi.fn(async (_p, exclude) => {
      const list = [
        { connectionId: "c1", connectionName: "c1" },
        { connectionId: "c2", connectionName: "c2" },
      ].filter((c) => !exclude.has(c.connectionId));
      credIdx++;
      return list[0] || null;
    });

    mockChatDeps({
      settings: {
        requireApiKey: false,
        dailyBudgetUsd: 0.02,
        verificationReservePct: 0,
        comboStrategy: "fallback",
        comboStrategies: {},
        comboStickyRoundRobinLimit: 1,
        capacityAdapter: {},
        runawayRpmLimit: 0,
        runawayErrorRepeatLimit: 0,
      },
      combos: {
        "outer-combo": ["inner-combo", "openai/gpt-4o-mini"],
        "inner-combo": ["openai/gpt-4o"],
      },
      handleChatCoreImpl: handleChatCoreMock,
      getProviderCredentialsImpl: getCreds,
    });

    const { ensureBudgetHydrated, getAtomicBudgetSnapshot } = await import("@/lib/budget/atomicBudget.js");
    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    await ensureBudgetHydrated();

    const res = await handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "outer-combo", max_tokens: 500, messages: [{ role: "user", content: "hi" }] }),
      })
    );
    expect(res.status).toBe(200);
    expect(coreCalls).toBe(2);
    const snap = getAtomicBudgetSnapshot();
    expect(snap.activeReservations).toBe(0);
    expect(snap.globalSpentUsd).toBeGreaterThan(0);
  });

  it("retains holds through streams, cancellation, and unresolved billing; settles once atomically and enforces debt", async () => {
    let mode = "stream_cancel";
    const handleChatCoreMock = vi.fn(async () => {
      if (mode === "stream_cancel") {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
          },
        });
        return {
          success: true,
          response: new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
        };
      }
      if (mode === "unresolved_json") {
        return {
          success: true,
          response: Response.json({ ok: true }),
        };
      }
      return {
        success: true,
        response: Response.json({
          ok: true,
          usage: { prompt_tokens: 1000, completion_tokens: 500 },
        }),
      };
    });

    mockChatDeps({
      settings: {
        requireApiKey: false,
        dailyBudgetUsd: 0.05,
        verificationReservePct: 0,
        runawayRpmLimit: 0,
        runawayErrorRepeatLimit: 0,
      },
      handleChatCoreImpl: handleChatCoreMock,
    });

    const {
      ensureBudgetHydrated,
      getAtomicBudgetSnapshot,
      reserveBudgetSlot,
      reconcileBudgetSlot,
    } = await import("@/lib/budget/atomicBudget.js");
    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    await ensureBudgetHydrated();

    const cancelRes = await handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-4o", max_tokens: 1000, messages: [{ role: "user", content: "hi" }] }),
      })
    );
    expect(cancelRes.status).toBe(200);
    const reader = cancelRes.body.getReader();
    await reader.read();
    await reader.cancel("client_abort");
    let snap = getAtomicBudgetSnapshot();
    expect(snap.activeReservations).toBe(1);
    expect(snap.pendingGlobalUsd).toBeGreaterThan(0);

    mode = "unresolved_json";
    const unresolvedRes = await handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-4o", max_tokens: 1000, messages: [{ role: "user", content: "hi" }] }),
      })
    );
    expect(unresolvedRes.status).toBe(200);
    snap = getAtomicBudgetSnapshot();
    expect(snap.activeReservations).toBe(2);

    const r = await reserveBudgetSlot({
      settings: { dailyBudgetUsd: 0.05, verificationReservePct: 0 },
      apiKey: "k-debt",
      estimatedCostUsd: 0.01,
    });
    expect(r.allowed).toBe(true);
    const settled1 = reconcileBudgetSlot(r.reservationId, 0.08, { recordSpend: true });
    expect(settled1.settled).toBe(true);
    expect(settled1.deltaUsd).toBeCloseTo(0.07);
    const settled2 = reconcileBudgetSlot(r.reservationId, 0.08, { recordSpend: true });
    expect(settled2).toBeNull();

    const blockedByDebt = await reserveBudgetSlot({
      settings: { dailyBudgetUsd: 0.05, verificationReservePct: 0 },
      apiKey: "k-debt",
      estimatedCostUsd: 0.001,
    });
    expect(blockedByDebt.allowed).toBe(false);
  });

  it("retains active holds within TTL, reaps expired/rolled-over/dead-PID holds, and renews on retry", async () => {
    const {
      reserveBudgetSlot,
      renewBudgetReservation,
      ensureBudgetHydrated,
      getAtomicBudgetSnapshot,
    } = await import("@/lib/budget/atomicBudget.js");
    const initial = await reserveBudgetSlot({
      settings: { dailyBudgetUsd: 0.01, verificationReservePct: 0 },
      apiKey: "k-unres",
      estimatedCostUsd: 0.01,
    });
    expect(initial.allowed).toBe(true);

    const now = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(now + 5 * 60 * 1000);
    const activeBlocked = await reserveBudgetSlot({
      settings: { dailyBudgetUsd: 0.01, verificationReservePct: 0 },
      apiKey: "k-unres",
      estimatedCostUsd: 0.001,
    });
    expect(activeBlocked.allowed).toBe(false);

    const renewed = await renewBudgetReservation(initial.reservationId, {
      settings: { dailyBudgetUsd: 0.01, verificationReservePct: 0 },
      apiKey: "k-unres",
      estimatedCostUsd: 0.01,
    });
    expect(renewed.allowed).toBe(true);
    expect(renewed.reservationId).toBe(initial.reservationId);
    expect(getAtomicBudgetSnapshot().activeReservations).toBe(1);

    vi.setSystemTime(now + 21 * 60 * 1000);
    await ensureBudgetHydrated();
    expect(getAtomicBudgetSnapshot().activeReservations).toBe(0);
    const afterTtl = await reserveBudgetSlot({
      settings: { dailyBudgetUsd: 0.01, verificationReservePct: 0 },
      apiKey: "k-unres",
      estimatedCostUsd: 0.005,
    });
    expect(afterTtl.allowed).toBe(true);

    vi.setSystemTime(now + 48 * 60 * 60 * 1000);
    const nextDay = await reserveBudgetSlot({
      settings: { dailyBudgetUsd: 0.01, verificationReservePct: 0 },
      apiKey: "k-unres",
      estimatedCostUsd: 0.005,
    });
    expect(nextDay.allowed).toBe(true);
    expect(getAtomicBudgetSnapshot().activeReservations).toBe(1);

    global._dbAdapter.instance.run(`UPDATE atomic_budget_reservations SET pid = ? WHERE id = ?`, [999999999, nextDay.reservationId]);
    vi.setSystemTime(now + 48 * 60 * 60 * 1000 + 20 * 1000);
    await ensureBudgetHydrated();
    expect(getAtomicBudgetSnapshot().activeReservations).toBe(0);
  });

  it("rejects capped reservations when a driver lacks a proven locking transaction", async () => {
    vi.doMock("@/lib/db/driver.js", () => ({
      getAdapter: async () => ({ driver: "unknown", exec: vi.fn(), transaction: (fn) => fn() }),
    }));
    const { reserveBudgetSlot } = await import("@/lib/budget/atomicBudget.js");
    await expect(reserveBudgetSlot({ settings: { dailyBudgetUsd: 1 }, estimatedCostUsd: 0.1 })).rejects.toThrow("cross-process SQLite driver");
  });

  it("retains settlement identity until late usage can reconcile", async () => {
    const { reserveBudgetSlot, reconcileBudgetSlot, getAtomicBudgetSnapshot } = await import("@/lib/budget/atomicBudget.js");
    const reservation = await reserveBudgetSlot({ settings: { dailyBudgetUsd: 1, verificationReservePct: 0 }, apiKey: "k-lateu", estimatedCostUsd: 0.1 });
    reconcileBudgetSlot(reservation.reservationId, 0.2, { recordSpend: true });
    const now = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(now + 3 * 86400000);
    getAtomicBudgetSnapshot();
    const record = global._dbAdapter.instance.get("SELECT usageSynced FROM atomic_budget_settled WHERE reservationId = ?", [reservation.reservationId]);
    expect(record?.usageSynced).toBe(0);
    const { syncUsageToBudgetLedger } = await import("@/lib/budget/atomicBudget.js");
    syncUsageToBudgetLedger({ adapter: global._dbAdapter.instance, apiKey: "k-lateu", budgetReservationId: reservation.reservationId, costUsd: 0.25 });
    const updated = global._dbAdapter.instance.get("SELECT usageSynced, costUsd FROM atomic_budget_settled WHERE reservationId = ?", [reservation.reservationId]);
    expect(updated.usageSynced).toBe(1);
    expect(updated.costUsd).toBeCloseTo(0.25);
  });

  it("prevents double-counting between reconcileBudgetSlot and saveRequestUsage, enforces ephemeral sessionBudgetUsd, and settles Claude/Responses SSE", async () => {
    const {
      ensureBudgetHydrated,
      getAtomicBudgetSnapshot,
      reserveBudgetSlot,
      reconcileBudgetSlot,
    } = await import("@/lib/budget/atomicBudget.js");
    const { saveRequestUsage } = await import("@/lib/db/repos/usageRepo.js");
    const { calculateCostFromTokens } = await import("open-sse/providers/pricing.js");
    const { getPricingForModel } = await import("@/lib/db/repos/pricingRepo.js");
    await ensureBudgetHydrated();

    const pricing = await getPricingForModel("openai", "gpt-4o");
    const tokens = { prompt_tokens: 1000, completion_tokens: 500 };
    const expectedCost = calculateCostFromTokens(tokens, pricing);

    const res1 = await reserveBudgetSlot({
      settings: { dailyBudgetUsd: 1.0, sessionBudgetUsd: 0.02, verificationReservePct: 0 },
      apiKey: "k-dedup",
      sessionId: "dedup-sess",
      estimatedCostUsd: 0.01,
    });
    expect(res1.allowed).toBe(true);
    reconcileBudgetSlot(res1.reservationId, expectedCost, { recordSpend: true });
    await saveRequestUsage({
      provider: "openai",
      model: "gpt-4o",
      connectionId: "c1",
      apiKey: "k-dedup",
      sessionId: "dedup-sess",
      budgetReservationId: res1.reservationId,
      tokens,
      timestamp: new Date().toISOString(),
    });

    let snap = getAtomicBudgetSnapshot();
    expect(snap.globalSpentUsd).toBeCloseTo(expectedCost, 8);
    expect(snap.byApiKeySpent["k-dedup"]).toBeCloseTo(expectedCost, 8);
    expect(snap.bySessionSpent["dedup-sess"]).toBeCloseTo(expectedCost, 8);

    const res2 = await reserveBudgetSlot({
      settings: { dailyBudgetUsd: 1.0, sessionBudgetUsd: 0.02, verificationReservePct: 0 },
      apiKey: "k-dedup",
      sessionId: "dedup-sess-2",
      estimatedCostUsd: 0.01,
    });
    expect(res2.allowed).toBe(true);
    await saveRequestUsage({
      provider: "openai",
      model: "gpt-4o",
      connectionId: "c1",
      apiKey: "k-dedup",
      sessionId: "dedup-sess-2",
      budgetReservationId: res2.reservationId,
      tokens,
      timestamp: new Date().toISOString(),
    });
    reconcileBudgetSlot(res2.reservationId, expectedCost, { recordSpend: true });

    snap = getAtomicBudgetSnapshot();
    expect(snap.globalSpentUsd).toBeCloseTo(expectedCost * 2, 8);
    expect(snap.bySessionSpent["dedup-sess-2"]).toBeCloseTo(expectedCost, 8);

    const noSessBlocked = await reserveBudgetSlot({
      settings: { sessionBudgetUsd: 0.005, verificationReservePct: 0 },
      apiKey: "k-nos",
      sessionId: null,
      estimatedCostUsd: 0.01,
    });
    expect(noSessBlocked.allowed).toBe(false);
    expect(noSessBlocked.layer).toBe("session");

    let sseMode = "claude";
    const handleChatCoreMock = vi.fn(async () => {
      const encoder = new TextEncoder();
      const events = sseMode === "claude"
        ? [
            'data: {"type":"message_start","message":{"usage":{"input_tokens":1000,"output_tokens":1}}}\n\n',
            'data: {"type":"message_delta","usage":{"output_tokens":500}}\n\n',
            'data: {"type":"message_stop"}\n\n',
          ]
        : [
            'data: {"type":"response.completed","response":{"usage":{"input_tokens":1000,"output_tokens":200,"output_tokens_details":{"reasoning_tokens":300}}}}\n\n',
            'data: [DONE]\n\n',
          ];
      const stream = new ReadableStream({
        start(controller) {
          for (const chunk of events) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      });
      return {
        success: true,
        response: new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
      };
    });

    vi.resetModules();
    mockChatDeps({
      settings: {
        requireApiKey: false,
        dailyBudgetUsd: 1.0,
        verificationReservePct: 0,
        runawayRpmLimit: 0,
        runawayErrorRepeatLimit: 0,
      },
      handleChatCoreImpl: handleChatCoreMock,
    });
    const { ensureBudgetHydrated: rehydrate, getAtomicBudgetSnapshot: getSnap2 } = await import("@/lib/budget/atomicBudget.js");
    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    await rehydrate();

    const claudeRes = await handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-4o", max_tokens: 1000, stream: true, messages: [{ role: "user", content: "hi" }] }),
      })
    );
    await claudeRes.text();
    const afterClaude = getSnap2().globalSpentUsd;
    expect(afterClaude).toBeGreaterThan(0.007);

    sseMode = "responses";
    const respRes = await handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-4o", max_tokens: 1000, stream: true, messages: [{ role: "user", content: "hi" }] }),
      })
    );
    await respRes.text();
    const afterResponses = getSnap2().globalSpentUsd;
    expect(afterResponses - afterClaude).toBeGreaterThan(0.008);
  });

  it("keeps single reservation identity across onBeforeRetry, releases holds on usage sync and stream error, guards late cross-day sessions, and prunes closed settlements", async () => {
    let seenRawIds = [];
    let retryAllowed = true;
    const handleChatCoreMock = vi.fn(async ({ clientRawRequest, onBeforeRetry }) => {
      seenRawIds.push(clientRawRequest?.budgetReservationId || null);
      const gate = await onBeforeRetry();
      expect(gate.allowed).toBe(retryAllowed);
      if (retryAllowed) {
        expect(gate.reservationId).toBe(clientRawRequest.budgetReservationId);
      }
      return {
        success: true,
        response: Response.json({ ok: true, usage: { prompt_tokens: 100, completion_tokens: 50 } }),
      };
    });

    mockChatDeps({
      settings: {
        requireApiKey: false,
        dailyBudgetUsd: 0.5,
        sessionBudgetUsd: 0.2,
        verificationReservePct: 0,
        runawayRpmLimit: 0,
        runawayErrorRepeatLimit: 0,
      },
      handleChatCoreImpl: handleChatCoreMock,
    });

    const {
      ensureBudgetHydrated,
      getAtomicBudgetSnapshot,
      reserveBudgetSlot,
      reconcileBudgetSlot,
      syncUsageToBudgetLedger,
      pruneClosedBudgetRecords,
    } = await import("@/lib/budget/atomicBudget.js");
    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    await ensureBudgetHydrated();

    const retryRes = await handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-9r-session-id": "retry-sess-1" },
        body: JSON.stringify({ model: "openai/gpt-4o", max_tokens: 1000, messages: [{ role: "user", content: "hi" }] }),
      })
    );
    expect(retryRes.status).toBe(200);
    expect(seenRawIds).toHaveLength(1);
    expect(seenRawIds[0]).toBeTruthy();
    expect(getAtomicBudgetSnapshot().activeReservations).toBe(0);

    const zeroHold = await reserveBudgetSlot({
      settings: { dailyBudgetUsd: 0.5, sessionBudgetUsd: 0.2, verificationReservePct: 0 },
      apiKey: "k-zero",
      sessionId: "zero-sync-sess",
      estimatedCostUsd: 0.05,
    });
    expect(zeroHold.allowed).toBe(true);
    syncUsageToBudgetLedger({
      adapter: global._dbAdapter.instance,
      apiKey: "k-zero",
      sessionId: "zero-sync-sess",
      budgetReservationId: zeroHold.reservationId,
      costUsd: 0,
    });
    expect(getAtomicBudgetSnapshot().activeReservations).toBe(0);
    expect(getAtomicBudgetSnapshot().pendingGlobalUsd).toBe(0);

    const d1 = "2026-11-28";
    const d2 = new Date().toISOString().slice(0, 10);
    const lateHold = await reserveBudgetSlot({
      settings: { dailyBudgetUsd: 0.5, sessionBudgetUsd: 0.2, verificationReservePct: 0 },
      apiKey: "k-late",
      sessionId: "cross-day-sess",
      estimatedCostUsd: 0.04,
    });
    global._dbAdapter.instance.run(`UPDATE atomic_budget_reservations SET dateKey = ? WHERE id = ?`, [d1, lateHold.reservationId]);
    syncUsageToBudgetLedger({
      adapter: global._dbAdapter.instance,
      dateKey: d2,
      apiKey: "k-late",
      sessionId: "cross-day-sess",
      costUsd: 0.07,
    });
    syncUsageToBudgetLedger({
      adapter: global._dbAdapter.instance,
      dateKey: d1,
      apiKey: "k-late",
      sessionId: "cross-day-sess",
      budgetReservationId: lateHold.reservationId,
      costUsd: 0.03,
    });
    const kvAfterLate = global._dbAdapter.instance.get(
      `SELECT value FROM kv WHERE scope = 'atomic_budget_sessions' AND key = 'cross-day-sess'`
    );
    expect(JSON.parse(kvAfterLate.value)).toEqual({ date: d2, costUsd: 0.07 });
    expect(getAtomicBudgetSnapshot().date).toBe(d2);

    const unsyncedHold = await reserveBudgetSlot({
      settings: { dailyBudgetUsd: 0.5, verificationReservePct: 0 },
      apiKey: "k-ret",
      estimatedCostUsd: 0.01,
    });
    reconcileBudgetSlot(unsyncedHold.reservationId, 0.01, { recordSpend: true });
    global._dbAdapter.instance.run(
      `UPDATE atomic_budget_settled SET createdAt = ? WHERE reservationId = ?`,
      [Date.now() - 10 * 86400000, zeroHold.reservationId]
    );
    global._dbAdapter.instance.run(
      `UPDATE atomic_budget_settled SET createdAt = ? WHERE reservationId = ?`,
      [Date.now() - 10 * 86400000, unsyncedHold.reservationId]
    );
    const pruned = pruneClosedBudgetRecords(7 * 86400000, Date.now());
    expect(pruned.deletedSettled).toBeGreaterThanOrEqual(1);
    expect(
      global._dbAdapter.instance.get(`SELECT reservationId FROM atomic_budget_settled WHERE reservationId = ?`, [zeroHold.reservationId])
    ).toBeUndefined();
    expect(
      global._dbAdapter.instance.get(`SELECT reservationId FROM atomic_budget_settled WHERE reservationId = ?`, [unsyncedHold.reservationId])
    ).toBeDefined();

    vi.resetModules();
    const errCoreMock = vi.fn(async () => ({
      success: true,
      response: new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error("upstream_stream_reset"));
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      ),
    }));
    mockChatDeps({
      settings: {
        requireApiKey: false,
        dailyBudgetUsd: 0.5,
        verificationReservePct: 0,
        runawayRpmLimit: 0,
        runawayErrorRepeatLimit: 0,
      },
      handleChatCoreImpl: errCoreMock,
    });
    const budgetMod2 = await import("@/lib/budget/atomicBudget.js");
    const chatMod2 = await import("../../src/sse/handlers/chat.js");
    await budgetMod2.ensureBudgetHydrated();
    const errRes = await chatMod2.handleChat(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-4o", max_tokens: 1000, stream: true, messages: [{ role: "user", content: "hi" }] }),
      })
    );
    await expect(errRes.text()).rejects.toThrow("upstream_stream_reset");
    expect(budgetMod2.getAtomicBudgetSnapshot().activeReservations).toBe(0);
  });
});
