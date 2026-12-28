import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
const originalConnectTimeoutEnv = process.env.UPSTREAM_CONNECT_TIMEOUT_MS;
let tempDir;

function resetDbSingletons() {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  delete globalThis._9routerSettingsCache;
  delete globalThis._9routerNodesCache;
  delete global._connectionMapCache;
  delete global._apiKeyMapCache;
  delete global._todayCostCache;
  delete global._usagePruneCounter;
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-p1-"));
  process.env.DATA_DIR = path.join(tempDir, "data");
  delete process.env.UPSTREAM_CONNECT_TIMEOUT_MS;
  resetDbSingletons();
  vi.resetModules();
});

afterEach(() => {
  resetDbSingletons();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  if (originalConnectTimeoutEnv === undefined) delete process.env.UPSTREAM_CONNECT_TIMEOUT_MS;
  else process.env.UPSTREAM_CONNECT_TIMEOUT_MS = originalConnectTimeoutEnv;
  vi.restoreAllMocks();
});

describe("kvStore.pruneExpiredAndCap", () => {
  it("deletes expired rows, malformed JSON rows, and enforces maxKeep cap", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const { makeKv } = await import("@/lib/db/helpers/kvStore.js");
    const db = await getAdapter();
    const kv = makeKv("test_sig");
    const now = Date.now();

    await kv.set("expired", { signature: "s1", createdAt: now - 5000, expiresAt: now - 1000 });
    await kv.set("valid_old", { signature: "s2", createdAt: now - 4000, expiresAt: now + 60000 });
    await kv.set("valid_mid", { signature: "s3", createdAt: now - 3000, expiresAt: now + 60000 });
    await kv.set("valid_new", { signature: "s4", createdAt: now - 1000, expiresAt: now + 60000 });
    db.run(`INSERT INTO kv(scope, key, value) VALUES(?, ?, ?)`, ["test_sig", "malformed", "{bad-json"]);

    await kv.pruneExpiredAndCap(now, 2);

    const remaining = await kv.getAll();
    expect(Object.keys(remaining).sort()).toEqual(["valid_mid", "valid_new"]);
  });
});

describe("thinking replay store limits and persistence", () => {
  it("keeps limits finite and positive, round-trips, deletes on null, hides expired rows, and never stores plaintext", async () => {
    const { THINKING_LIMITS } = await import("../../open-sse/config/runtimeConfig.js");
    for (const value of Object.values(THINKING_LIMITS)) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThan(0);
    }

    const { getAdapter } = await import("@/lib/db/driver.js");
    const { readThinking, writeThinking } = await import("@/lib/db/repos/thinkingRepo.js");
    const db = await getAdapter();
    const plain = "PLAIN_THINKING_MARKER_7431";

    expect(writeThinking([{ kind: "gemini", id: "call_t", value: { text: plain } }])).toBe(true);
    expect(readThinking("gemini", "call_t")).toEqual({ text: plain });
    const stored = db.get("SELECT payload FROM thinkingCache", []);
    expect(stored.payload.includes(plain)).toBe(false);

    expect(writeThinking([{ kind: "gemini", id: "call_t", value: null }])).toBe(true);
    expect(readThinking("gemini", "call_t")).toBeNull();

    expect(writeThinking([{ kind: "gemini", id: "call_e", value: { text: plain } }])).toBe(true);
    db.run("UPDATE thinkingCache SET expiresAt = ?", [Date.now() - 1000]);
    expect(readThinking("gemini", "call_e")).toBeNull();
  });
});

