import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireAccountSlot,
  recordCircuitFailure,
  recordCircuitSuccess,
  resetAccountConcurrency,
  getAccountConcurrencySnapshot,
} from "../../src/sse/services/accountConcurrency.js";

const mockState = vi.hoisted(() => ({
  verifyDashboardPassword: vi.fn(async () => false),
  verifyDashboardAuthToken: vi.fn(async () => false),
  validateApiKey: vi.fn(async () => false),
  getSettings: vi.fn(async () => ({ requireLogin: false })),
  exportDb: vi.fn(async () => ({ settings: {} })),
  importDb: vi.fn(async () => {}),
  getConsistentMachineId: vi.fn(async () => "real-machine-cli-token"),
  getUsageStats: vi.fn(async () => ({
    totalRequests: 42,
    totalPromptTokens: 1000,
    totalCompletionTokens: 500,
    totalCost: 0.125,
  })),
}));

vi.mock("@/lib/localDb", () => ({
  exportDb: mockState.exportDb,
  importDb: mockState.importDb,
  getSettings: mockState.getSettings,
  validateApiKey: mockState.validateApiKey,
}));

vi.mock("@/lib/network/outboundProxy", () => ({
  applyOutboundProxyEnv: vi.fn(),
}));

vi.mock("@/lib/telegram/botManager", () => ({
  restartTelegramBot: vi.fn(async () => {}),
  stopTelegramBot: vi.fn(),
}));

vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardPassword: mockState.verifyDashboardPassword,
  verifyDashboardAuthToken: mockState.verifyDashboardAuthToken,
}));

vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: mockState.getConsistentMachineId,
}));

vi.mock("@/lib/auth/trustedPeer", () => ({
  hasTrustedPeerHeaders: vi.fn((request) => Boolean(request.headers.get("x-9r-real-ip"))),
}));

vi.mock("@/lib/db/repos/usageRepo", () => ({
  getUsageStats: mockState.getUsageStats,
}));

const dbRoute = await import("../../src/app/api/settings/database/route.js");
const metricsRoute = await import("../../src/app/api/metrics/route.js");
const { proxy: guardProxy, isLocalRequest, hasValidCliToken } = await import("../../src/dashboardGuard.js");

beforeEach(() => {
  resetAccountConcurrency();
  globalThis._9routerMetricsUsageCache = undefined;
  globalThis._9routerMetricsUsageInFlight = undefined;
  mockState.verifyDashboardPassword.mockResolvedValue(false);
  mockState.verifyDashboardAuthToken.mockResolvedValue(false);
  mockState.validateApiKey.mockResolvedValue(false);
  mockState.getSettings.mockResolvedValue({ requireLogin: false });
  mockState.getUsageStats.mockReset();
  mockState.getUsageStats.mockResolvedValue({
    totalRequests: 42,
    totalPromptTokens: 1000,
    totalCompletionTokens: 500,
    totalCost: 0.125,
  });
  mockState.exportDb.mockClear();
  mockState.importDb.mockClear();
});

