import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

vi.mock("@/lib/usageDb", () => ({
  getUsageStats: vi.fn(async (period) => ({
    period,
    totalRequests: 12,
    totalPromptTokens: 1500,
    totalCachedTokens: 300,
    totalCompletionTokens: 420,
    totalCost: 0.045,
    activeRequests: [{ model: "claude-sonnet-4-6", provider: "claude", count: 1 }],
    byProvider: { claude: { requests: 10, promptTokens: 1200, completionTokens: 350, cost: 0.04 } },
    byModel: { "claude-sonnet-4-6 (claude)": { rawModel: "claude-sonnet-4-6", requests: 10, promptTokens: 1200, completionTokens: 350, cost: 0.04 } },
    byAccount: { conn1: { accountName: "acc-main", requests: 10, promptTokens: 1200, completionTokens: 350, cost: 0.04 } },
    byApiKey: { k1: { keyName: "dev-key", requests: 10, cost: 0.04 } },
    byEndpoint: { "/v1/messages": { endpoint: "/v1/messages", requests: 10 } },
    last10Minutes: [{ requests: 2, promptTokens: 200, completionTokens: 50 }],
    recentRequests: [{ model: "claude-sonnet-4-6", promptTokens: 100, completionTokens: 40, status: "ok", timestamp: "2026-11-29T10:00:00.000Z" }],
  })),
  getRequestDetails: vi.fn(async () => ({
    details: [
      {
        id: "req-12345",
        timestamp: "2026-11-29T10:00:00.000Z",
        provider: "claude",
        model: "claude-sonnet-4-6",
        status: "ok",
        endpoint: "/v1/messages",
        tokens: { input_tokens: 120, cache_read_input_tokens: 30, output_tokens: 45 },
        cost: 0.002,
        latency: { ttft: 110, total: 540 },
      },
    ],
    pagination: { page: 1, pageSize: 8, totalItems: 1, totalPages: 1, hasNext: false, hasPrev: false },
  })),
  getRequestDetailById: vi.fn(async (id) => (
    id === "req-12345"
      ? {
          id: "req-12345",
          timestamp: "2026-11-29T10:00:00.000Z",
          provider: "claude",
          model: "claude-sonnet-4-6",
          status: "ok",
          endpoint: "/v1/messages",
          tokens: { input_tokens: 120, output_tokens: 45 },
          cost: 0.002,
          latency: { ttft: 110, total: 540 },
          error: "Bearer sk-ant-secret-token-value-1234",
        }
      : null
  )),
  getRecentLogs: vi.fn(async () => ["10:00:00 | claude | claude-sonnet-4-6 | ok"]),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async () => [
    { id: "conn-1", provider: "claude", authType: "oauth", name: "Main Claude", isActive: true, priority: 1 },
  ]),
  getSettings: vi.fn(async () => ({})),
  updateSettings: vi.fn(async () => ({})),
}));

vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));

vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({
  refreshAndUpdateCredentials: vi.fn(async (conn) => ({ connection: conn, refreshed: false })),
}));

vi.mock("open-sse/services/usage.js", () => ({
  getUsageForProvider: vi.fn(async () => ({
    plan: "Max",
    quotas: {
      five_hour: { used: 25, total: 100, remainingPercentage: 75, resetAt: new Date(Date.now() + 3600000).toISOString() },
    },
  })),
}));

import { escapeHtml, chunkMessage, trimSafeHtml, sendMessageSafe, callTelegramApi } from "@/lib/telegram/api";
import { stripAnsi, PersistentTerminalManager } from "@/lib/telegram/terminalManager";
import { PersistentClaudeBridge } from "@/lib/telegram/claudeBridge";
import {
  generatePairingCode,
  getActivePairingCode,
  processUpdate,
  stopChatClaude,
  stopChatTerminal,
  reapIdleSessions,
  startTelegramBot,
  stopTelegramBot,
  getTelegramStatus,
} from "@/lib/telegram/botManager";
import { childEnvironment, isValidTelegramBotToken, sanitizeTelegramOutput } from "@/lib/telegram/security";
import { getSettings, updateSettings } from "@/lib/localDb";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { PATCH } from "@/app/api/settings/route.js";
import {
  formatUsageOverview,
  formatUsageDetails,
  formatRequestLogs,
  formatRequestById,
  formatQuotaReport,
  hasFreshQuotaSlice,
} from "@/lib/telegram/reports";

