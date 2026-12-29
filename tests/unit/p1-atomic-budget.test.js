import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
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

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-p1-4-"));
  process.env.DATA_DIR = path.join(tempDir, "data");
  resetAllSingletons();
  vi.resetModules();
});

afterEach(() => {
  vi.doUnmock("@/lib/db/repos/pricingRepo.js");
  resetAllSingletons();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  vi.restoreAllMocks();
});

describe("settingsRepo P1-4 defaults", () => {
  it("includes perKeyDailyBudgetUsd, sessionBudgetUsd, verificationReservePct, and runaway defaults", async () => {
    const { getSettings } = await import("@/lib/db/repos/settingsRepo.js");
    const settings = await getSettings();
    expect(settings.perKeyDailyBudgetUsd).toBe(0);
    expect(settings.sessionBudgetUsd).toBe(0);
    expect(settings.verificationReservePct).toBe(0.15);
    expect(settings.runawayRpmLimit).toBe(60);
    expect(settings.runawayErrorRepeatLimit).toBe(4);
    expect(settings.runawayFallbackCombo).toBe("");
  });
});

describe("atomicBudget 4-layer ledger and SQLite sync", () => {
  it("hydrates from usageDaily and updates immediately on saveRequestUsage without 5s blind spot", async () => {
    vi.doMock("@/lib/db/repos/pricingRepo.js", () => ({
      getPricingForModel: async () => ({ input: 1000, output: 1000 }),
    }));
    const { getAdapter } = await import("@/lib/db/driver.js");
    const { saveRequestUsage } = await import("@/lib/db/repos/usageRepo.js");
    const { ensureBudgetHydrated, getAtomicBudgetSnapshot } = await import("@/lib/budget/atomicBudget.js");
    const db = await getAdapter();
    const keyId = "tenant-alpha";

    const d = new Date();
    const todayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    db.run(
      `INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`,
      [
        todayKey,
        JSON.stringify({
          requests: 1,
          cost: 2.0,
          byApiKey: {
            [`${keyId}|gpt-4o|openai`]: { requests: 1, cost: 2.0, apiKey: keyId },
          },
        }),
      ]
    );

    await ensureBudgetHydrated();
    let snap = getAtomicBudgetSnapshot();
    expect(snap.globalSpentUsd).toBeCloseTo(2.0);
    expect(snap.byApiKeySpent[keyId]).toBeCloseTo(2.0);

    await saveRequestUsage({
      provider: "openai",
      model: "gpt-4o",
      connectionId: "conn-1",
      apiKey: keyId,
      tokens: { prompt_tokens: 1000, completion_tokens: 1000 },
      timestamp: new Date().toISOString(),
    });

    snap = getAtomicBudgetSnapshot();
    expect(snap.globalSpentUsd).toBeGreaterThan(2.0);
    expect(snap.byApiKeySpent[keyId]).toBeGreaterThan(2.0);
  });

  it("enforces global daily, per-key daily, per-session, and 15% verification reserve", async () => {
    const {
      reserveBudgetSlot,
      reconcileBudgetSlot,
    } = await import("@/lib/budget/atomicBudget.js");

    const settings = {
      dailyBudgetUsd: 10,
      perKeyDailyBudgetUsd: 5,
      sessionBudgetUsd: 2,
      verificationReservePct: 0.15,
    };
    const k1 = "tenant-1";
    const k2 = "tenant-2";

    const r1 = await reserveBudgetSlot({
      settings,
      apiKey: k1,
      sessionId: "sess-1",
      estimatedCostUsd: 1.7,
    });
    expect(r1.allowed).toBe(true);
    reconcileBudgetSlot(r1.reservationId, 1.7);

    const blockedNonVerify = await reserveBudgetSlot({
      settings,
      apiKey: k1,
      sessionId: "sess-1",
      estimatedCostUsd: 0.1,
    });
    expect(blockedNonVerify.allowed).toBe(false);
    expect(blockedNonVerify.layer).toBe("session");

    const allowedVerifyPhase = await reserveBudgetSlot({
      settings,
      apiKey: k1,
      sessionId: "sess-1",
      headers: { "x-9r-phase": "verify" },
      estimatedCostUsd: 0.25,
    });
    expect(allowedVerifyPhase.allowed).toBe(true);
    expect(allowedVerifyPhase.isVerify).toBe(true);
    reconcileBudgetSlot(allowedVerifyPhase.reservationId, 0.25);

    const blockedRaisedHeader = await reserveBudgetSlot({
      settings: { ...settings, sessionBudgetUsd: 1 },
      apiKey: k2,
      sessionId: "sess-2",
      headers: { "x-9r-session-budget-usd": "4", "x-9r-verify": "1" },
      estimatedCostUsd: 3.5,
    });
    expect(blockedRaisedHeader.allowed).toBe(false);
    expect(blockedRaisedHeader.layer).toBe("session");

    const blockedLowerHeader = await reserveBudgetSlot({
      settings,
      apiKey: k2,
      sessionId: "sess-2",
      headers: { "x-9r-session-budget-usd": "0.5", "x-9r-verify": "1" },
      estimatedCostUsd: 0.6,
    });
    expect(blockedLowerHeader.allowed).toBe(false);
    expect(blockedLowerHeader.layer).toBe("session");
  });

  it("prevents concurrent bursts from slipping past budget via synchronous RAM reservation", async () => {
    const { reserveBudgetSlot, reconcileBudgetSlot, getAtomicBudgetSnapshot } = await import("@/lib/budget/atomicBudget.js");

    const settings = {
      dailyBudgetUsd: 1.0,
      verificationReservePct: 0,
    };
    const burstKey = "tenant-burst";

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        reserveBudgetSlot({ settings, apiKey: burstKey, estimatedCostUsd: 0.3 })
      )
    );

    const allowed = results.filter((r) => r.allowed);
    const blocked = results.filter((r) => !r.allowed);

    expect(allowed).toHaveLength(3);
    expect(blocked).toHaveLength(2);
    expect(getAtomicBudgetSnapshot().pendingGlobalUsd).toBeCloseTo(0.9);

    for (const r of allowed) {
      reconcileBudgetSlot(r.reservationId, 0.2);
    }
    const snap = getAtomicBudgetSnapshot();
    expect(snap.pendingGlobalUsd).toBeCloseTo(0);
    expect(snap.globalSpentUsd).toBeCloseTo(0.6);
  });

  it("persists sessionId spend to SQLite kv via saveUsageStats/syncUsageToBudgetLedger and enforces sessionBudgetUsd after re-hydration", { timeout: 15000 }, async () => {
    vi.doMock("@/lib/db/repos/pricingRepo.js", () => ({
      getPricingForModel: async () => ({ input: 1000, output: 1000 }),
    }));
    const { getAdapter } = await import("@/lib/db/driver.js");
    const { saveUsageStats } = await import("../../open-sse/handlers/chatCore/requestDetail.js");
    const { ensureBudgetHydrated, invalidateAtomicBudget, reserveBudgetSlot } = await import("@/lib/budget/atomicBudget.js");

    const sessKey = "tenant-sess";
    await ensureBudgetHydrated();
    saveUsageStats({
      provider: "openai",
      model: "gpt-4o",
      connectionId: "conn-sess",
      apiKey: sessKey,
      clientRawRequest: { sessionId: "sess-persist-1", endpoint: "/v1/chat/completions", headers: {} },
      tokens: { prompt_tokens: 1000, completion_tokens: 1000 },
      silent: true,
    });

    await new Promise((r) => setTimeout(r, 50));

    const db = await getAdapter();
    const row = db.get(`SELECT value FROM kv WHERE scope = 'atomic_budget_sessions' AND key = ?`, ["sess-persist-1"]);
    expect(row).toBeTruthy();
    const parsed = JSON.parse(row.value);
    expect(parsed.costUsd).toBeGreaterThan(0);

    invalidateAtomicBudget();
    await ensureBudgetHydrated();
    const blocked = await reserveBudgetSlot({
      settings: { sessionBudgetUsd: parsed.costUsd, verificationReservePct: 0 },
      apiKey: sessKey,
      sessionId: "sess-persist-1",
      estimatedCostUsd: 0.002,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.layer).toBe("session");
  });

  it("enforces hard budget reservation atomically across concurrent OS processes (--3proc boundary)", async () => {
    const { ensureBudgetHydrated, getAtomicBudgetSnapshot } = await import("@/lib/budget/atomicBudget.js");
    await ensureBudgetHydrated();

    const barrierPath = path.join(tempDir, "go.barrier");
    const srcBaseUrl = new URL("./src/", `file://${repoRoot}/`).href;
    const loaderCode = `export async function resolve(specifier, ctx, next) { if (specifier.startsWith("@/")) { return next(new URL(specifier.slice(2), ${JSON.stringify(srcBaseUrl)}).href, ctx); } return next(specifier, ctx); }`;
    const loaderUrl = `data:text/javascript,${encodeURIComponent(loaderCode)}`;
    const childScript = `
      import fs from "node:fs";
      import { register } from "node:module";
      register(${JSON.stringify(loaderUrl)});
      const { reserveBudgetSlot } = await import("./src/lib/budget/atomicBudget.js");
      const barrier = ${JSON.stringify(barrierPath)};
      while (!fs.existsSync(barrier)) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const res = await reserveBudgetSlot({
        settings: { dailyBudgetUsd: 1.0, sessionBudgetUsd: 1.0, verificationReservePct: 0 },
        apiKey: "mp-key",
        sessionId: "mp-sess",
        estimatedCostUsd: 0.3,
      });
      console.log(JSON.stringify({ allowed: res.allowed, reservationId: res.reservationId || null }));
    `;

    const children = Array.from({ length: 6 }, () =>
      new Promise((resolve, reject) => {
        const proc = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
          cwd: repoRoot,
          env: { ...process.env, DATA_DIR: process.env.DATA_DIR },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", (chunk) => { stdout += chunk; });
        proc.stderr.on("data", (chunk) => { stderr += chunk; });
        proc.on("error", reject);
        proc.on("close", (code) => {
          resolve({ code, stdout, stderr });
        });
      })
    );

    await new Promise((r) => setTimeout(r, 150));
    fs.writeFileSync(barrierPath, "go");

    const results = await Promise.all(children);
    for (const r of results) {
      expect(r.code, r.stderr).toBe(0);
    }

    const parsed = results.map((r) => {
      const jsonLine = r.stdout
        .trim()
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("{"))
        .pop();
      return JSON.parse(jsonLine);
    });

    const allowed = parsed.filter((r) => r.allowed);
    const blocked = parsed.filter((r) => !r.allowed);
    expect(allowed).toHaveLength(3);
    expect(blocked).toHaveLength(3);

    const snap = getAtomicBudgetSnapshot();
    expect(snap.pendingGlobalUsd).toBeCloseTo(0.9);
    expect(snap.activeReservations).toBe(3);
  });
});

