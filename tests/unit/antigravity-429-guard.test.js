import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANTIGRAVITY_REFUSAL_REPLAY_MARKER,
  isDetailFreeAntigravity429,
  fingerprintAntigravityRequestBody,
  getActiveAntigravityRefusal,
  rememberAntigravityContentRefusal,
  buildAntigravityRefusalReplayResponse,
  resetAntigravity429GuardForTests,
} from "../../open-sse/services/antigravity429Guard.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  getAntigravityUsage: vi.fn(),
  handleChatCore: vi.fn(),
  getModelInfo: vi.fn(),
  getComboModels: vi.fn(),
  checkAndRefreshToken: vi.fn(),
  updateProviderCredentials: vi.fn(),
  getProjectIdForConnection: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("open-sse/services/usage/google.js", () => ({
  getAntigravityUsage: mocks.getAntigravityUsage,
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({
  handleChatCore: mocks.handleChatCore,
}));
vi.mock("open-sse/services/projectId.js", () => ({
  getProjectIdForConnection: mocks.getProjectIdForConnection,
}));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: mocks.getModelInfo,
  getComboModels: mocks.getComboModels,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: mocks.checkAndRefreshToken,
  updateProviderCredentials: mocks.updateProviderCredentials,
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: vi.fn(async () => null),
  enforceKeyAccess: vi.fn(async () => null),
  filterAdapterModels: vi.fn(async (_ctx, models) => models),
}));
vi.mock("@/sse/services/systemoneRouter.js", () => ({
  resolveSmartChoice: vi.fn(),
}));
vi.mock("@/lib/headroom/detect", () => ({
  DEFAULT_HEADROOM_URL: "http://127.0.0.1:8787",
}));
vi.mock("@/lib/pxpipe/loader.js", () => ({
  getTransform: vi.fn(async () => null),
}));
vi.mock("@/lib/pxpipe/events.js", () => ({
  appendPxpipeEvent: vi.fn(),
}));
vi.mock("@/sse/utils/logger.js", () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  maskKey: (k) => k,
}));

const {
  getAntigravityQuotaCache,
  handleAntigravityQuotaError,
  isAntigravityModelUnsupportedBySnapshot,
} = await import("@/sse/services/antigravityQuota.js");
const { getProviderCredentials } = await import("@/sse/services/auth.js");
const { handleChat } = await import("@/sse/handlers/chat.js");

const FUTURE_RESET = "2026-11-23T05:00:00.000Z";

