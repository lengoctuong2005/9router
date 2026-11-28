import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  handleComboChat,
  checkComboModelCircuit,
  recordComboModelFailure,
  recordComboModelSuccess,
  getComboCircuitSnapshot,
  resetComboCircuitsForTests,
} from "open-sse/services/combo.js";
import { normalizeUsageEndpoint } from "@/lib/db/repos/usageRepo.js";

const mockConnections = [];
const mockSettings = { fallbackStrategy: "round-robin", stickyRoundRobinLimit: 1 };

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async () => mockConnections),
  getSettings: vi.fn(async () => mockSettings),
  updateProviderConnection: vi.fn(async () => ({})),
  getProxyPools: vi.fn(async () => []),
  validateApiKey: vi.fn(async () => true),
}));

vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
  pickProxyPoolId: vi.fn(() => null),
}));

const { getProviderCredentials, clearStickyAccountsForTests } = await import("@/sse/services/auth.js");

const noopLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

describe("Wave 6: Combo Circuit Breaker, Sticky Auth, Endpoint Normalization", () => {
  beforeEach(() => {
    resetComboCircuitsForTests();
    clearStickyAccountsForTests();
    mockConnections.length = 0;
  });

  it("opens combo circuit after 3 upstream failures and skips 5 dead models on request 4+", async () => {
    const models = ["p1/dead1", "p2/dead2", "p3/dead3", "p4/dead4", "p5/dead5", "p6/healthy"];
    const calls = [];
    const handleSingleModel = async (_body, modelStr) => {
      calls.push(modelStr);
      if (modelStr === "p6/healthy") {
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { message: "upstream down" } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    };

    for (let r = 0; r < 3; r++) {
      const res = await handleComboChat({
        body: { messages: [{ role: "user", content: "hi" }] },
        models,
        handleSingleModel,
        log: noopLog,
        comboName: "test-combo",
        comboStrategy: "fallback",
      });
      expect(res.status).toBe(200);
    }
    expect(calls.length).toBe(18);

    calls.length = 0;
    const res4 = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models,
      handleSingleModel,
      log: noopLog,
      comboName: "test-combo",
      comboStrategy: "fallback",
    });
    expect(res4.status).toBe(200);
    expect(calls).toEqual(["p6/healthy"]);
  });

  it("applies tiered cooldown 5m -> 15m -> 30m and half-open probe recovery", () => {
    const m = "p1/flaky";
    const t0 = 1_000_000;
    recordComboModelFailure(m, t0);
    recordComboModelFailure(m, t0 + 1000);
    recordComboModelFailure(m, t0 + 2000);

    const s1 = getComboCircuitSnapshot()[m];
    expect(s1.openUntil).toBe(t0 + 2000 + 300_000);
    expect(checkComboModelCircuit(m, t0 + 10_000).skip).toBe(true);

    const t1 = s1.openUntil;
    const probe = checkComboModelCircuit(m, t1);
    expect(probe.skip).toBe(false);
    expect(probe.halfOpen).toBe(true);

    const concurrent = checkComboModelCircuit(m, t1 + 100);
    expect(concurrent.skip).toBe(true);
    expect(concurrent.state).toBe("probing");

    recordComboModelFailure(m, t1 + 200);
    const s2 = getComboCircuitSnapshot()[m];
    expect(s2.openUntil).toBe(t1 + 200 + 900_000);

    const t2 = s2.openUntil;
    expect(checkComboModelCircuit(m, t2).halfOpen).toBe(true);
    recordComboModelFailure(m, t2 + 100);
    const s3 = getComboCircuitSnapshot()[m];
    expect(s3.openUntil).toBe(t2 + 100 + 1_800_000);

    const t3 = s3.openUntil;
    expect(checkComboModelCircuit(m, t3).halfOpen).toBe(true);
    recordComboModelSuccess(m);
    expect(getComboCircuitSnapshot()[m]).toBeUndefined();
    expect(checkComboModelCircuit(m, t3 + 100).skip).toBe(false);
  });

  it("does not open combo circuit on client 400/401/403 bad-request errors", async () => {
    const models = ["p1/m1", "p2/m2"];
    const handleSingleModel = async (_body, modelStr) => {
      if (modelStr === "p1/m1") {
        return new Response(JSON.stringify({ error: { message: "bad request" } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    for (let i = 0; i < 4; i++) {
      await handleComboChat({
        body: { messages: [{ role: "user", content: "hi" }] },
        models,
        handleSingleModel,
        log: noopLog,
        comboName: "c1",
        comboStrategy: "fallback",
      });
    }
    expect(getComboCircuitSnapshot()["p1/m1"]).toBeUndefined();
  });

  it("fail-safe never skips all models when every model circuit is open", async () => {
    const models = ["p1/m1", "p2/m2"];
    const now = Date.now();
    for (const m of models) {
      recordComboModelFailure(m, now);
      recordComboModelFailure(m, now + 10);
      recordComboModelFailure(m, now + 20);
    }

    const tried = [];
    const res = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models,
      handleSingleModel: async (_b, m) => {
        tried.push(m);
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      log: noopLog,
      comboName: "all-open",
      comboStrategy: "fallback",
    });

    expect(res.status).toBe(200);
    expect(tried).toEqual(["p1/m1"]);
  });

  it("pins healthy account by sessionStickyKey and fails over when excluded", async () => {
    mockConnections.push(
      { id: "acc-1", provider: "codex", isActive: true, priority: 1, testStatus: "active", lastUsedAt: "2026-01-01T00:00:00Z", consecutiveUseCount: 5 },
      { id: "acc-2", provider: "codex", isActive: true, priority: 2, testStatus: "active", lastUsedAt: "2025-01-01T00:00:00Z", consecutiveUseCount: 0 }
    );

    const c1 = await getProviderCredentials("codex", null, "gpt-5", { sessionStickyKey: "sess-abc" });
    expect(c1.connectionId).toBe("acc-2");

    const c2 = await getProviderCredentials("codex", null, "gpt-5", { sessionStickyKey: "sess-abc" });
    expect(c2.connectionId).toBe("acc-2");

    const c3 = await getProviderCredentials("codex", new Set(["acc-2"]), "gpt-5", { sessionStickyKey: "sess-abc" });
    expect(c3.connectionId).toBe("acc-1");
  });

  it("deprioritizes unavailable OAuth connections when healthy connections exist", async () => {
    mockConnections.push(
      { id: "acc-bad", provider: "codex", isActive: true, priority: 1, testStatus: "unavailable", lastError: "invalid_grant" },
      { id: "acc-ok", provider: "codex", isActive: true, priority: 2, testStatus: "active", lastError: null }
    );

    const chosen = await getProviderCredentials("codex", null, "gpt-5", { sessionStickyKey: "sess-dep" });
    expect(chosen.connectionId).toBe("acc-ok");

    const fallback = await getProviderCredentials("codex", new Set(["acc-ok"]), "gpt-5", { sessionStickyKey: "sess-dep" });
    expect(fallback.connectionId).toBe("acc-bad");
  });

  it("normalizes repeated /v1 prefixes in usage endpoints", () => {
    expect(normalizeUsageEndpoint("/v1/v1/messages")).toBe("/v1/messages");
    expect(normalizeUsageEndpoint("/v1/v1/chat/completions")).toBe("/v1/chat/completions");
    expect(normalizeUsageEndpoint("/v1/messages")).toBe("/v1/messages");
  });
});