describe("usageRepo retention and today cost helper", () => {
  it("pruneUsageHistory deletes old history rows while preserving usageDaily and lifetime counter", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const { pruneUsageHistory } = await import("@/lib/db/repos/usageRepo.js");
    const db = await getAdapter();

    const oldIso = new Date(Date.now() - 20 * 86400000).toISOString();
    const recentIso = new Date(Date.now() - 2 * 86400000).toISOString();

    db.run(
      `INSERT INTO usageHistory(timestamp, provider, model, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [oldIso, "openai", "gpt-4o", 10, 5, 0.01, "ok", "{}", "{}"]
    );
    db.run(
      `INSERT INTO usageHistory(timestamp, provider, model, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [recentIso, "openai", "gpt-4o", 20, 10, 0.02, "ok", "{}", "{}"]
    );
    db.run(
      `INSERT INTO usageDaily(dateKey, data) VALUES(?, ?)`,
      ["2020-01-01", JSON.stringify({ requests: 5, cost: 1.25 })]
    );
    db.run(
      `INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', '42') ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    );

    const deleted = await pruneUsageHistory(14);
    expect(deleted).toBe(1);

    const histRows = db.all(`SELECT timestamp FROM usageHistory`);
    expect(histRows).toHaveLength(1);
    expect(histRows[0].timestamp).toBe(recentIso);

    const dailyRows = db.all(`SELECT dateKey FROM usageDaily WHERE dateKey = '2020-01-01'`);
    expect(dailyRows).toHaveLength(1);

    const lifetime = db.get(`SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'`);
    expect(lifetime.value).toBe("42");
  });

  it("keeps old usage of keys with a limit so the limit keeps counting it", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const { pruneUsageHistory } = await import("@/lib/db/repos/usageRepo.js");
    const { createApiKey, getApiKeyPeriodUsage } = await import("@/lib/db/repos/apiKeysRepo.js");
    const db = await getAdapter();
    const limited = await createApiKey("limited", "machine-1", { limit: { type: "usd", value: 5, reset: "never" } });
    const unlimited = await createApiKey("unlimited", "machine-1");
    const oldIso = new Date(Date.now() - 20 * 86400000).toISOString();
    for (const { key } of [limited, unlimited]) {
      db.run(
        `INSERT INTO usageHistory(timestamp, provider, model, apiKey, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [oldIso, "openai", "gpt-4o", key, 10, 5, 6, "ok", "{}", "{}"]
      );
    }

    await pruneUsageHistory(14);
    expect(await getApiKeyPeriodUsage(limited.key, "never")).toEqual({ cost: 6, tokens: 15 });
    expect(await getApiKeyPeriodUsage(unlimited.key, "never")).toEqual({ cost: 0, tokens: 0 });
  });

  it("getTodayCostSummaryCached aggregates today usageDaily and caches for 5s", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const { saveRequestUsage, getTodayCostSummaryCached } = await import("@/lib/db/repos/usageRepo.js");
    const db = await getAdapter();

    const d = new Date();
    const todayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    db.run(
      `INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`,
      [
        todayKey,
        JSON.stringify({
          requests: 2,
          promptTokens: 100,
          completionTokens: 50,
          cost: 1.75,
          byApiKey: {
            "k1|gpt-4o|openai": { requests: 1, promptTokens: 60, completionTokens: 30, cost: 1.0, apiKey: "k1" },
            "k1|gpt-4o-mini|openai": { requests: 1, promptTokens: 40, completionTokens: 20, cost: 0.75, apiKey: "k1" },
          },
        }),
      ]
    );

    const getSpy = vi.spyOn(db, "get");
    const s1 = await getTodayCostSummaryCached();
    expect(s1.date).toBe(todayKey);
    expect(s1.totalCostUsd).toBeCloseTo(1.75);
    expect(s1.totalTokens).toBe(150);
    expect(s1.byApiKey.k1.costUsd).toBeCloseTo(1.75);
    expect(s1.byApiKey.k1.tokens).toBe(150);
    expect(getSpy).toHaveBeenCalledTimes(1);

    const s2 = await getTodayCostSummaryCached();
    expect(s2.totalCostUsd).toBeCloseTo(1.75);
    expect(getSpy).toHaveBeenCalledTimes(1);

    await saveRequestUsage({
      provider: "openai",
      model: "gpt-4o",
      connectionId: "conn-1",
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      timestamp: new Date().toISOString(),
    });
    getSpy.mockClear();
    const s3 = await getTodayCostSummaryCached();
    expect(s3.date).toBe(todayKey);
    expect(s3.totalTokens).toBe(165);
    expect(getSpy).toHaveBeenCalledTimes(1);
  });

  it("getUsageTotals aggregates usageDaily and falls back to _meta.totalRequestsLifetime", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const { getUsageTotals } = await import("@/lib/db/repos/usageRepo.js");
    const db = await getAdapter();

    db.run(
      `INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', '77') ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    );
    const metaOnly = await getUsageTotals();
    expect(metaOnly.totalRequests).toBe(77);
    expect(metaOnly.totalCost).toBe(0);

    db.run(
      `INSERT INTO usageDaily(dateKey, data) VALUES(?, ?)`,
      ["2026-11-27", JSON.stringify({ requests: 3, promptTokens: 100, completionTokens: 50, cachedTokens: 10, cost: 0.5 })]
    );
    db.run(
      `INSERT INTO usageDaily(dateKey, data) VALUES(?, ?)`,
      ["2026-11-28", JSON.stringify({ requests: 2, promptTokens: 40, completionTokens: 20, cachedTokens: 5, cost: 0.25 })]
    );

    const totals = await getUsageTotals();
    expect(totals.totalRequests).toBe(5);
    expect(totals.totalPromptTokens).toBe(140);
    expect(totals.totalCompletionTokens).toBe(70);
    expect(totals.totalCachedTokens).toBe(15);
    expect(totals.totalCost).toBeCloseTo(0.75);
  });
});

describe("settingsRepo bootstrap and PATCH /api/settings budget validation", () => {
  it("bootstraps runtime-tuning.json on first getSettings() and validates daily budget fields", async () => {
    const { getSettings } = await import("@/lib/db/repos/settingsRepo.js");
    const settings = await getSettings();
    expect(settings.dailyBudgetUsd).toBe(0);
    expect(settings.dailyBudgetFallbackCombo).toBe("");

    const tuningPath = path.join(tempDir, "runtime-tuning.json");
    expect(fs.existsSync(tuningPath)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(tuningPath, "utf8"));
    expect(parsed.upstreamConnectTimeoutMs).toBe(15000);

    const { PATCH } = await import("@/app/api/settings/route.js");
    const makeReq = (payload) => new Request("http://localhost/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });

    for (const bad of [
      { dailyBudgetUsd: -1 },
      { dailyBudgetUsd: 100001 },
      { dailyBudgetUsd: "10" },
      { dailyBudgetUsd: null },
      { dailyBudgetFallbackCombo: 123 },
      { dailyBudgetFallbackCombo: "x".repeat(129) },
    ]) {
      const res = await PATCH(makeReq(bad));
      expect(res.status).toBe(400);
    }

    const okRes = await PATCH(makeReq({ dailyBudgetUsd: 12.5, dailyBudgetFallbackCombo: "cheap-combo" }));
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody.dailyBudgetUsd).toBe(12.5);
    expect(okBody.dailyBudgetFallbackCombo).toBe("cheap-combo");
  });
});

describe("3-tier timeout architecture", () => {
  it("resolveUpstreamConnectTimeoutMs respects cache, env, bounds, and default", async () => {
    const { resolveUpstreamConnectTimeoutMs } = await import("../../open-sse/config/runtimeConfig.js");
    expect(resolveUpstreamConnectTimeoutMs()).toBe(15000);

    process.env.UPSTREAM_CONNECT_TIMEOUT_MS = "25000";
    expect(resolveUpstreamConnectTimeoutMs()).toBe(25000);

    process.env.UPSTREAM_CONNECT_TIMEOUT_MS = "100";
    expect(resolveUpstreamConnectTimeoutMs()).toBe(15000);

    globalThis._9routerSettingsCache = { value: { upstreamConnectTimeoutMs: 45000 } };
    expect(resolveUpstreamConnectTimeoutMs()).toBe(45000);

    globalThis._9routerSettingsCache = { value: { upstreamConnectTimeoutMs: 999999 } };
    expect(resolveUpstreamConnectTimeoutMs()).toBe(15000);
  });

  it("BaseExecutor uses >= 120000ms connectTimer for non-streaming requests", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    vi.doMock("../../open-sse/utils/proxyFetch.js", () => ({
      proxyAwareFetch: vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    }));

    const { BaseExecutor } = await import("../../open-sse/executors/base.js");
    const executor = new BaseExecutor("openai", { baseUrl: "https://api.example.com/v1/chat/completions" });

    await executor.execute({
      model: "gpt-4o",
      body: { model: "gpt-4o", messages: [] },
      stream: false,
      credentials: { apiKey: "sk-test" },
    });

    const timerDelays = setTimeoutSpy.mock.calls.map((c) => c[1]).filter((d) => typeof d === "number");
    expect(timerDelays.some((d) => d >= 120000)).toBe(true);
  });
});

describe("Daily budget circuit breaker in chat.js", () => {
  it("reroutes to fallback combo when budget exceeded and returns 429 when no fallback", async () => {
    const getTodayCostMock = vi.fn(async () => ({ date: "2026-11-28", totalCostUsd: 15, totalTokens: 5000, byApiKey: {} }));
    const getSettingsMock = vi.fn(async () => ({
      requireApiKey: false,
      dailyBudgetUsd: 10,
      dailyBudgetFallbackCombo: "budget-fallback",
      comboStrategy: "fallback",
      comboStrategies: {},
      comboStickyRoundRobinLimit: 1,
      capacityAdapter: {},
    }));
    const handleComboChatMock = vi.fn(async ({ comboName }) => Response.json({ reroutedTo: comboName }, { status: 200 }));

    vi.doMock("open-sse/index.js", () => ({}));
    vi.doMock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: vi.fn() }));
    vi.doMock("@/lib/localDb", () => ({ getSettings: getSettingsMock }));
    vi.doMock("@/lib/db/repos/usageRepo.js", () => ({ getTodayCostSummaryCached: getTodayCostMock }));
    vi.doMock("../../src/sse/services/auth.js", () => ({
      getProviderCredentials: vi.fn(),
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
      getComboModels: async (name) => (name === "budget-fallback" ? ["openai/gpt-4o-mini"] : null),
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

    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    const makeChatReq = (model) => new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
    });

    const rerouteRes = await handleChat(makeChatReq("openai/gpt-4o"));
    expect(rerouteRes.status).toBe(200);
    const rerouteBody = await rerouteRes.json();
    expect(rerouteBody.reroutedTo).toBe("budget-fallback");

    getSettingsMock.mockResolvedValueOnce({
      requireApiKey: false,
      dailyBudgetUsd: 10,
      dailyBudgetFallbackCombo: "",
      comboStrategy: "fallback",
      comboStrategies: {},
      comboStickyRoundRobinLimit: 1,
      capacityAdapter: {},
    });

    const rejectRes = await handleChat(makeChatReq("openai/gpt-4o"));
    expect(rejectRes.status).toBe(429);

    const directFallbackRes = await handleChat(makeChatReq("budget-fallback"));
    expect(directFallbackRes.status).toBe(200);
    const directBody = await directFallbackRes.json();
    expect(directBody.reroutedTo).toBe("budget-fallback");

    getSettingsMock.mockResolvedValueOnce({
      requireApiKey: false,
      dailyBudgetUsd: 10,
      dailyBudgetFallbackCombo: "missing-combo",
      comboStrategy: "fallback",
      comboStrategies: {},
      comboStickyRoundRobinLimit: 1,
      capacityAdapter: {},
    });
    const invalidFallbackRes = await handleChat(makeChatReq("openai/gpt-4o"));
    expect(invalidFallbackRes.status).toBe(429);

    const keyAccessModule = await import("../../src/sse/services/keyAccess.js");
    const enforceSpy = vi.spyOn(keyAccessModule, "enforceKeyAccess");
    enforceSpy.mockImplementation(async (_ctx, target) => (
      target === "budget-fallback" ? Response.json({ error: "forbidden" }, { status: 403 }) : null
    ));
    const deniedRerouteRes = await handleChat(makeChatReq("openai/gpt-4o"));
    expect(deniedRerouteRes.status).toBe(403);
  }, 15000);
});
