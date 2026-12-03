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

import { escapeHtml, chunkMessage } from "@/lib/telegram/api";
import { isPrivateSender, generatePairingCode, handleTerminalInput, stopTelegramBot } from "@/lib/telegram/botManager";
import { getSettings } from "@/lib/localDb";
import { stripAnsi, PersistentTerminalManager } from "@/lib/telegram/terminalManager";
import { PersistentClaudeBridge } from "@/lib/telegram/claudeBridge";
import {
  formatUsageOverview,
  formatUsageDetails,
  formatRequestLogs,
  formatRequestById,
  formatQuotaReport,
} from "@/lib/telegram/reports";

describe("Telegram Bot Subsystem", () => {
  it("only trusts matching users in private chats and generates strong pairing codes", () => {
    expect(isPrivateSender({ id: 123, type: "private" }, { id: 123 })).toBe(true);
    expect(isPrivateSender({ id: 123, type: "private" }, { id: 456 })).toBe(false);
    expect(isPrivateSender({ id: -123, type: "group" }, { id: -123 })).toBe(false);
    expect(isPrivateSender({ id: 123, type: "private" }, null)).toBe(false);
    expect(generatePairingCode().code).toMatch(/^[A-F0-9]{32}$/);
  });

  it.each(["stop", "revoke"])("does not execute pending terminal input after %s", async (action) => {
    const state = globalThis.__9routerTelegramBot;
    state.running = true;
    const writeLine = vi.spyOn(state.terminal, "writeLine").mockImplementation(() => {});
    let release;
    const pendingSend = new Promise((resolve) => { release = resolve; });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockReturnValueOnce(pendingSend);
    vi.mocked(getSettings).mockResolvedValue({ telegramAllowedChatIds: ["123"] });
    try {
      const pending = handleTerminalInput("test-token", "123", "pwd", {});
      if (action === "stop") stopTelegramBot();
      else vi.mocked(getSettings).mockResolvedValue({ telegramAllowedChatIds: [] });
      release({ ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) });
      await pending;
      expect(writeLine).not.toHaveBeenCalled();
    } finally {
      fetchMock.mockRestore();
      writeLine.mockRestore();
      vi.mocked(getSettings).mockResolvedValue({});
      stopTelegramBot();
    }
  });

  it("escapes HTML and chunks long messages cleanly", () => {
    expect(escapeHtml("<script>&\"test\"")).toBe("&lt;script&gt;&amp;\"test\"");
    const longText = Array.from({ length: 120 }, (_, i) => `line-${i}-${"x".repeat(40)}`).join("\n");
    const chunks = chunkMessage(longText, 1000);
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(1000);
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
      term.writeLine("cd /tmp && pwd");
      await new Promise((resolve) => {
        const start = Date.now();
        const check = () => {
          if (captured.includes("/tmp") || Date.now() - start > 3000) return resolve();
          setTimeout(check, 50);
        };
        check();
      });
      expect(captured).toContain("/tmp");
      expect(term.isRunning()).toBe(true);
    } finally {
      unsub();
      term.stop();
    }
  });

  it("terminates a foreground terminal process on stop", async () => {
    const term = new PersistentTerminalManager({ workDir: process.cwd() });
    let output = "";
    const unsubscribe = term.onOutput((chunk) => { output += chunk; });
    try {
      term.start();
      term.writeLine("sleep 60 & child=$!; printf 'CHILD_PID=%s\\n' \"$child\"; wait $child");
      await vi.waitFor(() => expect(output).toMatch(/CHILD_PID=\d+/), { timeout: 3000 });
      const pid = Number(output.match(/CHILD_PID=(\d+)/)[1]);
      term.stop();
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 });
    } finally {
      unsubscribe();
      term.stop();
    }
  });

  it("formats usage overview, details, requests, single request, and quota reports", async () => {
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

    const single = await formatRequestById("req-12345");
    expect(single.text).toContain("req-12345");
    expect(single.text).toContain("TTFT 110ms");

    const quota = await formatQuotaReport({ providerFilter: "all", page: 1 });
    expect(quota.text).toContain("Main Claude");
    expect(quota.text).toContain("75%");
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
    fakeProc.stdin = {
      writable: true,
      write: (line) => written.push(line),
    };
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
});
