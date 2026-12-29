import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextResponse } from "next/server";

let mockSettings = {};
let mockAuthOk = true;

const { mockAuthorizeAdminRequest } = vi.hoisted(() => ({
  mockAuthorizeAdminRequest: vi.fn(async () => (
    mockAuthOk
      ? { ok: true, settings: mockSettings }
      : { ok: false, response: NextResponse.json({ error: "Unauthorized" }, { status: 403 }) }
  )),
}));

vi.mock("@/lib/auth/nativeAdminGuard", () => ({
  authorizeAdminRequest: mockAuthorizeAdminRequest,
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => ({ ...mockSettings })),
  updateSettings: vi.fn(async (patch) => {
    mockSettings = { ...mockSettings, ...patch };
    return { ...mockSettings };
  }),
}));

vi.mock("@/lib/usageDb", () => ({
  getUsageStats: vi.fn(async () => ({})),
  getRequestDetails: vi.fn(async () => ({ details: [], pagination: {} })),
  getRequestDetailById: vi.fn(async () => null),
  getRecentLogs: vi.fn(async () => []),
}));

import { GET, POST } from "@/app/api/telegram/route.js";
import { stopTelegramBot, getActivePairingCode } from "@/lib/telegram/botManager";

function makePost(body) {
  return new Request("http://localhost:20128/api/telegram", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://localhost:20128" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("Telegram API Route", () => {
  beforeEach(() => {
    mockSettings = {};
    mockAuthOk = true;
    vi.clearAllMocks();
  });

  afterEach(() => {
    stopTelegramBot();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete globalThis.__9routerTelegramBot;
  });

  it("enforces requireWriteOrigin options and blocks unauthenticated callers", async () => {
    mockAuthOk = false;
    const getRes = await GET(new Request("http://localhost:20128/api/telegram"));
    const postRes = await POST(makePost({ action: "generatePairCode" }));
    expect(getRes.status).toBe(403);
    expect(postRes.status).toBe(403);
    expect(mockAuthorizeAdminRequest).toHaveBeenNthCalledWith(1, expect.anything(), { requireWriteOrigin: false });
    expect(mockAuthorizeAdminRequest).toHaveBeenNthCalledWith(2, expect.anything(), { requireWriteOrigin: true });

    mockAuthOk = true;
    const okGet = await GET(new Request("http://localhost:20128/api/telegram"));
    expect(okGet.status).toBe(200);
    const getData = await okGet.json();
    expect(getData.config.configured).toBe(false);
    expect(getData.config.terminalEnabled).toBe(false);
    expect(getData.runtime.running).toBe(false);
  });

  it("rejects malformed JSON, missing action, unsupported action, and malformed tokens", async () => {
    const badJson = await POST(makePost("{bad-json"));
    expect(badJson.status).toBe(400);
    const missingAction = await POST(makePost({ enabled: true }));
    expect(missingAction.status).toBe(400);
    const unsupported = await POST(makePost({ action: "nonexistent" }));
    expect(unsupported.status).toBe(400);
    const testRes = await POST(makePost({ action: "testToken", botToken: "123/../../evil" }));
    expect(testRes.status).toBe(400);
    const saveRes = await POST(makePost({ action: "save", botToken: "bad token" }));
    expect(saveRes.status).toBe(400);
  });

  it("verifies token via testToken without leaking token in 500 errors", async () => {
    const secretTok = "123456:validTokenABCDEF123456";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, result: { id: 77, username: "my_9r_bot", first_name: "9R" } }),
    }).mockRejectedValueOnce(new Error(`network failure https://api.telegram.org/bot${secretTok}/getMe`)));

    const okTest = await POST(makePost({ action: "testToken", botToken: secretTok }));
    expect(okTest.status).toBe(200);
    expect((await okTest.json()).bot.username).toBe("my_9r_bot");

    const errTest = await POST(makePost({ action: "testToken", botToken: secretTok }));
    expect(errTest.status).toBe(500);
    const errPayload = await errTest.json();
    expect(errPayload.error).not.toContain(secretTok);
  });

  it("generates pairing code and validates save options and teardown", async () => {
    const pairRes = await POST(makePost({ action: "generatePairCode" }));
    expect(pairRes.status).toBe(200);
    const pairData = await pairRes.json();
    expect(pairData.pairing.code).toMatch(/^[0-9A-F]{32}$/);
    expect(getActivePairingCode().code).toBe(pairData.pairing.code);

    const badWorkDir = await POST(makePost({ action: "save", workDir: "/nonexistent/path/9router-xyz" }));
    expect(badWorkDir.status).toBe(400);
    const badPerm = await POST(makePost({ action: "save", claudePermissionMode: "rootAll" }));
    expect(badPerm.status).toBe(400);

    const fakeBridge = { stop: vi.fn(), getStatus: vi.fn(() => ({ running: false })) };
    const fakeTerm = { stop: vi.fn(), getStatus: vi.fn(() => ({ running: false })) };
    globalThis.__9routerTelegramBot = {
      running: false,
      generation: 1,
      chatModes: new Map(),
      claudeChats: new Map([["12345", fakeBridge]]),
      terminalChats: new Map([["12345", { terminal: fakeTerm, unsub: vi.fn(), flushTimer: null, pendingText: "" }]]),
    };

    const saveRes = await POST(makePost({
      action: "save",
      enabled: false,
      allowedChatIds: "12345, -100999, abc, 67890",
      workDir: "/tmp",
      claudeEnabled: false,
      terminalEnabled: false,
      claudePermissionMode: "plan",
    }));
    expect(saveRes.status).toBe(200);
    const saveData = await saveRes.json();
    expect(saveData.config.allowedChatIds).toEqual(["12345", "67890"]);
    expect(saveData.config.claudePermissionMode).toBe("plan");
    expect(fakeBridge.stop).toHaveBeenCalledOnce();
    expect(fakeTerm.stop).toHaveBeenCalledOnce();
  });

  it("validates start token before DB commit and handles stop, restart, and online session restarts", async () => {
    const secretTok = "123456:validTokenABCDEF123456";
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ ok: false, description: "Unauthorized" }) })
      .mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: { id: 99, username: "test_bot", first_name: "Test" } }) }));

    const badStart = await POST(makePost({ action: "start", botToken: secretTok }));
    expect(badStart.status).toBe(500);
    expect(mockSettings.telegramBotToken).toBeUndefined();

    const offlineClaude = await POST(makePost({ action: "restartClaude" }));
    const offlineTerm = await POST(makePost({ action: "restartTerminal" }));
    expect(offlineClaude.status).toBe(409);
    expect(offlineTerm.status).toBe(409);

    const startRes = await POST(makePost({ action: "start", botToken: secretTok }));
    expect(startRes.status).toBe(200);
    const startData = await startRes.json();
    expect(startData.config.enabled).toBe(true);
    expect(startData.runtime.running).toBe(true);

    const fakeBridge = { stop: vi.fn(), getStatus: vi.fn(() => ({ running: false })) };
    const fakeTerm = { stop: vi.fn(), getStatus: vi.fn(() => ({ running: false })) };
    globalThis.__9routerTelegramBot.claudeChats.set("12345", fakeBridge);
    globalThis.__9routerTelegramBot.terminalChats.set("12345", { terminal: fakeTerm, unsub: vi.fn(), flushTimer: null, pendingText: "" });

    const disabledTerm = await POST(makePost({ action: "restartTerminal" }));
    expect(disabledTerm.status).toBe(409);
    expect(fakeTerm.stop).not.toHaveBeenCalled();

    mockSettings = { ...mockSettings, telegramTerminalEnabled: true };
    const onlineClaude = await POST(makePost({ action: "restartClaude" }));
    const onlineTerm = await POST(makePost({ action: "restartTerminal" }));
    expect(onlineClaude.status).toBe(200);
    expect(onlineTerm.status).toBe(200);
    expect(fakeBridge.stop).toHaveBeenCalledOnce();
    expect(fakeTerm.stop).toHaveBeenCalledOnce();

    globalThis.__9routerTelegramBot.claudeChats.set("12345", fakeBridge);
    globalThis.__9routerTelegramBot.terminalChats.set("12345", { terminal: fakeTerm, unsub: vi.fn(), flushTimer: null, pendingText: "" });
    const stopClaudeRes = await POST(makePost({ action: "stopClaude" }));
    const stopTermRes = await POST(makePost({ action: "stopTerminal" }));
    expect(stopClaudeRes.status).toBe(200);
    expect(stopTermRes.status).toBe(200);
    expect(fakeBridge.stop).toHaveBeenCalledTimes(2);
    expect(fakeTerm.stop).toHaveBeenCalledTimes(2);

    const restartRes = await POST(makePost({ action: "restart" }));
    expect(restartRes.status).toBe(200);
    expect((await restartRes.json()).runtime.running).toBe(true);

    const stopRes = await POST(makePost({ action: "stop" }));
    expect(stopRes.status).toBe(200);
    const stopData = await stopRes.json();
    expect(stopData.config.enabled).toBe(false);
    expect(stopData.runtime.running).toBe(false);

    const clearRes = await POST(makePost({ action: "save", clearToken: true }));
    expect(clearRes.status).toBe(200);
    const clearData = await clearRes.json();
    expect(clearData.config.configured).toBe(false);
  });

  it("removes chat IDs and tears down matching active sessions", async () => {
    mockSettings = { telegramAllowedChatIds: ["123", "456"] };
    const fakeBridge = { stop: vi.fn(), getStatus: vi.fn(() => ({ running: false })) };
    const fakeTerm = { stop: vi.fn(), getStatus: vi.fn(() => ({ running: false })) };
    globalThis.__9routerTelegramBot = {
      running: false,
      generation: 1,
      chatModes: new Map([["123", "claude"]]),
      claudeChats: new Map([["123", fakeBridge]]),
      terminalChats: new Map([["123", { terminal: fakeTerm, unsub: vi.fn(), flushTimer: null, pendingText: "" }]]),
    };

    const badRes = await POST(makePost({ action: "removeChatId", chatId: "-100" }));
    expect(badRes.status).toBe(400);

    const okRes = await POST(makePost({ action: "removeChatId", chatId: "123" }));
    expect(okRes.status).toBe(200);
    const okData = await okRes.json();
    expect(okData.config.allowedChatIds).toEqual(["456"]);
    expect(fakeBridge.stop).toHaveBeenCalledOnce();
    expect(fakeTerm.stop).toHaveBeenCalledOnce();
    expect(globalThis.__9routerTelegramBot.chatModes.has("123")).toBe(false);
  });
});