describe("runaway kill-switch", () => {
  it("trips on RPM limit, repeated tool error signature, and cost velocity, emitting alert events", async () => {
    const {
      checkRunawayGuard,
      recordToolErrorSignature,
      budgetAlertEmitter,
      syncUsageToBudgetLedger,
      ensureBudgetHydrated,
    } = await import("@/lib/budget/atomicBudget.js");

    const alerts = [];
    budgetAlertEmitter.on("alert", (e) => alerts.push(e));

    const settings = {
      runawayRpmLimit: 3,
      runawayErrorRepeatLimit: 4,
    };
    const kRpm = "tenant-rpm";
    const kVel = "tenant-vel";

    const baseNow = Date.now();
    expect(checkRunawayGuard({ settings, apiKey: kRpm, sessionId: "s-rpm", now: baseNow }).tripped).toBe(false);
    expect(checkRunawayGuard({ settings, apiKey: kRpm, sessionId: "s-rpm", now: baseNow + 10 }).tripped).toBe(false);
    expect(checkRunawayGuard({ settings, apiKey: kRpm, sessionId: "s-rpm", now: baseNow + 20 }).tripped).toBe(false);
    const rpmTrip = checkRunawayGuard({ settings, apiKey: kRpm, sessionId: "s-rpm", now: baseNow + 30 });
    expect(rpmTrip.tripped).toBe(true);
    expect(rpmTrip.reason).toBe("runaway_rpm_exceeded");

    for (let i = 0; i < 3; i++) {
      expect(recordToolErrorSignature("s-err", "ENOENT: missing file", 4).tripped).toBe(false);
    }
    const errTrip = recordToolErrorSignature("s-err", "ENOENT: missing file", 4);
    expect(errTrip.tripped).toBe(true);
    expect(errTrip.reason).toBe("runaway_tool_error_loop");

    await ensureBudgetHydrated();
    syncUsageToBudgetLedger({ apiKey: kVel, sessionId: "s-vel", costUsd: 12 });
    const velTrip = checkRunawayGuard({
      settings: { runawayRpmLimit: 0, runawayCostVelocityUsdPerMin: 10 },
      apiKey: kVel,
      sessionId: "s-vel",
    });
    expect(velTrip.tripped).toBe(true);
    expect(velTrip.reason).toBe("runaway_cost_velocity");
    expect(alerts.length).toBeGreaterThanOrEqual(3);
  });

  it("expires trippedScopes after TTL and clears trippedScopes on resetToolErrorSignature", async () => {
    const {
      checkRunawayGuard,
      recordToolErrorSignature,
      resetToolErrorSignature,
    } = await import("@/lib/budget/atomicBudget.js");

    const baseNow = 1_700_000_000_000;
    const settings = { runawayRpmLimit: 0, runawayErrorRepeatLimit: 2 };

    expect(recordToolErrorSignature("s-ttl", "ENOENT", 2, baseNow).tripped).toBe(false);
    expect(recordToolErrorSignature("s-ttl", "ENOENT", 2, baseNow + 100).tripped).toBe(true);

    expect(checkRunawayGuard({ settings, sessionId: "s-ttl", now: baseNow + 60_000 }).tripped).toBe(true);
    expect(checkRunawayGuard({ settings, sessionId: "s-ttl", now: baseNow + 100 + 5 * 60 * 1000 }).tripped).toBe(false);

    expect(recordToolErrorSignature("s-reset", "ECONNREFUSED", 2, baseNow).tripped).toBe(false);
    expect(recordToolErrorSignature("s-reset", "ECONNREFUSED", 2, baseNow).tripped).toBe(true);
    expect(checkRunawayGuard({ settings, sessionId: "s-reset", now: baseNow + 1000 }).tripped).toBe(true);

    resetToolErrorSignature("s-reset");
    expect(checkRunawayGuard({ settings, sessionId: "s-reset", now: baseNow + 1000 }).tripped).toBe(false);
  });
});