function makeRequest(body) {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetAntigravity429GuardForTests();
  getAntigravityQuotaCache().clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.getSettings.mockResolvedValue({});
  mocks.getComboModels.mockResolvedValue(null);
  mocks.checkAndRefreshToken.mockImplementation(async (_provider, creds) => creds);
  mocks.updateProviderCredentials.mockResolvedValue({});
  mocks.updateProviderConnection.mockResolvedValue({});
  mocks.getProjectIdForConnection.mockResolvedValue("proj-1");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("isDetailFreeAntigravity429", () => {
  it("matches detail-free 429 RESOURCE_EXHAUSTED errors without reset hints", () => {
    expect(isDetailFreeAntigravity429(429, "Resource has been exhausted (e.g. check quota).", null)).toBe(true);
    expect(isDetailFreeAntigravity429("429", JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED" } }))).toBe(true);
  });

  it("rejects non-429 statuses, explicit resetsAtMs, and errors carrying reset or quota hints", () => {
    expect(isDetailFreeAntigravity429(500, "Resource has been exhausted (e.g. check quota).", null)).toBe(false);
    expect(isDetailFreeAntigravity429(404, "Resource has been exhausted (e.g. check quota).", null)).toBe(false);
    expect(isDetailFreeAntigravity429(429, "Resource has been exhausted (e.g. check quota).", Date.now() + 60000)).toBe(false);
    expect(isDetailFreeAntigravity429(429, "", null)).toBe(false);
    expect(isDetailFreeAntigravity429(429, "Rate limit exceeded", null)).toBe(false);

    const hinted = [
      "Resource has been exhausted. quotaResetTimeStamp: 2026-11-23T00:00:00Z",
      "RESOURCE_EXHAUSTED retryDelay: 45s",
      "Resource has been exhausted, reset after 120s",
      "Resource has been exhausted, reset in 5 minutes",
      "RESOURCE_EXHAUSTED: QUOTA_EXHAUSTED",
      "Resource has been exhausted: daily limit reached",
      "Resource has been exhausted: You have exhausted your capacity on this model",
      "Resource has been exhausted on free tier",
      "Resource has been exhausted: individual quota reached",
    ];
    for (const msg of hinted) {
      expect(isDetailFreeAntigravity429(429, msg, null)).toBe(false);
    }
  });
});

describe("antigravity content-refusal guard cache and fingerprinting", () => {
  it("normalizes antigravity and agy into one provider family and ignores volatile fields", () => {
    const bodyA = {
      model: "antigravity/claude-opus-4-6-thinking",
      system: "Follow rules",
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "read" }],
      tool_choice: "auto",
      stream: true,
      requestId: "req-1",
    };
    const bodyB = {
      model: "agy/claude-opus-4-6-thinking",
      system: "Follow rules",
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "read" }],
      tool_choice: "auto",
      stream: false,
      requestId: "req-2",
    };

    const fpA = fingerprintAntigravityRequestBody("antigravity", "claude-opus-4-6-thinking", bodyA);
    const fpB = fingerprintAntigravityRequestBody("agy", "claude-opus-4-6-thinking", bodyB);
    const fpDiffMsg = fingerprintAntigravityRequestBody("antigravity", "claude-opus-4-6-thinking", {
      ...bodyA,
      messages: [{ role: "user", content: "different" }],
    });
    const fpDiffModel = fingerprintAntigravityRequestBody("antigravity", "gemini-3.8-flash-high", bodyA);

    expect(fpA).toBe(fpB);
    expect(fpA).toMatch(/^[a-f0-9]{64}$/);
    expect(fpA).not.toBe(fpDiffMsg);
    expect(fpA).not.toBe(fpDiffModel);
  });

  it("enforces 2m base TTL, strike escalation up to 15m cap, and 60m strike window reset", () => {
    const t0 = 1_700_000_000_000;
    const fp = "fp-escalation";

    const s1 = rememberAntigravityContentRefusal(fp, t0);
    expect(s1).toMatchObject({ strikes: 1, blockMs: 2 * 60 * 1000 });
    expect(getActiveAntigravityRefusal(fp, t0 + 60_000)).toMatchObject({ remainingMs: 60_000, strikes: 1 });
    expect(getActiveAntigravityRefusal(fp, t0 + 2 * 60 * 1000)).toBeNull();

    const s2 = rememberAntigravityContentRefusal(fp, t0 + 3 * 60 * 1000);
    expect(s2).toMatchObject({ strikes: 2, blockMs: 4 * 60 * 1000 });

    const s3 = rememberAntigravityContentRefusal(fp, t0 + 8 * 60 * 1000);
    expect(s3).toMatchObject({ strikes: 3, blockMs: 8 * 60 * 1000 });

    const s4 = rememberAntigravityContentRefusal(fp, t0 + 20 * 60 * 1000);
    expect(s4).toMatchObject({ strikes: 4, blockMs: 15 * 60 * 1000 });

    const s5 = rememberAntigravityContentRefusal(fp, t0 + 40 * 60 * 1000);
    expect(s5).toMatchObject({ strikes: 5, blockMs: 15 * 60 * 1000 });

    const afterWindow = s5.blockedUntil + 60 * 60 * 1000 + 1;
    const resetStrike = rememberAntigravityContentRefusal(fp, afterWindow);
    expect(resetStrike).toMatchObject({ strikes: 1, blockMs: 2 * 60 * 1000 });
  });

  it("bounds refusal cache at 500 entries by evicting the oldest entry", () => {
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 501; i++) {
      rememberAntigravityContentRefusal(`fp-${i}`, t0 + i);
    }
    expect(getActiveAntigravityRefusal("fp-0", t0 + 501)).toBeNull();
    expect(getActiveAntigravityRefusal("fp-1", t0 + 501)).not.toBeNull();
    expect(getActiveAntigravityRefusal("fp-500", t0 + 501)).not.toBeNull();
  });

  it("builds a 429 replay response with Retry-After and marker", async () => {
    const res = buildAntigravityRefusalReplayResponse({ remainingMs: 45_200, strikes: 2 });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("46");
    const json = await res.json();
    expect(json.error.status).toBe("RESOURCE_EXHAUSTED");
    expect(json.error.message).toContain(ANTIGRAVITY_REFUSAL_REPLAY_MARKER);
    expect(json.error.message).toContain("repeat 2");
  });
});