describe("Telegram security and lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSettings.mockResolvedValue({});
  });

  afterEach(() => {
    stopTelegramBot();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete globalThis.__9routerTelegramBot;
  });

  it("ignores Telegram settings in generic PATCH", async () => {
    const response = await PATCH(new Request("http://localhost/api/settings", {
      method: "PATCH",
      body: JSON.stringify({
        telegramEnabled: true,
        telegramAllowedChatIds: ["123"],
        telegramTerminalEnabled: true,
        telegramBotToken: "secret",
        testSetting: "ok",
      }),
    }));
    expect(response.status).toBe(200);
    expect(updateSettings).toHaveBeenLastCalledWith({ testSetting: "ok" });
  });

  it("rejects group and mismatched senders for messages, pairing, and callbacks", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: {} }) });
    vi.stubGlobal("fetch", fetchMock);
    getSettings.mockResolvedValue({ telegramAllowedChatIds: ["-123", "123"] });
    const pair = generatePairingCode();
    await processUpdate("123456:validTokenABCDEF123456", { message: { chat: { id: -123, type: "group" }, from: { id: 123 }, text: `/pair ${pair.code}` } });
    await processUpdate("123456:validTokenABCDEF123456", { message: { chat: { id: 123, type: "private" }, from: { id: 123, is_bot: true }, text: `/pair ${pair.code}` } });
    await processUpdate("123456:validTokenABCDEF123456", { message: { chat: { id: 123, type: "private" }, from: { id: 456 }, text: `/pair ${pair.code}` } });
    expect(updateSettings).not.toHaveBeenCalledWith(expect.objectContaining({ telegramAllowedChatIds: expect.anything() }));
    expect(getActivePairingCode()).toBe(pair);

    await processUpdate("123456:validTokenABCDEF123456", {
      callback_query: { id: "q0", from: { id: 123 }, message: { chat: { id: 123, type: "private" }, message_id: 1, date: 0 }, data: "usage:today" },
    });
    expect(JSON.parse(fetchMock.mock.calls.at(-1)[1].body).text).toBe("Message expired");

    await processUpdate("123456:validTokenABCDEF123456", {
      callback_query: { id: "q", from: { id: 123 }, message: { chat: { id: -123, type: "group" }, message_id: 1 }, data: "mode:terminal" },
    });
    expect(JSON.parse(fetchMock.mock.calls.at(-1)[1].body).text).toBe("Unauthorized");

    await processUpdate("123456:validTokenABCDEF123456", {
      callback_query: { id: "q2", from: { id: 456 }, message: { chat: { id: 123, type: "private" }, message_id: 1 }, data: "mode:terminal" },
    });
    expect(JSON.parse(fetchMock.mock.calls.at(-1)[1].body).text).toBe("Unauthorized");
  });

  it("pairs private 1-on-1 chat with 128-bit code and locks out after five wrong guesses", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: {} }) }));
    let storedSettings = { telegramAllowedChatIds: [] };
    getSettings.mockImplementation(async () => storedSettings);
    updateSettings.mockImplementation(async (patch) => {
      storedSettings = { ...storedSettings, ...patch };
      return storedSettings;
    });

    const pair = generatePairingCode();
    expect(pair.code).toMatch(/^[0-9A-F]{32}$/);
    const message = (text) => ({ message: { chat: { id: 123, type: "private" }, from: { id: 123 }, text } });

    for (let i = 0; i < 5; i += 1) {
      await processUpdate("123456:validTokenABCDEF123456", message("/pair wrong"));
    }
    expect(getActivePairingCode()).toBeNull();
    await processUpdate("123456:validTokenABCDEF123456", message(`/pair ${pair.code}`));
    expect(storedSettings.telegramAllowedChatIds).toEqual([]);

    const validPair = generatePairingCode();
    await processUpdate("123456:validTokenABCDEF123456", message(`/pair ${validPair.code}`));
    expect(storedSettings.telegramAllowedChatIds).toEqual(["123"]);
    expect(getActivePairingCode()).toBeNull();
  });

  it("isolates terminal sessions per chat, enforces disable flag, and suppresses flushed output after revocation", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: { message_id: 10 } }) });
    vi.stubGlobal("fetch", fetchMock);
    let settings = { telegramAllowedChatIds: ["123", "456"], telegramTerminalEnabled: true };
    getSettings.mockImplementation(async () => settings);
    generatePairingCode();
    const st = globalThis.__9routerTelegramBot;

    let onOut1;
    const fakeTerm1 = {
      workDir: "/tmp",
      isRunning: vi.fn(() => true),
      start: vi.fn(),
      stop: vi.fn(),
      restart: vi.fn(),
      configure: vi.fn(),
      writeLine: vi.fn(),
      sendCtrlC: vi.fn(() => true),
      sendCtrlD: vi.fn(() => true),
      onOutput: vi.fn((cb) => {
        onOut1 = cb;
        return vi.fn();
      }),
      getStatus: vi.fn(() => ({ running: true, pid: 101, mode: "pty", workDir: "/tmp" })),
    };
    const fakeTerm2 = {
      workDir: "/tmp",
      isRunning: vi.fn(() => true),
      start: vi.fn(),
      stop: vi.fn(),
      restart: vi.fn(),
      configure: vi.fn(),
      writeLine: vi.fn(),
      sendCtrlC: vi.fn(() => true),
      sendCtrlD: vi.fn(() => true),
      getStatus: vi.fn(() => ({ running: true, pid: 202, mode: "pty", workDir: "/tmp" })),
    };
    const entry1 = {
      terminal: fakeTerm1,
      unsub: vi.fn(),
      flushTimer: null,
      pendingText: "",
      liveMsgId: null,
      liveSnapshot: "",
    };
    const entry2 = {
      terminal: fakeTerm2,
      unsub: vi.fn(),
      flushTimer: null,
      pendingText: "",
      liveMsgId: null,
      liveSnapshot: "",
    };
    st.terminalChats.set("123", entry1);
    st.terminalChats.set("456", entry2);

    const message = (id, text) => ({ message: { chat: { id, type: "private" }, from: { id }, text } });
    await processUpdate("123456:validTokenABCDEF123456", message(123, "/sh echo one"));
    await processUpdate("123456:validTokenABCDEF123456", message(456, "/sh echo two"));
    expect(fakeTerm1.writeLine).toHaveBeenCalledWith("echo one");
    expect(fakeTerm2.writeLine).toHaveBeenCalledWith("echo two");

    const unsub1 = entry1.unsub;
    entry1.pendingText = "secret-after-revoke";
    settings = { telegramAllowedChatIds: ["456"], telegramTerminalEnabled: true };
    stopChatTerminal("123");
    expect(unsub1).toHaveBeenCalledOnce();
    expect(fakeTerm1.stop).toHaveBeenCalledOnce();
    expect(entry1.pendingText).toBe("");

    await processUpdate("123456:validTokenABCDEF123456", message(456, "/term"));
    const liveEntry2 = st.terminalChats.get("456");
    expect(liveEntry2).toBeDefined();
    liveEntry2.pendingText = "revoked-mid-flush";
    const callsBeforeFlush = fetchMock.mock.calls.length;
    settings = { telegramAllowedChatIds: [], telegramTerminalEnabled: true };
    liveEntry2.flushTimer = setTimeout(() => {}, 0);
    st.terminalChats.delete("456");
    stopChatTerminal("456");
    expect(JSON.stringify(fetchMock.mock.calls.slice(callsBeforeFlush))).not.toContain("revoked-mid-flush");

    settings = { telegramAllowedChatIds: ["789"], telegramTerminalEnabled: true };
    await processUpdate("123456:validTokenABCDEF123456", message(789, "/sh printf 'FLUSH_SECRET_OK\\n'"));
    await vi.waitFor(() => expect(st.terminalChats.get("789")).toBeDefined());
    settings = { telegramAllowedChatIds: [], telegramTerminalEnabled: true };
    const callsBeforeTimer = fetchMock.mock.calls.length;
    await new Promise((r) => setTimeout(r, 850));
    expect(JSON.stringify(fetchMock.mock.calls.slice(callsBeforeTimer))).not.toContain("FLUSH_SECRET_OK");
    stopChatTerminal("789");

    settings = { telegramAllowedChatIds: ["456"], telegramTerminalEnabled: false };
    await processUpdate("123456:validTokenABCDEF123456", message(456, "/sh echo blocked"));
    expect(fakeTerm2.writeLine).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("secret-after-revoke");
    expect(onOut1).toBeUndefined();
  });

  it("isolates Claude sessions and suppresses output after revocation", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) });
    vi.stubGlobal("fetch", fetchMock);
    let settings = { telegramAllowedChatIds: ["123", "456"] };
    getSettings.mockImplementation(async () => settings);
    generatePairingCode();
    const st = globalThis.__9routerTelegramBot;
    let finish;
    const first = {
      configure: vi.fn(),
      sendPrompt: vi.fn(() => new Promise((resolve) => { finish = resolve; })),
      stop: vi.fn(),
      getStatus: vi.fn(() => ({ running: true, pid: 11, busy: true, turnCount: 1, workDir: "/tmp", permissionMode: "acceptEdits" })),
    };
    const second = {
      configure: vi.fn(),
      sendPrompt: vi.fn(async () => ({ text: "second chat result" })),
      stop: vi.fn(),
      getStatus: vi.fn(() => ({ running: true, pid: 22, busy: false, turnCount: 1, workDir: "/tmp", permissionMode: "acceptEdits" })),
    };
    st.claudeChats.set("123", first);
    st.claudeChats.set("456", second);

    const status = getTelegramStatus();
    expect(status.claude.running).toBe(true);
    expect(status.claude.activeChats).toBe(2);
    expect(status.claude.turnCount).toBe(2);

    const message = (id, text) => ({ message: { chat: { id, type: "private" }, from: { id }, text } });
    const pending = processUpdate("123456:validTokenABCDEF123456", message(123, "/c first chat"));
    await vi.waitFor(() => expect(first.sendPrompt).toHaveBeenCalled());
    await processUpdate("123456:validTokenABCDEF123456", message(456, "/c second chat"));
    expect(second.sendPrompt).toHaveBeenCalledWith("second chat", expect.any(Function));

    settings = { telegramAllowedChatIds: ["456"] };
    stopChatClaude("123");
    const callsBefore = fetchMock.mock.calls.length;
    finish({ text: "private first result" });
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(first.stop).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls.slice(callsBefore)).toEqual([]);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("private first result");
  });

  it("revalidates authorization between Telegram output chunks", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: {} }) });
    vi.stubGlobal("fetch", fetchMock);
    const authorize = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    await sendMessageSafe("123456:validTokenABCDEF123456", "123", "x".repeat(8000), { authorize });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("redacts active bot token, telegram API URLs, and bearer tokens", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) });
    vi.stubGlobal("fetch", fetchMock);
    const activeToken = "123456789:AAFixtureSecretTokenValue123456";
    getSettings.mockResolvedValue({ telegramAllowedChatIds: ["123"] });
    generatePairingCode();
    globalThis.__9routerTelegramBot.claudeChats.set("123", {
      configure: vi.fn(),
      sendPrompt: vi.fn(async () => ({ text: `leak ${activeToken} and https://api.telegram.org/bot${activeToken}/getMe` })),
      stop: vi.fn(),
      getStatus: vi.fn(() => ({ running: true })),
    });
    await processUpdate(activeToken, { message: { chat: { id: 123, type: "private" }, from: { id: 123 }, text: "/c test" } });
    const bodies = fetchMock.mock.calls.map(([, opts]) => opts.body).join(" ");
    expect(bodies).not.toContain(activeToken);
    expect(bodies).toContain("[REDACTED]");
    expect(sanitizeTelegramOutput("https://api.telegram.org/bot99999:AASecretTokenXYZ1234567890/getMe")).not.toContain("AASecretToken");
    expect(sanitizeTelegramOutput('JWT_SECRET=mySecretVal123 {"telegramBotToken":"tokVal999"}')).not.toMatch(/mySecretVal123|tokVal999/);
  });

  it("validates bot token format before API calls", async () => {
    expect(isValidTelegramBotToken("123456:validTokenABCDEF123456")).toBe(true);
    expect(isValidTelegramBotToken("123/../../evil")).toBe(false);
    await expect(callTelegramApi("123/../../evil", "getMe")).rejects.toThrow("Invalid Telegram API parameters");
  });

  it("ignores environment-only chat IDs", async () => {
    vi.stubEnv("TELEGRAM_ALLOWED_CHAT_IDS", "123");
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: {} }) });
    vi.stubGlobal("fetch", fetchMock);
    await processUpdate("123456:validTokenABCDEF123456", { message: { chat: { id: 123, type: "private" }, from: { id: 123 }, text: "/claude" } });
    expect(globalThis.__9routerTelegramBot?.claudeChats?.size ?? 0).toBe(0);
  });

  it("does not start Claude when authorization changes during a callback", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: {} }) });
    vi.stubGlobal("fetch", fetchMock);
    getSettings.mockResolvedValueOnce({ telegramAllowedChatIds: ["123"] }).mockResolvedValue({ telegramAllowedChatIds: [] });
    await processUpdate("123456:validTokenABCDEF123456", {
      callback_query: { id: "q", from: { id: 123 }, message: { chat: { id: 123, type: "private" }, message_id: 1 }, data: "mode:claude" },
    });
    expect(globalThis.__9routerTelegramBot.claudeChats.size).toBe(0);
  });

  it("does not start the bot after startup is cancelled and supports restart during in-flight start", async () => {
    let release;
    getSettings.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const pending = startTelegramBot();
    stopTelegramBot();
    release({ telegramBotToken: "123456:validTokenABCDEF123456" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: { id: 1, username: "ok_bot" } }) }));
    await expect(pending).rejects.toThrow("Telegram startup cancelled");
    expect(globalThis.__9routerTelegramBot.running).toBe(false);

    let abortObserved = false;
    const fetchAbortable = vi.fn((_, opts) => new Promise((resolve, reject) => {
      opts?.signal?.addEventListener?.("abort", () => {
        abortObserved = true;
        const e = new Error("aborted");
        e.name = "AbortError";
        reject(e);
      });
    }));
    vi.stubGlobal("fetch", fetchAbortable);
    getSettings.mockResolvedValue({ telegramBotToken: "123456:validTokenABCDEF123456" });
    const midFetch = startTelegramBot();
    await vi.waitFor(() => expect(fetchAbortable).toHaveBeenCalled());
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: { id: 2, username: "restarted_bot" } }) }));
    const { restartTelegramBot } = await import("@/lib/telegram/botManager");
    const restarted = await restartTelegramBot();
    await expect(midFetch).rejects.toThrow("Telegram startup cancelled");
    expect(abortObserved).toBe(true);
    expect(restarted.running).toBe(true);
    expect(restarted.botInfo.username).toBe("restarted_bot");
  });

  it("does not pass server secrets to child processes", () => {
    vi.stubEnv("JWT_SECRET", "fixture-secret");
    vi.stubEnv("ANTHROPIC_API_KEY", "fixture-secret");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "123456:fixtureSecretTokenValue");
    vi.stubEnv("ZDOTDIR", "/tmp/custom-zdot");
    expect(childEnvironment()).not.toHaveProperty("JWT_SECRET");
    expect(childEnvironment()).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(childEnvironment()).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
    expect(childEnvironment().PATH).toBe(process.env.PATH);
    expect(childEnvironment().ZDOTDIR).toBe("/tmp/custom-zdot");
  });
});