describe("x-9r-cli-token auth bypass fix on /api/settings/database", () => {
  it("rejects forged x-9r-cli-token on GET even from loopback and does not bypass password", async () => {
    const req = new Request("http://127.0.0.1:20128/api/settings/database", {
      method: "GET",
      headers: {
        "x-9r-real-ip": "127.0.0.1",
        "x-9r-cli-token": "fake-forged-token",
      },
    });
    const res = await dbRoute.GET(req);
    expect(res.status).toBe(401);
    expect(mockState.exportDb).not.toHaveBeenCalled();
    expect(mockState.verifyDashboardPassword).toHaveBeenCalledTimes(1);
  });

  it("rejects forged x-9r-cli-token on POST and does not bypass password", async () => {
    const req = new Request("http://127.0.0.1:20128/api/settings/database", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-9r-real-ip": "127.0.0.1",
        "x-9r-cli-token": "invalid",
      },
      body: JSON.stringify({ password: "wrong", settings: {} }),
    });
    const res = await dbRoute.POST(req);
    expect(res.status).toBe(401);
    expect(mockState.importDb).not.toHaveBeenCalled();
    expect(mockState.verifyDashboardPassword).toHaveBeenCalledWith("wrong");
  });

  it("rejects valid CLI token when request is not from loopback", async () => {
    const req = new Request("http://10.0.0.5:20128/api/settings/database", {
      method: "GET",
      headers: {
        "x-9r-real-ip": "10.0.0.5",
        "x-9r-cli-token": "real-machine-cli-token",
      },
    });
    const res = await dbRoute.GET(req);
    expect(res.status).toBe(401);
    expect(mockState.exportDb).not.toHaveBeenCalled();
  });

  it("allows valid CLI token from loopback on GET and POST", async () => {
    const getReq = new Request("http://127.0.0.1:20128/api/settings/database", {
      method: "GET",
      headers: {
        "x-9r-real-ip": "127.0.0.1",
        "x-9r-cli-token": "real-machine-cli-token",
      },
    });
    const getRes = await dbRoute.GET(getReq);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    expect(mockState.exportDb).toHaveBeenCalledTimes(1);

    const postReq = new Request("http://127.0.0.1:20128/api/settings/database", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-9r-real-ip": "127.0.0.1",
        "x-9r-cli-token": "real-machine-cli-token",
      },
      body: JSON.stringify({ settings: {} }),
    });
    const postRes = await dbRoute.POST(postReq);
    expect(postRes.status).toBe(200);
    expect(mockState.importDb).toHaveBeenCalledTimes(1);
  });
});

describe("getAccountConcurrencySnapshot", () => {
  it("reflects acquired slots, released slots, and tripped 5xx circuit breakers", () => {
    const s1 = acquireAccountSlot("acc-1", 4);
    const s2 = acquireAccountSlot("acc-1", 4);
    const s3 = acquireAccountSlot("acc-2", 4);

    let snap = getAccountConcurrencySnapshot(1000);
    expect(snap.totalActive).toBe(3);
    expect(snap.accounts).toMatchObject([
      { connectionId: "acc-1", active: 2 },
      { connectionId: "acc-2", active: 1 },
    ]);
    expect(snap.openCircuitCount).toBe(0);
    expect(snap.openCircuits).toEqual([]);

    s1.release();
    s3.release();
    snap = getAccountConcurrencySnapshot(1000);
    expect(snap.totalActive).toBe(1);
    expect(snap.accounts).toMatchObject([{ connectionId: "acc-1", active: 1 }]);

    recordCircuitFailure("openai:acc-1", 1000, 30000);
    recordCircuitFailure("openai:acc-1", 1500, 30000);
    recordCircuitFailure("openai:acc-1", 2000, 30000);

    snap = getAccountConcurrencySnapshot(5000);
    expect(snap.openCircuitCount).toBe(1);
    expect(snap.openCircuits).toEqual([
      {
        key: "openai:acc-1",
        state: "open",
        failures: 3,
        openUntil: 32000,
      },
    ]);

    snap = getAccountConcurrencySnapshot(35000);
    expect(snap.openCircuitCount).toBe(0);
    expect(snap.openCircuits).toEqual([
      {
        key: "openai:acc-1",
        state: "half-open",
        failures: 3,
        openUntil: 32000,
      },
    ]);

    s2.release();
    recordCircuitSuccess("openai:acc-1");
    snap = getAccountConcurrencySnapshot(36000);
    expect(snap.totalActive).toBe(0);
    expect(snap.accounts).toEqual([]);
    expect(snap.openCircuitCount).toBe(0);
    expect(snap.openCircuits).toEqual([]);
  });
});

