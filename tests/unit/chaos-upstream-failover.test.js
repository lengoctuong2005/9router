import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getActiveAccountCount,
  resetAccountConcurrency,
} from "../../src/sse/services/accountConcurrency.js";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { handleStreamingResponse } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const mockState = vi.hoisted(() => ({
  connections: [],
  settings: { maxConcurrentPerAccount: 1 },
  chatCoreImpl: null,
  fetchImpl: null,
  shouldFallback: true,
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => mockState.fetchImpl(...args),
}));

vi.mock("../../src/sse/services/auth.js", () => ({
  getProviderCredentials: vi.fn(async (_provider, excludeIds) => {
    const exclude = excludeIds instanceof Set ? excludeIds : new Set();
    return mockState.connections.find((c) => !exclude.has(c.connectionId)) || null;
  }),
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: mockState.shouldFallback, cooldownMs: 60000 })),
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

vi.mock("@/lib/usageDb.js", () => ({
  saveRequestDetail: vi.fn(),
  appendRequestLog: vi.fn(),
  trackPendingRequest: vi.fn(),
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

const { BaseExecutor } = await import("../../open-sse/executors/base.js");
const { handleChat } = await import("../../src/sse/handlers/chat.js");

const silentLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function makeSseResponse(chunks) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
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
  mockState.fetchImpl = null;
  mockState.shouldFallback = true;
});

describe("chaos upstream failover", () => {
  it("fails over immediately on 429 with Retry-After: 3600 without retrying dead account 4 times", async () => {
    const fetchCalls = [];
    mockState.fetchImpl = vi.fn(async (url) => {
      fetchCalls.push(url);
      return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "Retry-After": "3600", "content-type": "application/json" },
      });
    });

    const ex = new BaseExecutor("test", {
      baseUrl: "https://dead-account.local/v1/chat/completions",
      retry: { 429: { attempts: 3, delayMs: 0 } },
    });
    const execOut = await ex.execute({
      model: "gpt-test",
      body: {},
      stream: false,
      credentials: { apiKey: "k-dead" },
    });
    expect(execOut.response.status).toBe(429);
    expect(fetchCalls).toHaveLength(1);

    mockState.connections = [
      { connectionId: "acc-429", connectionName: "Limited", apiKey: "k1" },
      { connectionId: "acc-ok", connectionName: "Healthy", apiKey: "k2" },
    ];
    const usedAccounts = [];
    mockState.chatCoreImpl = async ({ connectionId }) => {
      usedAccounts.push(connectionId);
      if (connectionId === "acc-429") {
        return {
          success: false,
          status: 429,
          error: "rate limited",
          response: new Response("rate limited", {
            status: 429,
            headers: { "Retry-After": "3600" },
          }),
        };
      }
      return {
        success: true,
        response: makeSseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"]),
      };
    };

    const res = await handleChat(makeChatRequest());
    expect(res.status).toBe(200);
    expect(usedAccounts).toEqual(["acc-429", "acc-ok"]);
    await res.text();
  });

  it("fails over cleanly when upstream returns 200 with an empty SSE stream", async () => {
    const handleSingleModel = vi.fn(async (_body, modelStr) => {
      if (modelStr === "provider-a/empty") {
        return makeSseResponse([
          'data: {"choices":[{"delta":{"role":"assistant"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"recovered"}}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    });

    const res = await handleComboChat({
      body: { stream: true, messages: [{ role: "user", content: "hi" }] },
      models: ["provider-a/empty", "provider-b/healthy"],
      handleSingleModel,
      log: silentLog,
      comboStrategy: "fallback",
    });

    expect(res.status).toBe(200);
    expect(handleSingleModel.mock.calls.map(([, m]) => m)).toEqual([
      "provider-a/empty",
      "provider-b/healthy",
    ]);
    const text = await res.text();
    expect(text).toContain("recovered");
  });

  it("handles 502 Bad Gateway HTML page without crashing or emitting raw HTML as SSE chunks", async () => {
    const htmlPage = "<html><head><title>502 Bad Gateway</title></head><body><h1>cloudflare</h1></body></html>";
    const providerResponse = new Response(htmlPage, {
      status: 502,
      headers: { "content-type": "text/html; charset=utf-8" },
    });

    const out = await handleStreamingResponse({
      providerResponse,
      provider: "openai",
      model: "gpt-test",
      sourceFormat: FORMATS.OPENAI,
      targetFormat: FORMATS.OPENAI,
      body: { stream: true, messages: [] },
      requestStartTime: Date.now(),
      connectionId: "acc-html",
      log: silentLog,
    });

    expect(out.success).toBe(false);
    expect(out.response.status).toBe(502);
    expect(out.response.headers.get("content-type")).toBe("application/json");
    const payload = await out.response.json();
    expect(payload.error.message).toContain("502 Bad Gateway");
    expect(payload.error.message).not.toContain("<html>");
    expect(payload.error.message).not.toContain("<h1>");
  });

  it("trips 30s circuit breaker on account A after 3 consecutive 503 failures so request 4 routes to account B", async () => {
    mockState.shouldFallback = false;
    mockState.connections = [
      { connectionId: "acc-a", connectionName: "Account A", apiKey: "k-a" },
      { connectionId: "acc-b", connectionName: "Account B", apiKey: "k-b" },
    ];
    const called = [];
    mockState.chatCoreImpl = async ({ connectionId }) => {
      called.push(connectionId);
      if (connectionId === "acc-a") {
        return {
          success: false,
          status: 503,
          error: "service unavailable",
          response: new Response("service unavailable", { status: 503 }),
        };
      }
      return {
        success: true,
        response: makeSseResponse(['data: {"choices":[{"delta":{"content":"from-b"}}]}\n\n', "data: [DONE]\n\n"]),
      };
    };

    for (let i = 0; i < 3; i++) {
      const res = await handleChat(makeChatRequest());
      expect(res.status).toBe(503);
      await res.text();
    }

    const callsBefore = called.length;
    const res4 = await handleChat(makeChatRequest());
    expect(res4.status).toBe(200);
    await res4.text();
    expect(called.slice(callsBefore)).toEqual(["acc-b"]);
    expect(getActiveAccountCount("acc-a")).toBe(0);
    expect(getActiveAccountCount("acc-b")).toBe(0);
  });
});