describe("isAntigravityModelUnsupportedBySnapshot and auth pre-filter", () => {
  it("skips Gemini 4 on Flash-only paid snapshot while allowing Gemini 3.8 Flash", () => {
    const flashOnlySnapshot = {
      "gemini-3.8-flash-high": { remainingPercentage: 95, resetAt: FUTURE_RESET },
      "claude-opus-4-6-thinking": { remainingPercentage: 90, resetAt: FUTURE_RESET },
      gemini_session: { remainingPercentage: 95, resetAt: FUTURE_RESET },
    };

    expect(isAntigravityModelUnsupportedBySnapshot(flashOnlySnapshot, "gemini-4-argon-high")).toBe(true);
    expect(isAntigravityModelUnsupportedBySnapshot(flashOnlySnapshot, "antigravity/gemini-4-argon")).toBe(true);
    expect(isAntigravityModelUnsupportedBySnapshot(flashOnlySnapshot, "gemini-4-neon-xhigh")).toBe(true);
    expect(isAntigravityModelUnsupportedBySnapshot(flashOnlySnapshot, "gemini-3.8-flash-high")).toBe(false);
    expect(isAntigravityModelUnsupportedBySnapshot(flashOnlySnapshot, "claude-opus-4-6-thinking")).toBe(false);
  });

  it("allows Gemini 4 on free-tier summary-only snapshots and when present directly or via alias", () => {
    const freeTierSnapshot = {
      gemini_session: { remainingPercentage: 100, resetAt: FUTURE_RESET },
      gemini_weekly: { remainingPercentage: 100, resetAt: FUTURE_RESET },
      gemini_argon_weekly: { remainingPercentage: 100, resetAt: FUTURE_RESET },
    };
    expect(isAntigravityModelUnsupportedBySnapshot(freeTierSnapshot, "gemini-4-argon-high")).toBe(false);
    expect(isAntigravityModelUnsupportedBySnapshot(null, "gemini-4-argon-high")).toBe(false);

    const paidWithGemini4 = {
      "gemini-3.8-flash-high": { remainingPercentage: 90, resetAt: FUTURE_RESET },
      "gemini-4-argon-high": { remainingPercentage: 80, resetAt: FUTURE_RESET },
    };
    expect(isAntigravityModelUnsupportedBySnapshot(paidWithGemini4, "gemini-4-argon-high")).toBe(false);
    expect(isAntigravityModelUnsupportedBySnapshot(paidWithGemini4, "gemini-4-argon")).toBe(false);
    expect(isAntigravityModelUnsupportedBySnapshot(paidWithGemini4, "gemini-4-neon-high")).toBe(true);
  });

  it("skips accounts lacking Gemini 4 in getProviderCredentials", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { id: "ag-flash-only", email: "flash@example.com", isActive: true },
      { id: "ag-full", email: "full@example.com", isActive: true },
    ]);
    getAntigravityQuotaCache().set("ag-flash-only", {
      "gemini-3.8-flash-high": { remainingPercentage: 100, resetAt: FUTURE_RESET },
      gemini_session: { remainingPercentage: 100, resetAt: FUTURE_RESET },
    });
    getAntigravityQuotaCache().set("ag-full", {
      "gemini-3.8-flash-high": { remainingPercentage: 100, resetAt: FUTURE_RESET },
      "gemini-4-argon-high": { remainingPercentage: 85, resetAt: FUTURE_RESET },
    });

    const creds = await getProviderCredentials("antigravity", null, "gemini-4-argon-high");
    expect(creds.connectionId).toBe("ag-full");

    const agyCreds = await getProviderCredentials("agy", null, "gemini-4-argon-high");
    expect(agyCreds.connectionId).toBe("ag-full");
  });

  it("forwards explicit provider through handleAntigravityQuotaError to getAntigravityUsage", async () => {
    mocks.getAntigravityUsage.mockResolvedValue({
      quotas: { "gemini-3.8-flash-high": { remainingPercentage: 90, resetAt: FUTURE_RESET } },
    });
    await handleAntigravityQuotaError("agy-provider-pass", 429, "gemini-3.8-flash-high", "tok", {}, "agy");
    expect(mocks.getAntigravityUsage).toHaveBeenCalledWith("tok", {}, expect.any(Object), "agy");
  });
});