describe("GET /api/metrics", () => {
  it("returns 401 for non-loopback unauthenticated requests in both guard and route", async () => {
    const req = new Request("http://10.0.0.5:20128/api/metrics", {
      method: "GET",
      headers: { "x-9r-real-ip": "10.0.0.5" },
    });
    req.nextUrl = new URL(req.url);

    const guardRes = await guardProxy(req);
    expect(guardRes.status).toBe(401);

    const routeRes = await metricsRoute.GET(req);
    expect(routeRes.status).toBe(401);
  });

  it("returns 200 Prometheus text for loopback request with all expected metrics", async () => {
    const slot = acquireAccountSlot("acc-prom", 4);
    const now = Date.now();
    recordCircuitFailure("openai:acc-prom", now, 30000);
    recordCircuitFailure("openai:acc-prom", now + 100, 30000);
    recordCircuitFailure("openai:acc-prom", now + 200, 30000);

    const req = new Request("http://127.0.0.1:20128/api/metrics", {
      method: "GET",
      headers: { "x-9r-real-ip": "127.0.0.1" },
    });
    const res = await metricsRoute.GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain; version=0.0.4");

    const text = await res.text();
    expect(text).toContain("ninerouter_inflight_requests 1");
    expect(text).toContain("ninerouter_account_circuit_open 1");
    expect(text).toContain("ninerouter_process_rss_bytes ");
    expect(text).toContain("ninerouter_process_heap_used_bytes ");
    expect(text).toContain("ninerouter_process_uptime_seconds ");
    expect(text).toContain("ninerouter_requests_total 42");
    expect(text).toContain("ninerouter_tokens_total 1500");
    expect(text).toContain("ninerouter_cost_usd_total 0.125");

    slot.release();
  });

  it("returns 200 JSON for ?format=json", async () => {
    const slot = acquireAccountSlot("acc-json", 4);
    const req = new Request("http://127.0.0.1:20128/api/metrics?format=json", {
      method: "GET",
      headers: { "x-9r-real-ip": "127.0.0.1" },
    });
    const res = await metricsRoute.GET(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.concurrency.totalActive).toBe(1);
    expect(json.concurrency.accounts).toMatchObject([{ connectionId: "acc-json", active: 1 }]);
    expect(json.process.rssBytes).toBeGreaterThan(0);
    expect(json.usage).toEqual({
      requestsTotal: 42,
      tokensTotal: 1500,
      costUsdTotal: 0.125,
    });
    slot.release();
  });

  it("deduplicates concurrent usage queries after cache expiry", async () => {
    let resolveUsage;
    mockState.getUsageStats.mockImplementationOnce(
      () => new Promise((resolve) => { resolveUsage = resolve; })
    );

    const makeReq = () => new Request("http://127.0.0.1:20128/api/metrics?format=json", {
      method: "GET",
      headers: { "x-9r-real-ip": "127.0.0.1" },
    });

    const p1 = metricsRoute.GET(makeReq());
    const p2 = metricsRoute.GET(makeReq());
    const p3 = metricsRoute.GET(makeReq());
    await vi.waitFor(() => expect(mockState.getUsageStats).toHaveBeenCalledTimes(1));

    resolveUsage({
      totalRequests: 7,
      totalPromptTokens: 20,
      totalCompletionTokens: 30,
      totalCost: 0.5,
    });

    const responses = await Promise.all([p1, p2, p3]);
    for (const res of responses) {
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.usage).toEqual({ requestsTotal: 7, tokensTotal: 50, costUsdTotal: 0.5 });
    }
    expect(mockState.getUsageStats).toHaveBeenCalledTimes(1);
  });

  it("preserves last-known-good counters when DB throws a transient error", async () => {
    const req = new Request("http://127.0.0.1:20128/api/metrics", {
      method: "GET",
      headers: { "x-9r-real-ip": "127.0.0.1" },
    });

    const firstRes = await metricsRoute.GET(req);
    expect(firstRes.status).toBe(200);
    expect(await firstRes.text()).toContain("ninerouter_requests_total 42");

    globalThis._9routerMetricsUsageCache.ts = 0;
    mockState.getUsageStats.mockRejectedValueOnce(new Error("SQLITE_BUSY"));

    const secondRes = await metricsRoute.GET(req);
    expect(secondRes.status).toBe(200);
    const secondText = await secondRes.text();
    expect(secondText).toContain("ninerouter_requests_total 42");
    expect(secondText).toContain("ninerouter_tokens_total 1500");
    expect(secondText).toContain("ninerouter_cost_usd_total 0.125");
  });

  it("sanitizes non-finite and negative metric values", async () => {
    mockState.getUsageStats.mockResolvedValueOnce({
      totalRequests: Number.NaN,
      totalPromptTokens: Number.POSITIVE_INFINITY,
      totalCompletionTokens: -10,
      totalCost: Number.NEGATIVE_INFINITY,
    });

    const req = new Request("http://127.0.0.1:20128/api/metrics", {
      method: "GET",
      headers: { "x-9r-real-ip": "127.0.0.1" },
    });

    const res = await metricsRoute.GET(req);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("ninerouter_requests_total 0");
    expect(text).toContain("ninerouter_tokens_total 0");
    expect(text).toContain("ninerouter_cost_usd_total 0");
    expect(text).not.toContain("NaN");
    expect(text).not.toContain("Infinity");
  });

  it("redacts detailed accounts and openCircuits for API-key-only callers", async () => {
    mockState.validateApiKey.mockResolvedValue(true);
    const slot = acquireAccountSlot("secret-conn-id", 4);
    const now = Date.now();
    recordCircuitFailure("openai:secret-conn-id", now, 30000);
    recordCircuitFailure("openai:secret-conn-id", now + 100, 30000);
    recordCircuitFailure("openai:secret-conn-id", now + 200, 30000);

    const req = new Request("http://10.0.0.5:20128/api/metrics?format=json", {
      method: "GET",
      headers: {
        "x-9r-real-ip": "10.0.0.5",
        authorization: "Bearer sk-valid-api-key",
      },
    });

    const res = await metricsRoute.GET(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.concurrency).toEqual({
      totalActive: 1,
      openCircuitCount: 1,
      accounts: [],
      openCircuits: [],
    });
    slot.release();
  });
});

