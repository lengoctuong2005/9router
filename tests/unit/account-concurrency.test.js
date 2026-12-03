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
  resolveAccountSlotWaitMs,
  waitForAccountSlot,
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
  mockState.settings = { maxConcurrentPerAccount: 1, accountSlotWaitMs: 0 };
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
    expect(saturatedRes.headers.get("x-9r-local-concurrency")).toBe("1");
    held.release();
    expect(checkCircuitState(hpKey).halfOpen).toBe(true);
  });

  it("releases leaked slots on unconsumed responses, client abort, and hanging inner cancel", async () => {
    const s1 = acquireAccountSlot("acc-leak", 1);
    const streamA = makeStreamResponse();
    streamA.enqueue("data: buffered-chunk\n\n");
    attachSlotToResponse(streamA.response, s1.release, { unconsumedTimeoutMs: 40 });
    expect(getActiveAccountCount("acc-leak")).toBe(1);
    await new Promise((r) => setTimeout(r, 80));
    expect(getActiveAccountCount("acc-leak")).toBe(0);

    const ac = new AbortController();
    const s2 = acquireAccountSlot("acc-leak", 1);
    const streamB = makeStreamResponse();
    streamB.enqueue("data: chunk\n\n");
    attachSlotToResponse(streamB.response, s2.release, { signal: ac.signal, unconsumedTimeoutMs: 5000 });
    expect(getActiveAccountCount("acc-leak")).toBe(1);
    ac.abort("client-gone");
    expect(getActiveAccountCount("acc-leak")).toBe(0);

    const s3 = acquireAccountSlot("acc-leak", 1);
    const hangingStream = new ReadableStream({
      cancel() {
        return new Promise(() => {});
      },
    });
    const wrappedC = attachSlotToResponse(new Response(hangingStream), s3.release, { unconsumedTimeoutMs: 5000 });
    expect(getActiveAccountCount("acc-leak")).toBe(1);
    wrappedC.body.cancel("abort").catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(getActiveAccountCount("acc-leak")).toBe(0);
  });

  it("queues single-account concurrent sessions FIFO and wakes immediately when a slot frees", async () => {
    mockState.connections = [
      { connectionId: "acc-sole", connectionName: "Sole Account", apiKey: "k-sole" },
    ];
    mockState.settings = { maxConcurrentPerAccount: 1, accountSlotWaitMs: 2000 };
    const streams = [];
    mockState.chatCoreImpl = async () => {
      const s = makeStreamResponse();
      streams.push(s);
      s.enqueue("data: ok\n\n");
      return { success: true, response: s.response };
    };

    const r1 = await handleChat(makeChatRequest());
    expect(r1.status).toBe(200);
    expect(getActiveAccountCount("acc-sole")).toBe(1);

    const r2Promise = handleChat(makeChatRequest());
    await new Promise((r) => setTimeout(r, 25));
    expect(streams).toHaveLength(1);

    streams[0].close();
    await r1.text();

    const r2 = await r2Promise;
    expect(r2.status).toBe(200);
    expect(streams).toHaveLength(2);
    expect(getActiveAccountCount("acc-sole")).toBe(1);

    streams[1].close();
    await r2.text();
    expect(getActiveAccountCount("acc-sole")).toBe(0);

    expect(resolveAccountSlotWaitMs({})).toBeGreaterThan(0);
    expect(resolveAccountSlotWaitMs({ accountSlotWaitMs: 0 })).toBe(0);

    const ac = new AbortController();
    const held = acquireAccountSlot("acc-sole", 1);
    const waitPromise = waitForAccountSlot(["acc-sole"], { getLimit: () => 1, timeoutMs: 5000, signal: ac.signal });
    ac.abort("bye");
    const waited = await waitPromise;
    expect(waited.acquired).toBe(false);
    expect(waited.aborted).toBe(true);
    held.release();
  });

  it("does not trip runaway guard or combo circuit breaker on local concurrency 429s", async () => {
    const { handleComboChat, peekComboModelCircuit, resetComboCircuitsForTests } = await import("../../open-sse/services/combo.js");
    const { checkRunawayGuard, resetAtomicBudgetState } = await import("../../src/lib/budget/atomicBudget.js");
    resetComboCircuitsForTests();
    resetAtomicBudgetState();

    const silentLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
    for (let i = 0; i < 4; i++) {
      const res = await handleComboChat({
        body: { model: "sole-combo", messages: [{ role: "user", content: "hi" }] },
        models: ["openai/gpt-4o"],
        handleSingleModel: async () =>
          new Response(JSON.stringify({ error: { message: "Account concurrency limit reached" } }), {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "1",
              "x-9r-local-concurrency": "1",
            },
          }),
        log: silentLog,
      });
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe("1");
      expect(res.headers.get("x-9r-local-concurrency")).toBe("1");
    }
    expect(peekComboModelCircuit("openai/gpt-4o")?.open).toBeFalsy();

    mockState.connections = [
      { connectionId: "acc-runaway", connectionName: "Sole Runaway", apiKey: "k-r" },
    ];
    mockState.settings = { maxConcurrentPerAccount: 1, accountSlotWaitMs: 0 };
    const held = acquireAccountSlot("acc-runaway", 1);
    const errBody = {
      model: "openai/gpt-4o",
      stream: true,
      messages: [
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "boom" }] },
      ],
    };
    for (let i = 0; i < 5; i++) {
      const req = new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-session-id": "sess-local-429" },
        body: JSON.stringify(errBody),
      });
      const res = await handleChat(req);
      expect(res.status).toBe(429);
      expect(res.headers.get("x-9r-local-concurrency")).toBe("1");
    }
    const guard = checkRunawayGuard({ sessionId: "sess-local-429", body: errBody });
    expect(guard.tripped).toBe(false);
    held.release();
  });

  it("aborts filter-bypass peek immediately on signal and commits thinking streams quickly", async () => {
    const { peekStreamForFilterInterruption } = await import("../../open-sse/services/antigravityFilterBypass.js");
    const ac = new AbortController();
    const stalledStream = new ReadableStream({ start() {} });
    const abortPromise = peekStreamForFilterInterruption(stalledStream, { deadlineMs: 30000, signal: ac.signal });
    setTimeout(() => ac.abort("client-gone"), 20);
    const abortedPeek = await abortPromise;
    expect(abortedPeek.aborted).toBe(true);
    expect(abortedPeek.reader).toBeNull();

    const encoder = new TextEncoder();
    let keepOpenController;
    const thinkingStream = new ReadableStream({
      start(controller) {
        keepOpenController = controller;
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "analyzing..." } })}\n\n`)
        );
      },
    });
    const t0 = Date.now();
    const thinkingPeek = await peekStreamForFilterInterruption(thinkingStream, {
      deadlineMs: 30000,
      postTextTimeoutMs: 40,
    });
    expect(thinkingPeek.interrupted).toBe(false);
    expect(thinkingPeek.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1000);
    await thinkingPeek.reader.cancel().catch(() => {});
  });

  it("handles same-tick wake+abort without leaking slots, wakes multiple waiters on limit growth, resets all waiters, and preserves unconsumed JSON bodies", async () => {
    const held = acquireAccountSlot("acc-race", 1);
    const ac = new AbortController();
    mockState.connections = [{ connectionId: "acc-race", connectionName: "Race Acc", apiKey: "k-race" }];
    mockState.settings = { maxConcurrentPerAccount: 1, accountSlotWaitMs: 2000 };
    const req = new Request("http://127.0.0.1:20128/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-test", stream: true, messages: [{ role: "user", content: "race" }] }),
      signal: ac.signal,
    });
    const chatPromise = handleChat(req);
    await new Promise((r) => setTimeout(r, 20));
    held.release();
    ac.abort("same-tick-abort");
    const abortedRes = await chatPromise;
    expect(abortedRes.status).toBe(499);
    expect(getActiveAccountCount("acc-race")).toBe(0);

    let dynamicLimit = 1;
    const h2 = acquireAccountSlot("acc-grow", 1);
    const w1 = waitForAccountSlot(["acc-grow"], { getLimit: () => dynamicLimit, timeoutMs: 2000 });
    const w2 = waitForAccountSlot(["acc-grow"], { getLimit: () => dynamicLimit, timeoutMs: 2000 });
    dynamicLimit = 2;
    h2.release();
    const [r1, r2] = await Promise.all([w1, w2]);
    expect(r1.acquired).toBe(true);
    expect(r2.acquired).toBe(true);
    r1.slot.release();
    r2.slot.release();
    expect(getActiveAccountCount("acc-grow")).toBe(0);

    const h3 = acquireAccountSlot("acc-rst", 1);
    const rw1 = waitForAccountSlot(["acc-rst"], { getLimit: () => 1, timeoutMs: 5000 });
    const rw2 = waitForAccountSlot(["acc-rst"], { getLimit: () => 1, timeoutMs: 5000 });
    resetAccountConcurrency();
    const [rr1, rr2] = await Promise.all([rw1, rw2]);
    expect(rr1.timedOut).toBe(true);
    expect(rr2.timedOut).toBe(true);
    h3.release();

    const sJson = acquireAccountSlot("acc-json", 1);
    const jsonRes = new Response(JSON.stringify({ ok: true, value: 42 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const wrappedJson = attachSlotToResponse(jsonRes, sJson.release, { unconsumedTimeoutMs: 30 });
    await new Promise((r) => setTimeout(r, 60));
    expect(getActiveAccountCount("acc-json")).toBe(0);
    expect(await wrappedJson.json()).toEqual({ ok: true, value: 42 });
  });
});
