import { beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDERS } from "../../open-sse/config/providers.js";
import {
  acquireAccountSlot,
  attachSlotToResponse,
  checkCircuitState,
  getActiveAccountCount,
  recordCircuitFailure,
  recordCircuitSuccess,
  releaseCircuitProbe,
  resetAccountConcurrency,
  resolveAccountConcurrencyLimit,
} from "../../src/sse/services/accountConcurrency.js";

const mockState = vi.hoisted(() => ({
  connections: [],
  settings: { maxConcurrentPerAccount: 1 },
  chatCoreImpl: null,
}));

vi.mock("../../src/sse/services/auth.js", () => ({
  getProviderCredentials: vi.fn(async (_provider, excludeIds) => {
    const exclude = excludeIds instanceof Set ? excludeIds : new Set();
    const match = mockState.connections.find((c) => !exclude.has(c.connectionId));
    return match || null;
  }),
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false, cooldownMs: 0 })),
  clearAccountError: vi.fn(async () => {}),
  extractApiKey: vi.fn(() => null),
  isValidApiKey: vi.fn(async () => true),
}));

vi.mock("../../src/sse/services/antigravityQuota.js", () => ({
  handleAntigravityQuotaError: vi.fn(async () => null),
  clearAntigravityStrikes: vi.fn(),
  getAntigravityQuotaCache: vi.fn(() => new Map()),
  getAntigravityModelQuota: vi.fn(() => null),
}));

vi.mock("open-sse/services/antigravity429Guard.js", () => ({
  isDetailFreeAntigravity429: vi.fn(() => false),
  fingerprintAntigravityRequestBody: vi.fn(() => null),
  fingerprintAntigravityFamilyBody: vi.fn(() => null),
  getActiveAntigravityRefusal: vi.fn(() => null),
  rememberAntigravityContentRefusal: vi.fn(),
  buildAntigravityRefusalReplayResponse: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => mockState.settings),
}));

vi.mock("../../src/sse/services/model.js", () => ({
  getModelInfo: vi.fn(async (modelStr) => {
    const [provider, model] = modelStr.split("/");
    return { provider, model };
  }),
  getComboModels: vi.fn(async () => null),
}));

vi.mock("open-sse/handlers/chatCore.js", () => ({
  handleChatCore: vi.fn((...args) => mockState.chatCoreImpl(...args)),
}));

vi.mock("../../src/sse/services/tokenRefresh.js", () => ({
  updateProviderCredentials: vi.fn(async () => {}),
  checkAndRefreshToken: vi.fn(async (_provider, creds) => creds),
}));

vi.mock("open-sse/services/projectId.js", () => ({
  getProjectIdForConnection: vi.fn(async () => null),
}));

vi.mock("../../src/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: vi.fn(async () => null),
  enforceKeyAccess: vi.fn(() => null),
  filterAdapterModels: vi.fn((_keyAccess, models) => models),
}));

vi.mock("../../src/sse/utils/logger.js", () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

const { handleChat } = await import("../../src/sse/handlers/chat.js");

function makeStreamResponse() {
  let controller;
  const body = new ReadableStream({
    start(c) {
      controller = c;
    },
  });
  return {
    response: new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
    enqueue(text) {
      controller.enqueue(new TextEncoder().encode(text));
    },
    close() {
      controller.close();
    },
    error(err) {
      controller.error(err);
    },
  };
}

function makeChatRequest(model = "openai/gpt-test") {
  return new Request("http://127.0.0.1:20128/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "ping" }] }),
  });
}

beforeEach(() => {
  resetAccountConcurrency();
  mockState.connections = [];
  mockState.settings = { maxConcurrentPerAccount: 1 };
  mockState.chatCoreImpl = null;
});