describe("SEC-01, SEC-02, SEC-03 hardening", () => {
  it("rejects DNS rebinding Host header in isLocalRequest", () => {
    const req = new Request("http://evil.example:20128/api/usage/stats", {
      method: "GET",
      headers: {
        "x-9r-real-ip": "127.0.0.1",
        host: "evil.example:20128",
      },
    });
    expect(isLocalRequest(req)).toBe(false);
  });

  it("allows valid loopback Host headers with optional ports in isLocalRequest", () => {
    for (const host of ["localhost", "localhost:20128", "127.0.0.1:20128", "[::1]", "[::1]:20128"]) {
      const req = new Request("http://127.0.0.1:20128/api/usage/stats", {
        method: "GET",
        headers: {
          "x-9r-real-ip": "127.0.0.1",
          host,
        },
      });
      expect(isLocalRequest(req)).toBe(true);
    }
  });

  it("rejects remote x-9r-cli-token even with valid token string", async () => {
    const remoteReq = new Request("http://10.0.0.5:20128/api/mcp/filesystem/sse", {
      method: "GET",
      headers: {
        "x-9r-real-ip": "10.0.0.5",
        host: "10.0.0.5:20128",
        "x-9r-cli-token": "real-machine-cli-token",
      },
    });
    remoteReq.nextUrl = new URL(remoteReq.url);

    expect(await hasValidCliToken(remoteReq)).toBe(false);
    const guardRes = await guardProxy(remoteReq);
    expect(guardRes.status).toBe(403);
  });

  it("rejects non-object POST body on /api/settings/database with 400", async () => {
    for (const badBody of [null, [], "str", 123]) {
      const req = new Request("http://127.0.0.1:20128/api/settings/database", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-9r-real-ip": "127.0.0.1",
          "x-9r-cli-token": "real-machine-cli-token",
        },
        body: JSON.stringify(badBody),
      });
      const res = await dbRoute.POST(req);
      expect(res.status).toBe(400);
      expect(mockState.importDb).not.toHaveBeenCalled();
    }
  });
});