describe("Telegram Bot Subsystem", () => {
  it("escapes HTML and rebalances <pre> tags across chunk boundaries", () => {
    expect(escapeHtml("<script>&\"test\"")).toBe("&lt;script&gt;&amp;\"test\"");
    const longPre = `<pre>${Array.from({ length: 120 }, (_, i) => `line-${i}-${"x".repeat(30)}`).join("\n")}</pre>`;
    const chunks = chunkMessage(longPre, 1000);
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(1000);
      expect((c.match(/<pre>/g) || []).length).toBe((c.match(/<\/pre>/g) || []).length);
    }
  });

  it("strips ANSI escape sequences", () => {
    expect(stripAnsi("\x1b[32mhello\x1b[0m\r\nworld")).toBe("hello\nworld");
  });

  it("runs commands in PersistentTerminalManager and preserves cwd", async () => {
    const term = new PersistentTerminalManager({ workDir: process.cwd() });
    let captured = "";
    const unsub = term.onOutput((chunk) => {
      captured += chunk;
    });
    try {
      term.start();
      term.writeLine("cd /tmp && printf 'CWD=%s\\n' \"$PWD\"");
      await new Promise((resolve) => {
        const start = Date.now();
        const check = () => {
          if (captured.includes("CWD=/tmp") || Date.now() - start > 3000) return resolve();
          setTimeout(check, 50);
        };
        check();
      });
      expect(captured).toContain("CWD=/tmp");
      expect(term.isRunning()).toBe(true);

      const marker = `9r_pg_test_${process.pid}_${Date.now()}`;
      term.writeLine(`python3 -c 'import time,sys; time.sleep(30)' ${marker} >/dev/null 2>&1 & echo BG_READY_${marker}`);
      await new Promise((resolve) => {
        const start = Date.now();
        const check = () => {
          if (captured.includes(`BG_READY_${marker}`) || Date.now() - start > 3000) return resolve();
          setTimeout(check, 50);
        };
        check();
      });
      term.stop();
      await new Promise((r) => setTimeout(r, 500));
      const { execFileSync } = await import("node:child_process");
      let aliveCount = 0;
      try {
        const out = execFileSync("pgrep", ["-f", marker], { encoding: "utf8" }).trim();
        aliveCount = out ? out.split("\n").filter(Boolean).length : 0;
      } catch (err) {
        if (err?.status !== 1) throw err;
      }
      expect(aliveCount).toBe(0);
    } finally {
      unsub();
      term.stop();
    }
  });

  it("skips zsh-newuser-install when ZDOTDIR has startup files but HOME does not", async () => {
    if (process.platform === "win32" || !fs.existsSync("/bin/zsh")) return;
    const zdotdir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-zdot-"));
    fs.writeFileSync(path.join(zdotdir, ".zshrc"), "\n");
    const prevZdot = process.env.ZDOTDIR;
    const prevShell = process.env.SHELL;
    process.env.ZDOTDIR = zdotdir;
    process.env.SHELL = "/bin/zsh";
    const term = new PersistentTerminalManager({ workDir: process.cwd() });
    let captured = "";
    const unsub = term.onOutput((chunk) => {
      captured += chunk;
    });
    try {
      term.start();
      term.writeLine("printf 'ZSH_OK=%s\\n' 1");
      await new Promise((resolve) => {
        const start = Date.now();
        const check = () => {
          if (captured.includes("ZSH_OK=1") || Date.now() - start > 3000) return resolve();
          setTimeout(check, 50);
        };
        check();
      });
      expect(captured).toContain("ZSH_OK=1");
      expect(captured).not.toContain("zsh-newuser-install");
    } finally {
      unsub();
      term.stop();
      if (prevZdot === undefined) delete process.env.ZDOTDIR;
      else process.env.ZDOTDIR = prevZdot;
      if (prevShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = prevShell;
      fs.rmSync(zdotdir, { recursive: true, force: true });
    }
  });

  it("formats usage, details, requests, redacted single request detail, and quota reports", async () => {
    const usage = await formatUsageOverview("today");
    expect(usage.text).toContain("9Router Usage (TODAY)");
    expect(usage.text).toContain("claude-sonnet-4-6");
    expect(usage.replyMarkup.inline_keyboard.length).toBeGreaterThan(0);

    const details = await formatUsageDetails("7d");
    expect(details.text).toContain("acc-main");
    expect(details.text).toContain("dev-key");

    const reqs = await formatRequestLogs({ page: 1 });
    expect(reqs.text).toContain("Requests (Page 1/1");
    expect(reqs.text).toContain("claude-sonnet-4-6");
    expect(reqs.replyMarkup.inline_keyboard[0][0].callback_data).toBe("reqid:req-12345");

    const single = await formatRequestById("req-12345");
    expect(single.text).toContain("req-12345");
    expect(single.text).toContain("TTFT 110ms");
    expect(single.text).not.toContain("sk-ant-secret-token-value-1234");

    const quota = await formatQuotaReport({ providerFilter: "all", page: 1, force: true });
    expect(quota.text).toContain("Main Claude");
    expect(quota.text).toContain("75%");
    expect(await hasFreshQuotaSlice("all", 1)).toBe(true);
    const beforeCached = getUsageForProvider.mock.calls.length;
    await formatQuotaReport({ providerFilter: "all", page: 1 });
    expect(getUsageForProvider.mock.calls.length).toBe(beforeCached);
    await formatQuotaReport({ providerFilter: "all", page: 1, force: true });
    expect(getUsageForProvider.mock.calls.length).toBe(beforeCached + 1);
  });

  it("sets left chat menu button and expanded commands on start, and handles Claude/Terminal stop controls", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: { id: 1, username: "menu_bot", message_id: 50 } }) });
    vi.stubGlobal("fetch", fetchMock);
    getSettings.mockResolvedValue({
      telegramBotToken: "123456:validTokenABCDEF123456",
      telegramAllowedChatIds: ["123"],
      telegramClaudeEnabled: true,
      telegramTerminalEnabled: true,
    });

    await startTelegramBot();
    const methods = fetchMock.mock.calls.map(([url]) => String(url).split("/").pop());
    expect(methods).toContain("setMyCommands");
    expect(methods).toContain("setChatMenuButton");
    const menuBtnCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/setChatMenuButton"));
    expect(JSON.parse(menuBtnCall[1].body)).toEqual({ menu_button: { type: "commands" } });
    const cmdsCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/setMyCommands"));
    const cmds = JSON.parse(cmdsCall[1].body).commands.map((c) => c.command);
    expect(cmds).toEqual(expect.arrayContaining(["menu", "usage", "quota", "claude_kill", "term_stop"]));

    const st = globalThis.__9routerTelegramBot;
    const fakeClaude = { configure: vi.fn(), sendPrompt: vi.fn(), stop: vi.fn(), interrupt: vi.fn(() => true), getStatus: vi.fn(() => ({ running: true })) };
    const fakeTerm = { workDir: "/tmp", isRunning: vi.fn(() => true), start: vi.fn(), stop: vi.fn(), sendCtrlC: vi.fn(() => true), getStatus: vi.fn(() => ({ running: true })) };
    st.claudeChats.set("123", fakeClaude);
    st.terminalChats.set("123", { terminal: fakeTerm, unsub: vi.fn(), flushTimer: null, pendingText: "" });

    await processUpdate("123456:validTokenABCDEF123456", {
      callback_query: { id: "cb-k", from: { id: 123 }, message: { chat: { id: 123, type: "private" }, message_id: 50 }, data: "claude:kill" },
    });
    expect(fakeClaude.stop).toHaveBeenCalledOnce();
    expect(st.claudeChats.has("123")).toBe(false);

    await processUpdate("123456:validTokenABCDEF123456", {
      callback_query: { id: "cb-t", from: { id: 123 }, message: { chat: { id: 123, type: "private" }, message_id: 50 }, data: "term:stop" },
    });
    expect(fakeTerm.stop).toHaveBeenCalledOnce();
    expect(st.terminalChats.has("123")).toBe(false);
  });

  it("trims HTML safely without breaking tags or entities and streams Claude progress", async () => {
    const trimmed = trimSafeHtml(`<b>Title</b><pre>${"a&amp;b".repeat(20)}</pre>`, 60);
    expect(trimmed.length).toBeLessThanOrEqual(60);
    expect(trimmed).toContain("</pre>");
    expect(trimmed).toContain("</b>");
    expect(trimmed).not.toMatch(/&[A-Za-z0-9#]*$/);

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, result: { message_id: 77 } }) });
    vi.stubGlobal("fetch", fetchMock);
    getSettings.mockResolvedValue({ telegramAllowedChatIds: ["123"], telegramClaudeEnabled: true });
    const st = globalThis.__9routerTelegramBot;
    st.claudeChats.set("123", {
      configure: vi.fn(),
      stop: vi.fn(),
      getStatus: vi.fn(() => ({ running: true })),
      sendPrompt: vi.fn(async (_p, onProgress) => {
        onProgress("partial chunk 1");
        await new Promise((r) => setTimeout(r, 30));
        return { text: "final streamed answer", costUsd: 0.001, durationMs: 120 };
      }),
    });
    await processUpdate("123456:validTokenABCDEF123456", { message: { chat: { id: 123, type: "private" }, from: { id: 123 }, text: "/c stream" } });
    const bodies = fetchMock.mock.calls.map(([, opts]) => opts.body).join(" ");
    expect(bodies).toContain("partial chunk 1");
    expect(bodies).toContain("final streamed answer");
  });

  it("ignores events from a replaced Claude child and handles stdin/child errors safely", async () => {
    const child = () => {
      const proc = new EventEmitter();
      const stdin = new EventEmitter();
      Object.assign(stdin, { writable: true, write: vi.fn() });
      Object.assign(proc, { pid: 1, killed: false, exitCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin, kill: vi.fn() });
      return proc;
    };
    const first = child();
    const second = child();
    const spawnFn = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const bridge = new PersistentClaudeBridge({ spawnFn });
    bridge.start();
    bridge.restart();
    second.stdin.emit("error", new Error("EPIPE"));
    const pending = bridge.sendPrompt("new turn");
    first.emit("close", 1, null);
    first.emit("error", new Error("old child error"));
    first.stdout.emit("data", Buffer.from(JSON.stringify({ type: "result", result: "old" }) + "\n"));
    second.stdout.emit("data", Buffer.from(JSON.stringify({ type: "result", result: "new" }) + "\n"));
    expect((await pending).text).toBe("new");

    const third = child();
    spawnFn.mockReturnValueOnce(third);
    bridge.restart();
    const failing = bridge.sendPrompt("fail turn");
    third.emit("error", new Error("ENOENT"));
    await expect(failing).rejects.toThrow("ENOENT");
    expect(bridge.isRunning()).toBe(false);

    const fourth = child();
    fourth.kill = vi.fn(() => { fourth.killed = true; });
    spawnFn.mockReturnValueOnce(fourth);
    bridge.start();
    const pTrap = bridge.sendPrompt("trapped turn");
    expect(bridge.interrupt()).toBe(true);
    expect(bridge.isRunning()).toBe(true);
    fourth.stdout.emit("data", Buffer.from(JSON.stringify({ type: "result", result: "still-alive" }) + "\n"));
    expect((await pTrap).text).toBe("still-alive");
    expect(spawnFn).toHaveBeenCalledTimes(4);
    bridge.stop();
  });

  it("queues prompts and parses stream-json events in PersistentClaudeBridge", async () => {
    const fakeStdout = new EventEmitter();
    const fakeStderr = new EventEmitter();
    const written = [];
    const fakeProc = new EventEmitter();
    fakeProc.pid = 99999;
    fakeProc.killed = false;
    fakeProc.exitCode = null;
    fakeProc.stdout = fakeStdout;
    fakeProc.stderr = fakeStderr;
    fakeProc.stdin = new EventEmitter();
    fakeProc.stdin.writable = true;
    fakeProc.stdin.write = (line) => written.push(line);
    fakeProc.kill = () => {
      fakeProc.killed = true;
      fakeProc.exitCode = 0;
    };

    const bridge = new PersistentClaudeBridge({
      workDir: process.cwd(),
      permissionMode: "acceptEdits",
      spawnFn: () => fakeProc,
    });
    const progressUpdates = [];
    const promise = bridge.sendPrompt("hello claude", (partial) => progressUpdates.push(partial));

    expect(written.length).toBe(1);
    expect(JSON.parse(written[0])).toEqual({
      type: "user",
      message: { role: "user", content: "hello claude" },
    });

    fakeStdout.emit("data", Buffer.from(JSON.stringify({
      type: "assistant",
      session_id: "sess-abc",
      message: { content: [{ type: "text", text: "working on it" }] },
    }) + "\n"));

    fakeStdout.emit("data", Buffer.from(JSON.stringify({
      type: "result",
      session_id: "sess-abc",
      result: "final answer",
      total_cost_usd: 0.0123,
      duration_ms: 450,
      is_error: false,
    }) + "\n"));

    const res = await promise;
    expect(progressUpdates).toEqual(["working on it"]);
    expect(res.text).toBe("final answer");
    expect(res.sessionId).toBe("sess-abc");
    expect(res.costUsd).toBe(0.0123);
    bridge.stop();
  });

  it("reaps idle Claude and Terminal sessions while skipping busy or flushing chats", async () => {
    const now = Date.now();
    const staleIso = new Date(now - 25 * 60 * 1000).toISOString();
    const freshIso = new Date(now - 2 * 60 * 1000).toISOString();
    const st = globalThis.__9routerTelegramBot || {};
    await formatQuotaReport({ providerFilter: "all", page: 1, force: true });
    expect(await hasFreshQuotaSlice("all", 1)).toBe(true);

    const idleClaude = { stop: vi.fn(), getStatus: () => ({ running: true, busy: false, queued: 0, lastActivityAt: staleIso }) };
    const busyClaude = { stop: vi.fn(), getStatus: () => ({ running: true, busy: true, queued: 1, lastActivityAt: staleIso }) };
    const freshClaude = { stop: vi.fn(), getStatus: () => ({ running: true, busy: false, queued: 0, lastActivityAt: freshIso }) };

    const idleTerm = { stop: vi.fn(), getStatus: () => ({ running: true, lastActivityAt: staleIso }) };
    const flushingTerm = { stop: vi.fn(), getStatus: () => ({ running: true, lastActivityAt: staleIso }) };

    await processUpdate("123456:validTokenABCDEF123456", { message: { chat: { id: 1, type: "private" }, from: { id: 1 }, text: "/start" } });
    const bot = globalThis.__9routerTelegramBot;
    bot.chatModes.set("c-idle", "claude");
    bot.chatModes.set("t-idle", "terminal");
    bot.claudeChats.set("c-idle", idleClaude);
    bot.claudeChats.set("c-busy", busyClaude);
    bot.claudeChats.set("c-fresh", freshClaude);
    bot.terminalChats.set("t-idle", { terminal: idleTerm, unsub: vi.fn(), flushTimer: null, pendingText: "", inFlight: false });
    bot.terminalChats.set("t-busy", { terminal: flushingTerm, unsub: vi.fn(), flushTimer: null, pendingText: "out", inFlight: false });

    const reaped = reapIdleSessions({ maxIdleMs: 20 * 60 * 1000, now });
    expect(reaped).toEqual({ claude: ["c-idle"], terminal: ["t-idle"] });
    expect(idleClaude.stop).toHaveBeenCalledOnce();
    expect(busyClaude.stop).not.toHaveBeenCalled();
    expect(freshClaude.stop).not.toHaveBeenCalled();
    expect(idleTerm.stop).toHaveBeenCalledOnce();
    expect(flushingTerm.stop).not.toHaveBeenCalled();
    expect(bot.chatModes.get("c-idle")).toBe("menu");
    expect(bot.chatModes.get("t-idle")).toBe("menu");
    expect(bot.claudeChats.has("c-idle")).toBe(false);
    expect(bot.terminalChats.has("t-idle")).toBe(false);

    reapIdleSessions({ maxIdleMs: 20 * 60 * 1000, now: now + 60 * 1000 });
    expect(await hasFreshQuotaSlice("all", 1)).toBe(false);
    expect(st).toBeDefined();
  });
});