describe("accountConcurrency unit lifecycle", () => {
  it("enforces limit, releases on stream close, error, cancel, and ignores noauth", async () => {
    const noauth = acquireAccountSlot("noauth", 1);
    expect(noauth.acquired).toBe(true);
    expect(getActiveAccountCount("noauth")).toBe(0);

    const s1 = acquireAccountSlot("acc-1", 1);
    expect(s1.acquired).toBe(true);
    expect(acquireAccountSlot("acc-1", 1).acquired).toBe(false);

    const streamA = makeStreamResponse();
    const wrappedA = attachSlotToResponse(streamA.response, s1.release);
    expect(getActiveAccountCount("acc-1")).toBe(1);
    streamA.enqueue("data: hi\n\n");
    streamA.close();
    await wrappedA.text();
    expect(getActiveAccountCount("acc-1")).toBe(0);

    const s2 = acquireAccountSlot("acc-1", 1);
    const streamB = makeStreamResponse();
    const wrappedB = attachSlotToResponse(streamB.response, s2.release);
    expect(getActiveAccountCount("acc-1")).toBe(1);
    await wrappedB.body.cancel("client-abort");
    expect(getActiveAccountCount("acc-1")).toBe(0);

    const s3 = acquireAccountSlot("acc-1", 1);
    const streamC = makeStreamResponse();
    const wrappedC = attachSlotToResponse(streamC.response, s3.release);
    streamC.error(new Error("upstream-reset"));
    await expect(wrappedC.text()).rejects.toThrow("upstream-reset");
    expect(getActiveAccountCount("acc-1")).toBe(0);

    expect(resolveAccountConcurrencyLimit({ maxConcurrentPerAccount: 0 })).toBe(0);
    expect(resolveAccountConcurrencyLimit({ maxConcurrentPerAccount: 3 })).toBe(3);
  });
});