describe("errorConfig 6h 404 cooldown and chat.js healthy-account non-spray guard", () => {
  it("applies 6h model-scoped cooldown for Antigravity and AGY requested entity not found", () => {
    expect(checkFallbackError(404, "Requested entity was not found.", 0, "antigravity")).toEqual({
      shouldFallback: true,
      cooldownMs: 6 * 60 * 60 * 1000,
      modelScoped: true,
    });
    expect(checkFallbackError(404, "Requested entity was not found.", 0, "agy")).toEqual({
      shouldFallback: true,
      cooldownMs: 6 * 60 * 60 * 1000,
      modelScoped: true,
    });
  });

  it("stops spraying after 2 healthy detail-free 429s, skips DB locks, and replays from cache", async () => {
    const model = "claude-opus-4-6-thinking";
    const connections = [
      { id: "ag-1", email: "one@example.com", isActive: true, accessToken: "t1", projectId: "p1" },
      { id: "ag-2", email: "two@example.com", isActive: true, accessToken: "t2", projectId: "p2" },
      { id: "ag-3", email: "three@example.com", isActive: true, accessToken: "t3", projectId: "p3" },
    ];
    mocks.getModelInfo.mockResolvedValue({ provider: "antigravity", model });
    mocks.getProviderConnections.mockResolvedValue(connections);
    mocks.getAntigravityUsage.mockResolvedValue({
      quotas: { [model]: { remainingPercentage: 95, resetAt: FUTURE_RESET } },
    });
    mocks.handleChatCore.mockImplementation(async () => ({
      success: false,
      status: 429,
      error: "Resource has been exhausted (e.g. check quota).",
      response: new Response(JSON.stringify({ error: { message: "Resource has been exhausted (e.g. check quota)." } }), { status: 429 }),
    }));

    const payload = {
      model: `antigravity/${model}`,
      messages: [{ role: "user", content: "trigger refusal" }],
    };

    const res1 = await handleChat(makeRequest(payload));
    expect(res1.status).toBe(429);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(2);
    expect(mocks.handleChatCore.mock.calls.map(c => c[0].connectionId)).toEqual(["ag-1", "ag-2"]);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();

    mocks.handleChatCore.mockClear();
    mocks.getProviderConnections.mockClear();

    const res2 = await handleChat(makeRequest(payload));
    expect(res2.status).toBe(429);
    const body2 = await res2.json();
    expect(body2.error.message).toContain(ANTIGRAVITY_REFUSAL_REPLAY_MARKER);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
    expect(mocks.getProviderConnections).not.toHaveBeenCalled();
  });

  it("recovers from a single-account detail-free 429 without locking or caching refusal", async () => {
    const model = "claude-opus-4-6-thinking";
    mocks.getModelInfo.mockResolvedValue({ provider: "antigravity", model });
    mocks.getProviderConnections.mockResolvedValue([
      { id: "ag-glitch-1", email: "one@example.com", isActive: true, accessToken: "t1", projectId: "p1" },
      { id: "ag-glitch-2", email: "two@example.com", isActive: true, accessToken: "t2", projectId: "p2" },
    ]);
    mocks.getAntigravityUsage.mockResolvedValue({
      quotas: { [model]: { remainingPercentage: 92, resetAt: FUTURE_RESET } },
    });
    mocks.handleChatCore
      .mockResolvedValueOnce({
        success: false,
        status: 429,
        error: "Resource has been exhausted (e.g. check quota).",
        response: new Response("429", { status: 429 }),
      })
      .mockResolvedValueOnce({
        success: true,
        response: new Response(JSON.stringify({ ok: true }), { status: 200 }),
      });

    const payload = {
      model: `antigravity/${model}`,
      messages: [{ role: "user", content: "single glitch request" }],
    };

    const res = await handleChat(makeRequest(payload));
    expect(res.status).toBe(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(2);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
    expect(getActiveAntigravityRefusal(fingerprintAntigravityRequestBody("antigravity", model, payload))).toBeNull();
  });

  it("keeps real quota-exhausted 429s with reset hints on the normal lock and rotation path", async () => {
    const model = "claude-opus-4-6-thinking";
    mocks.getModelInfo.mockResolvedValue({ provider: "antigravity", model });
    mocks.getProviderConnections.mockResolvedValue([
      { id: "ag-hint-1", email: "one@example.com", isActive: true, accessToken: "t1", projectId: "p1" },
      { id: "ag-hint-2", email: "two@example.com", isActive: true, accessToken: "t2", projectId: "p2" },
    ]);
    mocks.getAntigravityUsage.mockResolvedValue({
      quotas: { [model]: { remainingPercentage: 80, resetAt: FUTURE_RESET } },
    });
    mocks.handleChatCore
      .mockResolvedValueOnce({
        success: false,
        status: 429,
        error: "Resource has been exhausted. Your quota will reset after 120s.",
        response: new Response("429", { status: 429 }),
      })
      .mockResolvedValueOnce({
        success: true,
        response: new Response(JSON.stringify({ ok: true }), { status: 200 }),
      });

    const res = await handleChat(makeRequest({
      model: `antigravity/${model}`,
      messages: [{ role: "user", content: "hinted 429" }],
    }));

    expect(res.status).toBe(200);
    expect(mocks.updateProviderConnection).toHaveBeenCalledTimes(1);
    expect(mocks.updateProviderConnection.mock.calls[0][0]).toBe("ag-hint-1");
  });

  it("blocks cross-model Antigravity/AGY replay immediately after 2 healthy accounts confirm content refusal", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { id: "ag-fam-1", email: "one@example.com", isActive: true, accessToken: "t1", projectId: "p1" },
      { id: "ag-fam-2", email: "two@example.com", isActive: true, accessToken: "t2", projectId: "p2" },
    ]);
    mocks.getAntigravityUsage.mockResolvedValue({
      quotas: { "gemini-4-neon-xhigh": { remainingPercentage: 90, resetAt: FUTURE_RESET } },
    });
    mocks.getModelInfo.mockResolvedValueOnce({ provider: "antigravity", model: "gemini-4-neon-xhigh" });
    mocks.handleChatCore.mockResolvedValue({
      success: false,
      status: 429,
      error: "Resource has been exhausted (e.g. check quota).",
      response: new Response("429", { status: 429 }),
    });

    const sharedContent = {
      system: "blocked third-party harness prompt",
      messages: [{ role: "user", content: "hi" }],
    };

    const first = await handleChat(makeRequest({ model: "ag/gemini-4-neon-xhigh", ...sharedContent }));
    expect(first.status).toBe(429);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(2);

    mocks.getModelInfo.mockResolvedValueOnce({ provider: "agy", model: "gemini-4-neon-high" });
    const crossModel = await handleChat(makeRequest({ model: "agy/gemini-4-neon-high", ...sharedContent }));
    expect(crossModel.status).toBe(429);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(2);
    const body = await crossModel.json();
    expect(body.error.message).toContain(ANTIGRAVITY_REFUSAL_REPLAY_MARKER);
  });
});
