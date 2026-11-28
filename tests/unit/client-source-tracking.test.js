import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { detectClientSource, detectClientTool } from "../../open-sse/utils/clientDetector.js";
import { buildRequestDetail } from "../../open-sse/handlers/chatCore/requestDetail.js";

describe("detectClientSource", () => {
  it("identifies common IDEs, CLIs, and agents from headers or body", () => {
    expect(detectClientSource({ "user-agent": "claude-cli/2.1.0 (external, cli)" })).toBe("Claude Code");
    expect(detectClientSource({ "x-app": "cli" })).toBe("Claude Code");
    expect(detectClientSource({ "x-title": "Hermes Agent", "user-agent": "OpenAI/Python 1.90.0" })).toBe("Hermes");
    expect(detectClientSource({ "http-referer": "https://hermes-agent.nousresearch.com" })).toBe("Hermes");
    expect(detectClientSource({ "user-agent": "Cursor/0.50.0" })).toBe("Cursor");
    expect(detectClientSource({ "x-title": "Cline", "http-referer": "https://cline.bot" })).toBe("Cline");
    expect(detectClientSource({ "x-title": "Roo Code" })).toBe("Roo Code");
    expect(detectClientSource({ "user-agent": "aider/0.86.2" })).toBe("Aider");
    expect(detectClientSource({ "user-agent": "codex-tui/0.40.0" })).toBe("Codex");
    expect(detectClientSource({ originator: "codex_work_desktop" })).toBe("Codex");
    expect(detectClientSource({ "user-agent": "gemini-cli/0.1.0" })).toBe("Gemini CLI");
    expect(detectClientSource({ "user-agent": "GitHubCopilotChat/0.25" })).toBe("Copilot");
    expect(detectClientSource({ "user-agent": "opencode/1.2.0" })).toBe("OpenCode");
    expect(detectClientSource({ "user-agent": "Zed/0.180.0" })).toBe("Zed");
    expect(detectClientSource({ "user-agent": "Windsurf/1.0" })).toBe("Windsurf");
    expect(detectClientSource({}, { userAgent: "antigravity" })).toBe("Antigravity");
  });

  it("handles mixed-case headers, custom X-Title, and generic SDK fallbacks", () => {
    expect(detectClientSource({ "X-Title": "MyCustomIDE\nInjected" })).toBe("MyCustomIDE Injected");
    expect(detectClientSource({ "User-Agent": "OpenAI/Python 1.99.0" })).toBe("Python SDK");
    expect(detectClientSource({ "User-Agent": "undici" })).toBe("Node SDK");
    expect(detectClientSource({ "User-Agent": "curl/8.7.1" })).toBe("curl");
    expect(detectClientSource({})).toBeNull();
  });

  it("keeps detectClientTool native passthrough behavior unchanged", () => {
    expect(detectClientTool({ "user-agent": "claude-cli/2.1.0" })).toBe("claude");
    expect(detectClientTool({ "x-title": "Hermes Agent" })).toBeNull();
  });

  it("attaches client label to buildRequestDetail without leaking clientRawRequest", () => {
    const detail = buildRequestDetail(
      {
        provider: "agy",
        model: "gemini-4-hydrogen-xhigh",
        request: { messages: [] },
      },
      {
        endpoint: "/v1/chat/completions",
        clientRawRequest: {
          headers: {
            "x-title": "Hermes Agent",
            authorization: "auth-placeholder-value",
          },
        },
      }
    );
    expect(detail.client).toBe("Hermes");
    expect(detail.clientRawRequest).toBeUndefined();
    expect(JSON.stringify(detail)).not.toContain("auth-placeholder-value");
  });
});

describe("usageRepo client source persistence", () => {
  const originalDataDir = process.env.DATA_DIR;
  let tempDir;
  let dbMod;
  let usageRepo;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-client-source-"));
    process.env.DATA_DIR = tempDir;
    global._recentRing = { items: [], initialized: false };
    global._apiKeyMapCache = { map: {}, ts: 0 };
    vi.resetModules();
    dbMod = await import("@/lib/db/index.js");
    await dbMod.initDb();
    usageRepo = await import("@/lib/db/repos/usageRepo.js");
  });

  afterAll(() => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  it("persists client into usageHistory.meta and resolves named API keys as fallback", async () => {
    const namedKey = await dbMod.createApiKey("Claude Code", "machine-test");
    const defaultKey = await dbMod.createApiKey("Default Key", "machine-test");
    global._apiKeyMapCache = { map: {}, ts: 0 };

    await usageRepo.saveRequestUsage({
      provider: "agy",
      model: "gemini-4-hydrogen-xhigh",
      tokens: { prompt_tokens: 120, completion_tokens: 40 },
      apiKey: defaultKey.key,
      endpoint: "/v1/chat/completions",
      client: "Hermes",
    });

    await usageRepo.saveRequestUsage({
      provider: "agy",
      model: "gemini-4-neon-xhigh",
      tokens: { prompt_tokens: 300, completion_tokens: 90 },
      apiKey: namedKey.key,
      endpoint: "/v1/messages",
      client: "Python SDK",
    });

    await usageRepo.saveRequestUsage({
      provider: "agy",
      model: "gemini-4-hydrogen-low",
      tokens: { prompt_tokens: 50, completion_tokens: 10 },
      apiKey: defaultKey.key,
      endpoint: "/v1/chat/completions",
      client: null,
    });

    const stats = await usageRepo.getUsageStats("24h");
    const byModelStats = Object.fromEntries(stats.recentRequests.map((r) => [r.model, r.client]));
    expect(byModelStats["gemini-4-hydrogen-xhigh"]).toBe("Hermes");
    expect(byModelStats["gemini-4-neon-xhigh"]).toBe("Claude Code");
    expect(byModelStats["gemini-4-hydrogen-low"]).toBeNull();

    global._recentRing = { items: [], initialized: false };
    const active = await usageRepo.getActiveRequests();
    const byModelActive = Object.fromEntries(active.recentRequests.map((r) => [r.model, r.client]));
    expect(byModelActive["gemini-4-hydrogen-xhigh"]).toBe("Hermes");
    expect(byModelActive["gemini-4-neon-xhigh"]).toBe("Claude Code");
    expect(byModelActive["gemini-4-hydrogen-low"]).toBeNull();
  });
});