describe("handleChat per-account concurrency across active streams", () => {
  it("spills over to second account while first stream is open and returns 429 when all saturated", async () => {
    mockState.connections = [
      { connectionId: "acc-a", connectionName: "Account A", apiKey: "k-a" },
      { connectionId: "acc-b", connectionName: "Account B", apiKey: "k-b" },
    ];
    const openStreams = [];
    const usedAccounts = [];
    mockState.chatCoreImpl = async ({ connectionId }) => {
      usedAccounts.push(connectionId);
      const stream = makeStreamResponse();
      openStreams.push(stream);
      stream.enqueue("data: chunk\n\n");
      return { success: true, response: stream.response };
    };

    const r1 = await handleChat(makeChatRequest());
    expect(r1.status).toBe(200);
    expect(getActiveAccountCount("acc-a")).toBe(1);

    const r2 = await handleChat(makeChatRequest());
    expect(r2.status).toBe(200);
    expect(usedAccounts).toEqual(["acc-a", "acc-b"]);
    expect(getActiveAccountCount("acc-b")).toBe(1);

    const r3 = await handleChat(makeChatRequest());
    expect(r3.status).toBe(429);
    expect(r3.headers.get("retry-after")).toBe("1");

    openStreams[0].close();
    await r1.text();
    expect(getActiveAccountCount("acc-a")).toBe(0);

    const r4 = await handleChat(makeChatRequest());
    expect(r4.status).toBe(200);
    expect(usedAccounts[2]).toBe("acc-a");

    await r2.body.cancel();
    await r4.body.cancel();
    expect(getActiveAccountCount("acc-a")).toBe(0);
    expect(getActiveAccountCount("acc-b")).toBe(0);
  });

  it("releases slot immediately when handleChatCore fails or throws", async () => {
    mockState.connections = [
      { connectionId: "acc-err", connectionName: "Account Err", apiKey: "k-e" },
    ];
    mockState.chatCoreImpl = async () => ({
      success: false,
      status: 500,
      error: "boom",
      response: new Response("boom", { status: 500 }),
    });

    const r1 = await handleChat(makeChatRequest());
    expect(r1.status).toBe(500);
    expect(getActiveAccountCount("acc-err")).toBe(0);

    mockState.chatCoreImpl = async () => {
      throw new Error("socket-dead");
    };
    await expect(handleChat(makeChatRequest())).rejects.toThrow("socket-dead");
    expect(getActiveAccountCount("acc-err")).toBe(0);
  });

  it("opens per-account circuit after 3 consecutive 5xx failures and probes once after cooldown", async () => {
    const key = "openai:acc-cb";
    expect(checkCircuitState(key, 1000).open).toBe(false);
    expect(recordCircuitFailure(key, 1000, 30000).opened).toBe(false);
    expect(recordCircuitFailure(key, 2000, 30000).opened).toBe(false);
    const third = recordCircuitFailure(key, 3000, 30000);
    expect(third.opened).toBe(true);
    expect(checkCircuitState(key, 10000).open).toBe(true);

    const probe1 = checkCircuitState(key, 33000);
    expect(probe1.open).toBe(false);
    expect(probe1.halfOpen).toBe(true);
    expect(checkCircuitState(key, 33001).open).toBe(true);

    recordCircuitSuccess(key);
    expect(checkCircuitState(key, 33002).open).toBe(false);

    mockState.connections = [
      { connectionId: "acc-bad", connectionName: "Bad", apiKey: "k1" },
      { connectionId: "acc-good", connectionName: "Good", apiKey: "k2" },
    ];
    const called = [];
    mockState.chatCoreImpl = async ({ connectionId }) => {
      called.push(connectionId);
      if (connectionId === "acc-bad") {
        return { success: false, status: 502, error: "bad gateway", response: new Response("err", { status: 502 }) };
      }
      const stream = makeStreamResponse();
      stream.enqueue("data: ok\n\n");
      stream.close();
      return { success: true, response: stream.response };
    };

    for (let i = 0; i < 3; i++) {
      const res = await handleChat(makeChatRequest());
      expect(res.status).toBe(502);
      await res.text();
    }
    const callsBefore = called.length;
    const res4 = await handleChat(makeChatRequest());
    expect(res4.status).toBe(200);
    await res4.text();
    expect(called.slice(callsBefore)).toEqual(["acc-good"]);
  });

  it("sets 45s connect and stall timeouts on OpenCode free provider", () => {
    expect(PROVIDERS.opencode.timeoutMs).toBe(45000);
    expect(PROVIDERS.opencode.stallTimeoutMs).toBe(45000);
  });

  it("releases half-open probe via releaseCircuitProbe, lease expiry, and non-5xx/saturated handleChat", async () => {
    const key = "openai:acc-probe";
    recordCircuitFailure(key, 1000, 30000);
    recordCircuitFailure(key, 2000, 30000);
    recordCircuitFailure(key, 3000, 30000);

    const p1 = checkCircuitState(key, 33000);
    expect(p1.halfOpen).toBe(true);
    expect(checkCircuitState(key, 33001).open).toBe(true);

    releaseCircuitProbe(key);
    const p2 = checkCircuitState(key, 33002);
    expect(p2.halfOpen).toBe(true);

    expect(checkCircuitState(key, 63001).open).toBe(true);
    const p3 = checkCircuitState(key, 63002);
    expect(p3.halfOpen).toBe(true);

    mockState.connections = [
      { connectionId: "acc-hp", connectionName: "HalfOpen", apiKey: "k-hp" },
    ];
    mockState.chatCoreImpl = async () => ({
      success: false,
      status: 502,
      error: "err",
      response: new Response("err", { status: 502 }),
    });
    for (let i = 0; i < 3; i++) {
      await handleChat(makeChatRequest());
    }

    const hpKey = "openai:acc-hp";
    const entry = globalThis._9routerAccountCircuit.get(hpKey);
    entry.openUntil = Date.now() - 1;

    mockState.chatCoreImpl = async () => ({
      success: false,
      status: 400,
      error: "bad request",
      response: new Response("bad", { status: 400 }),
    });
    const res400 = await handleChat(makeChatRequest());
    expect(res400.status).toBe(400);
    expect(checkCircuitState(hpKey).open).toBe(false);

    recordCircuitFailure(hpKey, Date.now(), 30000);
    recordCircuitFailure(hpKey, Date.now(), 30000);
    recordCircuitFailure(hpKey, Date.now(), 30000);
    globalThis._9routerAccountCircuit.get(hpKey).openUntil = Date.now() - 1;
    const held = acquireAccountSlot("acc-hp", 1);
    const saturatedRes = await handleChat(makeChatRequest());
    expect(saturatedRes.status).toBe(429);
    held.release();
    expect(checkCircuitState(hpKey).halfOpen).toBe(true);
  });
});