describe("chat.js integration with atomicBudget", () => {
  it("blocks non-verify at 85% reserve, allows verify into reserve, and reroutes runaway to runawayFallbackCombo", async () => {
    const getSettingsMock = vi.fn(async () => ({
      requireApiKey: false,
      dailyBudgetUsd: 1.0,
      verificationReservePct: 0.15,
      dailyBudgetFallbackCombo: "",
      runawayRpmLimit: 2,
      runawayErrorRepeatLimit: 4,
      runawayFallbackCombo: "safe-fallback",
      comboStrategy: "fallback",
      comboStrategies: {},
      comboStickyRoundRobinLimit: 1,
      capacityAdapter: {},
    }));
    const handleComboChatMock = vi.fn(async ({ comboName }) => Response.json({ reroutedTo: comboName }, { status: 200 }));
    const handleChatCoreMock = vi.fn(async () => ({
      success: true,
      response: Response.json({ ok: true }, { status: 200 }),
    }));

    vi.doMock("open-sse/index.js", () => ({}));
    vi.doMock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: handleChatCoreMock }));
    vi.doMock("@/lib/localDb", () => ({ getSettings: getSettingsMock }));
    vi.doMock("../../src/sse/services/tokenRefresh.js", () => ({
      checkAndRefreshToken: async (_p, c) => c,
      updateProviderCredentials: vi.fn(),
    }));
    vi.doMock("../../src/sse/services/auth.js", () => ({
      getProviderCredentials: vi.fn(async () => ({ connectionId: "c1", connectionName: "c1" })),
      markAccountUnavailable: vi.fn(),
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
      getModelInfo: async () => ({ provider: "openai", model: "gpt-4o" }),
      getComboModels: async (name) => (name === "safe-fallback" ? ["openai/gpt-4o-mini"] : null),
    }));
    vi.doMock("open-sse/services/combo.js", () => ({
      handleComboChat: handleComboChatMock,
      handleFusionChat: vi.fn(),
      detectRequiredCapabilities: () => new Set(),
    }));
    vi.doMock("open-sse/services/capacityAdapter.js", () => ({
      augmentModelsWithCapacityAdapter: (m) => m,
      withCapacityAdapterStripping: (fn) => fn,
      getActiveAdapterStrategy: () => "fallback",
    }));
    vi.doMock("open-sse/utils/bypassHandler.js", () => ({
      handleBypassRequest: () => null,
    }));

    const { ensureBudgetHydrated, syncUsageToBudgetLedger } = await import("@/lib/budget/atomicBudget.js");
    const { handleChat } = await import("../../src/sse/handlers/chat.js");

    await ensureBudgetHydrated();
    const localKey = "local-no-key";
    syncUsageToBudgetLedger({ apiKey: localKey, costUsd: 0.9 });

    const makeChatReq = (headers = {}) =>
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-session-id": "test-runaway-sess", ...headers },
        body: JSON.stringify({
          model: "openai/gpt-4o",
          max_tokens: 100,
          messages: [{ role: "user", content: "hi" }],
        }),
      });

    const res429 = await handleChat(makeChatReq());
    expect(res429.status).toBe(429);

    const resVerify = await handleChat(makeChatReq({ "x-9r-phase": "verify" }));
    expect(resVerify.status).toBe(200);

    const resRunawayReroute = await handleChat(makeChatReq({ "x-9r-phase": "verify" }));
    expect(resRunawayReroute.status).toBe(200);
    const rerouteBody = await resRunawayReroute.json();
    expect(rerouteBody).toEqual({ reroutedTo: "safe-fallback" });
  });

  it("reserves default estimatedCostUsd in chat.js for concurrent burst requests", async () => {
    const getSettingsMock = vi.fn(async () => ({
      requireApiKey: false,
      dailyBudgetUsd: 0.005,
      verificationReservePct: 0,
      dailyBudgetFallbackCombo: "",
      runawayRpmLimit: 0,
      runawayErrorRepeatLimit: 0,
      comboStrategy: "fallback",
      comboStrategies: {},
      comboStickyRoundRobinLimit: 1,
      capacityAdapter: {},
    }));
    const handleChatCoreMock = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return {
        success: true,
        response: Response.json({ ok: true }, { status: 200 }),
      };
    });

    vi.doMock("open-sse/index.js", () => ({}));
    vi.doMock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: handleChatCoreMock }));
    vi.doMock("@/lib/localDb", () => ({ getSettings: getSettingsMock }));
    vi.doMock("../../src/sse/services/tokenRefresh.js", () => ({
      checkAndRefreshToken: async (_p, c) => c,
      updateProviderCredentials: vi.fn(),
    }));
    vi.doMock("../../src/sse/services/auth.js", () => ({
      getProviderCredentials: vi.fn(async () => ({ connectionId: "c1", connectionName: "c1" })),
      markAccountUnavailable: vi.fn(),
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
      getModelInfo: async () => ({ provider: "openai", model: "gpt-4o" }),
      getComboModels: async () => null,
    }));
    vi.doMock("open-sse/services/combo.js", () => ({
      handleComboChat: vi.fn(),
      handleFusionChat: vi.fn(),
      detectRequiredCapabilities: () => new Set(),
    }));
    vi.doMock("open-sse/services/capacityAdapter.js", () => ({
      augmentModelsWithCapacityAdapter: (m) => m,
      withCapacityAdapterStripping: (fn) => fn,
      getActiveAdapterStrategy: () => "fallback",
    }));
    vi.doMock("open-sse/utils/bypassHandler.js", () => ({
      handleBypassRequest: () => null,
    }));

    const { ensureBudgetHydrated } = await import("@/lib/budget/atomicBudget.js");
    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    await ensureBudgetHydrated();

    const makeReq = () =>
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-session-id": "burst-sess" },
        body: JSON.stringify({ model: "openai/gpt-4o", max_tokens: 120, messages: [{ role: "user", content: "hi" }] }),
      });

    const responses = await Promise.all([
      handleChat(makeReq()),
      handleChat(makeReq()),
      handleChat(makeReq()),
      handleChat(makeReq()),
    ]);

    const okCount = responses.filter((r) => r.status === 200).length;
    const blockedCount = responses.filter((r) => r.status === 429).length;
    expect(okCount).toBe(2);
    expect(blockedCount).toBe(2);
  });
});
