import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockAuthorizeAdminRequest = vi.fn();
const mockAuthorizeGuideReadOrHook = vi.fn();

const mockDetectOrphans = vi.fn();
const mockMarkStale = vi.fn();
const mockListAgents = vi.fn();
const mockGetPlannedVsActual = vi.fn();
const mockCheckConflicts = vi.fn();
const mockListEvents = vi.fn();
const mockGetBoardSettings = vi.fn();
const mockReadAntigravityLeases = vi.fn();
const mockListAudit = vi.fn();
const mockGetDriftReport = vi.fn();
const mockListRooms = vi.fn();
const mockGetRoom = vi.fn();
const mockListQuarantine = vi.fn();
const mockShadowListBackups = vi.fn();
const mockListPresets = vi.fn();
const mockRegisterAgent = vi.fn();

vi.mock("@/lib/auth/nativeAdminGuard", () => ({
  authorizeAdminRequest: (...args) => mockAuthorizeAdminRequest(...args),
  jsonResponse: (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    }),
}));

vi.mock("@/lib/auth/hookAuth", () => ({
  authorizeGuideReadOrHook: (...args) => mockAuthorizeGuideReadOrHook(...args),
}));

vi.mock("@/lib/agents/agentBoard", () => ({
  registerAgent: (...args) => mockRegisterAgent(...args),
  heartbeat: vi.fn(),
  endAgent: vi.fn(),
  listAgents: (...args) => mockListAgents(...args),
  addClaims: vi.fn(),
  releaseClaims: vi.fn(),
  recordFileEvent: vi.fn(),
  checkConflicts: (...args) => mockCheckConflicts(...args),
  getSettings: (...args) => mockGetBoardSettings(...args),
  setSettings: vi.fn(),
  listEvents: (...args) => mockListEvents(...args),
  getPlannedVsActual: (...args) => mockGetPlannedVsActual(...args),
  getDriftReport: (...args) => mockGetDriftReport(...args),
  readAntigravityLeases: (...args) => mockReadAntigravityLeases(...args),
  detectOrphans: (...args) => mockDetectOrphans(...args),
  markStale: (...args) => mockMarkStale(...args),
  listAudit: (...args) => mockListAudit(...args),
  exportAudit: vi.fn(),
  recordAudit: vi.fn(),
}));

vi.mock("@/lib/agents/meetingRoom", () => ({
  listRooms: (...args) => mockListRooms(...args),
  getRoom: (...args) => mockGetRoom(...args),
  listQuarantine: (...args) => mockListQuarantine(...args),
}));

vi.mock("@/lib/agents/gitContext", () => ({
  resolveGitContext: vi.fn(() => null),
}));

vi.mock("@/lib/agents/shadowBackup", () => ({
  backup: vi.fn(),
  listBackups: (...args) => mockShadowListBackups(...args),
  restore: vi.fn(),
}));

vi.mock("@/lib/agents/shellGuard", () => ({
  classifyShellCommand: vi.fn(() => []),
}));

vi.mock("@/lib/agents/presets", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    listPresets: (...args) => mockListPresets(...args),
  };
});

const boardEvents = await import("@/lib/agents/boardEvents");
const setupManager = await import("@/lib/agents/setupManager");
const streamRoute = await import("@/app/api/native-agents/stream/route");
const mainRoute = await import("@/app/api/native-agents/route");

function makeTmpHome({
  withRust = true,
  withRustMcp = false,
  withRustHub = false,
  withNodeHub = false,
  withCli = true,
  withRustActivity = false,
  withRustGuide = false,
  withRustAutoMode = false,
  withRustPostVerifier = false,
  withRustPretoolGuard = false,
  withRustAgentsCli = false,
  withPythonScripts = true,
} = {}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-setup-test-"));
  const shareDir = path.join(homeDir, ".local", "share", "9router", "agent-board");
  const binDir = path.join(homeDir, ".local", "bin");
  const geminiHooksDir = path.join(homeDir, ".gemini", "hooks");
  const geminiScriptsDir = path.join(homeDir, ".gemini", "scripts");
  fs.mkdirSync(shareDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  if (withPythonScripts) {
    fs.mkdirSync(geminiHooksDir, { recursive: true });
    fs.mkdirSync(geminiScriptsDir, { recursive: true });
  }
  if (withCli) {
    const cliPath = path.join(shareDir, "9router-agents");
    fs.writeFileSync(cliPath, "#!/usr/bin/env node\n", { mode: 0o755 });
  }
  if (withRust) {
    const rustPath = path.join(binDir, "9router-agent-hook");
    fs.writeFileSync(rustPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  if (withRustMcp) {
    const rustMcpPath = path.join(binDir, "9router-agent-mcp");
    fs.writeFileSync(rustMcpPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  if (withRustHub) {
    const rustHubPath = path.join(shareDir, "9router-mcp-hub");
    fs.writeFileSync(rustHubPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  if (withRustActivity) {
    fs.writeFileSync(path.join(shareDir, "9router-activity-hook"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    if (withPythonScripts) {
      fs.writeFileSync(path.join(geminiHooksDir, "activity_logger.py"), "#!/usr/bin/env python3\n");
    }
  }
  if (withRustGuide) {
    fs.writeFileSync(path.join(shareDir, "9router-guide-hook"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    if (withPythonScripts) {
      fs.writeFileSync(path.join(geminiScriptsDir, "hook_9router_guide.py"), "#!/usr/bin/env python3\n");
    }
  }
  if (withRustAutoMode) {
    fs.writeFileSync(path.join(shareDir, "9router-auto-mode"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    if (withPythonScripts) {
      fs.writeFileSync(path.join(geminiHooksDir, "auto_mode_router.py"), "#!/usr/bin/env python3\n");
    }
  }
  if (withRustPostVerifier) {
    fs.writeFileSync(path.join(shareDir, "9router-post-verifier"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    if (withPythonScripts) {
      fs.writeFileSync(path.join(geminiScriptsDir, "hook_post_tool_verifier.py"), "#!/usr/bin/env python3\n");
    }
  }
  if (withRustPretoolGuard) {
    fs.writeFileSync(path.join(shareDir, "9router-pretool-guard"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    if (withPythonScripts) {
      fs.writeFileSync(path.join(geminiHooksDir, "pretooluse_pretool_guard.py"), "#!/usr/bin/env python3\n");
    }
  }
  if (withRustAgentsCli) {
    fs.writeFileSync(path.join(shareDir, "9router-agents-rs"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  if (withNodeHub) {
    const nodeHubDir = path.join(homeDir, ".local", "share", "router-companions", "mcp-stdio-bridge");
    fs.mkdirSync(nodeHubDir, { recursive: true });
    fs.writeFileSync(path.join(nodeHubDir, "hub-client.mjs"), "console.log('hub');\n", {
      mode: 0o755,
    });
  }
  return homeDir;
}

describe("boardEvents, setupManager, SSE stream, and native-agents integration", () => {
  const createdHomes = [];
  const origNativeHome = process.env.NATIVE_CONTROL_HOME;

  beforeEach(() => {
    vi.clearAllMocks();
    boardEvents.resetBoardEventsForTest();
    if (global._agentBoardSweepCache) global._agentBoardSweepCache.clear();
    mockAuthorizeAdminRequest.mockResolvedValue({
      ok: false,
      response: new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    });
    mockAuthorizeGuideReadOrHook.mockResolvedValue({ ok: true });
    mockDetectOrphans.mockResolvedValue({ checked: 0, orphaned: [] });
    mockMarkStale.mockResolvedValue({ checked: 0, markedStale: [] });
    mockListAgents.mockResolvedValue([]);
    mockGetPlannedVsActual.mockResolvedValue({ planned: [], actual: [], drift: [] });
    mockCheckConflicts.mockResolvedValue([]);
    mockListRooms.mockResolvedValue([]);
    mockListEvents.mockResolvedValue([]);
    mockGetBoardSettings.mockResolvedValue({});
    mockReadAntigravityLeases.mockResolvedValue([]);
    mockListAudit.mockResolvedValue([]);
    mockGetDriftReport.mockResolvedValue(null);
    mockShadowListBackups.mockReturnValue([{ id: "bk_test" }]);
    mockListPresets.mockReturnValue([{ preset: "parallel-dev" }]);
  });

  afterEach(() => {
    if (origNativeHome === undefined) {
      delete process.env.NATIVE_CONTROL_HOME;
    } else {
      process.env.NATIVE_CONTROL_HOME = origNativeHome;
    }
    while (createdHomes.length > 0) {
      const dir = createdHomes.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("increments rev and manages subscribers in boardEvents", () => {
    expect(boardEvents.getBoardRev()).toBe(1);
    const received = [];
    const unsub = boardEvents.subscribeBoardEvents((evt) => received.push(evt));
    expect(boardEvents.getSubscriberCount()).toBe(1);

    const emitted = boardEvents.emitBoardEvent({
      action: "agent.register",
      projectRoot: "/tmp/proj",
      sessionId: "s1",
    });
    expect(emitted.rev).toBe(2);
    expect(boardEvents.getBoardRev()).toBe(2);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ rev: 2, action: "agent.register", sessionId: "s1" });

    unsub();
    expect(boardEvents.getSubscriberCount()).toBe(0);
    boardEvents.emitBoardEvent({ action: "agent.end" });
    expect(received).toHaveLength(1);
  });

  it("toggles setup components in isolated temp home while preserving unrelated entries", () => {
    const homeDir = makeTmpHome({ withRust: true, withCli: true });
    createdHomes.push(homeDir);

    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".claude", "settings.json"),
      JSON.stringify({
        theme: "dark",
        hooks: {
          PreToolUse: [
            { matcher: "Bash", hooks: [{ type: "command", command: "echo custom-hook" }] },
          ],
        },
      })
    );

    fs.mkdirSync(path.join(homeDir, ".9router"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".9router", "mcp-servers.json"),
      JSON.stringify({
        servers: {
          "other-mcp": { transport: "stdio", command: "node", args: ["other.js"] },
        },
      })
    );

    const initial = setupManager.getSetupStatus({ homeDir });
    expect(initial.totalCount).toBe(15);
    expect(initial.readyCount).toBe(1);
    expect(initial.rustEngineCount).toBe(0);
    expect(initial.rustEngineTotal).toBe(9);
    expect(initial.components.find((c) => c.id === "prompt_vault")).toMatchObject({
      enabled: true,
      available: true,
      toggleable: true,
      status: "ready",
      detail: "capturing",
    });
    expect(initial.rustBinaryReady).toBe(true);
    expect(initial.rustMcpReady).toBe(false);
    expect(initial.mcpEngine).toBe("none");
    expect(initial.components.find((c) => c.id === "rust_mcp")).toMatchObject({
      enabled: false,
      available: false,
      toggleable: false,
      status: "unavailable",
      detail: "binary missing",
    });

    const claudeOn = setupManager.toggleSetupComponent("claude_hooks", true, { homeDir });
    expect(claudeOn.changed).toBe(true);
    expect(claudeOn.backup).toBeTruthy();
    expect(claudeOn.setup.hookEngine).toBe("rust");
    expect(claudeOn.setup.components.find((c) => c.id === "claude_hooks")?.enabled).toBe(true);

    const claudeRaw = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".claude", "settings.json"), "utf8")
    );
    expect(claudeRaw.theme).toBe("dark");
    expect(claudeRaw.hooks.PreToolUse[0].hooks[0].command).toBe("echo custom-hook");

    const rustOff = setupManager.toggleSetupComponent("rust_hook", false, { homeDir });
    expect(rustOff.changed).toBe(true);
    expect(rustOff.setup.hookEngine).toBe("python");
    expect(rustOff.setup.components.find((c) => c.id === "rust_hook")?.enabled).toBe(false);

    const rustOn = setupManager.toggleSetupComponent("rust_hook", true, { homeDir });
    expect(rustOn.changed).toBe(true);
    expect(rustOn.setup.hookEngine).toBe("rust");

    const mcpOn = setupManager.toggleSetupComponent("mcp_server", true, { homeDir, port: "20199" });
    expect(mcpOn.changed).toBe(true);
    const mcpRaw = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".9router", "mcp-servers.json"), "utf8")
    );
    expect(mcpRaw.servers["other-mcp"]).toBeDefined();
    expect(mcpRaw.servers["agent-board"].env.NINEROUTER_PORT).toBe("20199");

    const mcpOff = setupManager.toggleSetupComponent("mcp_server", false, { homeDir });
    expect(mcpOff.changed).toBe(true);
    const mcpAfterOff = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".9router", "mcp-servers.json"), "utf8")
    );
    expect(mcpAfterOff.servers["other-mcp"]).toBeDefined();
    expect(mcpAfterOff.servers["agent-board"]).toBeUndefined();

    const cliOn = setupManager.toggleSetupComponent("cli_symlink", true, { homeDir });
    expect(cliOn.changed).toBe(true);
    expect(fs.lstatSync(path.join(homeDir, ".local", "bin", "9router-agents")).isSymbolicLink()).toBe(
      true
    );

    const cliOff = setupManager.toggleSetupComponent("cli_symlink", false, { homeDir });
    expect(cliOff.changed).toBe(true);
    expect(fs.existsSync(path.join(homeDir, ".local", "bin", "9router-agents"))).toBe(false);

    const autoAll = setupManager.runAutoSetupAll({ preferRust: true }, { homeDir });
    expect(autoAll.ok).toBe(true);
    expect(autoAll.setup.readyCount).toBe(6);
    expect(autoAll.setup.hookEngine).toBe("rust");

    const pvOff = setupManager.toggleSetupComponent("prompt_vault", false, { homeDir });
    expect(pvOff.changed).toBe(true);
    expect(pvOff.setup.components.find((c) => c.id === "prompt_vault")).toMatchObject({
      enabled: false,
      status: "off",
      detail: "disabled",
    });
    const disabledSentinel = path.join(homeDir, ".9router", "prompt-vault.disabled");
    expect(fs.statSync(disabledSentinel).mode & 0o777).toBe(0o600);

    const pvOn = setupManager.toggleSetupComponent("prompt_vault", true, { homeDir });
    expect(pvOn.changed).toBe(true);
    expect(fs.existsSync(disabledSentinel)).toBe(false);
    expect(pvOn.setup.components.find((c) => c.id === "prompt_vault")?.enabled).toBe(true);
  });

  it("rejects unauthorized SSE stream and pushes events when authorized", async () => {
    const unauth = await streamRoute.GET(new Request("http://127.0.0.1:20128/api/native-agents/stream"));
    expect(unauth.status).toBe(401);

    mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
    const ac = new AbortController();
    const res = await streamRoute.GET(
      new Request("http://127.0.0.1:20128/api/native-agents/stream", { signal: ac.signal })
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain("event: ready");

    boardEvents.emitBoardEvent({ action: "claim.add", sessionId: "s9" });
    const second = await reader.read();
    const text2 = decoder.decode(second.value);
    expect(text2).toContain("event: board");
    expect(text2).toContain("claim.add");

    ac.abort();
    await reader.cancel();
    expect(boardEvents.getSubscriberCount()).toBe(0);
  });

  it("supports GET ?sinceRev fast-path, rev, shadowBackups, and setup in native-agents", async () => {
    const homeDir = makeTmpHome();
    createdHomes.push(homeDir);
    process.env.NATIVE_CONTROL_HOME = homeDir;
    mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });

    const fullRes = await mainRoute.GET(
      new Request("http://127.0.0.1:20128/api/native-agents?force=1")
    );
    expect(fullRes.status).toBe(200);
    const fullJson = await fullRes.json();
    expect(fullJson.rev).toBe(1);
    expect(fullJson.shadowBackups).toEqual([{ id: "bk_test" }]);
    expect(fullJson.setup.totalCount).toBe(15);

    const fastRes = await mainRoute.GET(
      new Request("http://127.0.0.1:20128/api/native-agents?sinceRev=1")
    );
    expect(fastRes.status).toBe(200);
    const fastJson = await fastRes.json();
    expect(fastJson).toEqual({ unchanged: true, rev: 1 });
  });

  it("enforces admin auth and validation on setup.toggle, setup.autoAll, and agent.sweep", async () => {
    const homeDir = makeTmpHome();
    createdHomes.push(homeDir);
    process.env.NATIVE_CONTROL_HOME = homeDir;

    const makePost = (body) =>
      new Request("http://127.0.0.1:20128/api/native-agents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const badComp = await mainRoute.POST(
      makePost({ action: "setup.toggle", component: "rm_rf", enabled: true })
    );
    expect(badComp.status).toBe(400);

    const extraKey = await mainRoute.POST(
      makePost({ action: "setup.autoAll", preferRust: true, evil: 1 })
    );
    expect(extraKey.status).toBe(400);

    const unauthToggle = await mainRoute.POST(
      makePost({ action: "setup.toggle", component: "mcp_server", enabled: true })
    );
    expect(unauthToggle.status).toBe(401);

    mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });

    const okToggle = await mainRoute.POST(
      makePost({ action: "setup.toggle", component: "mcp_server", enabled: true })
    );
    expect(okToggle.status).toBe(200);
    const toggleJson = await okToggle.json();
    expect(toggleJson.ok).toBe(true);
    expect(boardEvents.getBoardRev()).toBe(2);

    const okSweep = await mainRoute.POST(
      makePost({ action: "agent.sweep", projectRoot: "/tmp/proj" })
    );
    expect(okSweep.status).toBe(200);
    expect(boardEvents.getBoardRev()).toBe(3);

    const okAuto = await mainRoute.POST(
      makePost({ action: "setup.autoAll", preferRust: true })
    );
    expect(okAuto.status).toBe(200);
    const autoJson = await okAuto.json();
    expect(autoJson.ok).toBe(true);
    expect(autoJson.setup.readyCount).toBe(6);
    expect(boardEvents.getBoardRev()).toBe(4);
  });

  it("detects and toggles rust_mcp while preserving other mcp-servers.json entries", async () => {
    const homeMissing = makeTmpHome({ withRustMcp: false });
    createdHomes.push(homeMissing);
    expect(() =>
      setupManager.toggleSetupComponent("rust_mcp", true, { homeDir: homeMissing })
    ).toThrow(/not available/i);

    const noopMissing = setupManager.toggleSetupComponent("rust_mcp", false, {
      homeDir: homeMissing,
    });
    expect(noopMissing.changed).toBe(false);

    const homeDir = makeTmpHome({ withRust: true, withRustMcp: true, withCli: true });
    createdHomes.push(homeDir);
    fs.mkdirSync(path.join(homeDir, ".9router"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".9router", "mcp-servers.json"),
      JSON.stringify({
        servers: {
          "other-mcp": { transport: "stdio", command: "node", args: ["other.js"] },
        },
      })
    );

    const initial = setupManager.getSetupStatus({ homeDir });
    expect(initial.totalCount).toBe(15);
    expect(initial.rustMcpReady).toBe(true);
    expect(initial.mcpEngine).toBe("none");
    expect(initial.components.find((c) => c.id === "rust_mcp")).toMatchObject({
      enabled: false,
      available: true,
      toggleable: true,
      status: "off",
    });

    const noopOff = setupManager.toggleSetupComponent("rust_mcp", false, { homeDir });
    expect(noopOff.changed).toBe(false);

    const rustMcpOn = setupManager.toggleSetupComponent("rust_mcp", true, {
      homeDir,
      port: "20188",
    });
    expect(rustMcpOn.changed).toBe(true);
    expect(rustMcpOn.setup.mcpEngine).toBe("rust");
    expect(rustMcpOn.setup.components.find((c) => c.id === "mcp_server")).toMatchObject({
      enabled: true,
      detail: "registered (rust)",
    });
    expect(rustMcpOn.setup.components.find((c) => c.id === "rust_mcp")).toMatchObject({
      enabled: true,
      status: "ready",
      detail: "rust",
    });

    const afterOn = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".9router", "mcp-servers.json"), "utf8")
    );
    expect(afterOn.servers["other-mcp"]).toBeDefined();
    expect(afterOn.servers["agent-board"]).toMatchObject({
      transport: "stdio",
      command: path.join(homeDir, ".local", "bin", "9router-agent-mcp"),
      args: [],
      env: { NINEROUTER_PORT: "20188" },
    });

    const rustMcpOff = setupManager.toggleSetupComponent("rust_mcp", false, { homeDir });
    expect(rustMcpOff.changed).toBe(true);
    expect(rustMcpOff.setup.mcpEngine).toBe("node");
    expect(rustMcpOff.setup.components.find((c) => c.id === "mcp_server")?.detail).toBe(
      "registered (node)"
    );
    expect(rustMcpOff.setup.components.find((c) => c.id === "rust_mcp")).toMatchObject({
      enabled: false,
      status: "off",
      detail: "node",
    });

    const afterOff = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".9router", "mcp-servers.json"), "utf8")
    );
    expect(afterOff.servers["other-mcp"]).toBeDefined();
    expect(afterOff.servers["agent-board"].args[0]).toContain("agent-board-mcp.mjs");
    expect(afterOff.servers["agent-board"].env.NINEROUTER_PORT).toBe("20188");

    const autoAll = setupManager.runAutoSetupAll({ preferRust: true }, { homeDir });
    expect(autoAll.ok).toBe(true);
    expect(autoAll.setup.mcpEngine).toBe("rust");
    expect(autoAll.setup.readyCount).toBe(7);
    expect(autoAll.setup.components.find((c) => c.id === "rust_mcp")?.enabled).toBe(true);

    process.env.NATIVE_CONTROL_HOME = homeDir;
    mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
    const apiOff = await mainRoute.POST(
      new Request("http://127.0.0.1:20128/api/native-agents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "setup.toggle", component: "rust_mcp", enabled: false }),
      })
    );
    expect(apiOff.status).toBe(200);
    const apiOffJson = await apiOff.json();
    expect(apiOffJson.setup.mcpEngine).toBe("node");
  });

  it("detects rust_hub_client, atomically toggles Rust/Node symlinks, refuses non-symlink files, and integrates with runAutoSetupAll", async () => {
    const homeMissing = makeTmpHome({ withRustHub: false, withNodeHub: false });
    createdHomes.push(homeMissing);
    const missingStatus = setupManager.getSetupStatus({ homeDir: homeMissing });
    expect(missingStatus.totalCount).toBe(15);
    expect(missingStatus.hubEngine).toBe("none");
    expect(missingStatus.rustHubReady).toBe(false);
    expect(missingStatus.components.find((c) => c.id === "rust_hub_client")).toMatchObject({
      enabled: false,
      available: false,
      toggleable: false,
      status: "unavailable",
      detail: "binary missing",
    });

    expect(() =>
      setupManager.toggleSetupComponent("rust_hub_client", true, { homeDir: homeMissing })
    ).toThrow(/not available/i);
    expect(() =>
      setupManager.toggleSetupComponent("rust_hub_client", false, { homeDir: homeMissing })
    ).toThrow(/not available/i);

    const autoMissing = setupManager.runAutoSetupAll({ preferRust: true }, { homeDir: homeMissing });
    expect(autoMissing.ok).toBe(true);
    expect(autoMissing.setup.hubEngine).toBe("none");
    expect(autoMissing.results.some((r) => r.component === "rust_hub_client")).toBe(false);

    const homeDir = makeTmpHome({ withRust: true, withRustMcp: true, withRustHub: true, withNodeHub: true, withCli: true });
    createdHomes.push(homeDir);
    const binHubPath = path.join(homeDir, ".local", "bin", "9router-mcp-hub");
    const rustHubPath = path.join(homeDir, ".local", "share", "9router", "agent-board", "9router-mcp-hub");
    const nodeHubPath = path.join(homeDir, ".local", "share", "router-companions", "mcp-stdio-bridge", "hub-client.mjs");

    fs.symlinkSync(nodeHubPath, binHubPath);
    const nodeInitial = setupManager.getSetupStatus({ homeDir });
    expect(nodeInitial.hubEngine).toBe("node");
    expect(nodeInitial.rustHubReady).toBe(true);
    expect(nodeInitial.components.find((c) => c.id === "rust_hub_client")).toMatchObject({
      enabled: false,
      available: true,
      toggleable: true,
      status: "off",
      detail: "node",
    });

    const toggleOn = setupManager.toggleSetupComponent("rust_hub_client", true, { homeDir });
    expect(toggleOn.changed).toBe(true);
    expect(toggleOn.setup.hubEngine).toBe("rust");
    expect(toggleOn.setup.components.find((c) => c.id === "rust_hub_client")).toMatchObject({
      enabled: true,
      status: "ready",
      detail: "rust",
    });
    expect(fs.lstatSync(binHubPath).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(binHubPath)).toBe(rustHubPath);

    const toggleOnIdempotent = setupManager.toggleSetupComponent("rust_hub_client", true, { homeDir });
    expect(toggleOnIdempotent.changed).toBe(false);

    const toggleOff = setupManager.toggleSetupComponent("rust_hub_client", false, { homeDir });
    expect(toggleOff.changed).toBe(true);
    expect(toggleOff.setup.hubEngine).toBe("node");
    expect(fs.lstatSync(binHubPath).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(binHubPath)).toBe(nodeHubPath);

    const toggleOffIdempotent = setupManager.toggleSetupComponent("rust_hub_client", false, { homeDir });
    expect(toggleOffIdempotent.changed).toBe(false);

    const customTarget = path.join(homeDir, "custom-hub");
    fs.writeFileSync(customTarget, "#!/bin/sh\n", { mode: 0o755 });
    fs.unlinkSync(binHubPath);
    fs.symlinkSync(customTarget, binHubPath);
    expect(setupManager.getSetupStatus({ homeDir }).hubEngine).toBe("custom");

    const autoAll = setupManager.runAutoSetupAll({ preferRust: true }, { homeDir });
    expect(autoAll.ok).toBe(true);
    expect(autoAll.setup.hubEngine).toBe("rust");
    expect(autoAll.setup.readyCount).toBe(8);
    expect(autoAll.results.some((r) => r.component === "rust_hub_client")).toBe(true);

    const homeRegular = makeTmpHome({ withRustHub: true, withNodeHub: true });
    createdHomes.push(homeRegular);
    const regularHubPath = path.join(homeRegular, ".local", "bin", "9router-mcp-hub");
    fs.writeFileSync(regularHubPath, "custom-binary-content", { mode: 0o755 });

    const regularStatus = setupManager.getSetupStatus({ homeDir: homeRegular });
    expect(regularStatus.hubEngine).toBe("file");
    expect(regularStatus.components.find((c) => c.id === "rust_hub_client")?.toggleable).toBe(false);

    expect(() =>
      setupManager.toggleSetupComponent("rust_hub_client", true, { homeDir: homeRegular })
    ).toThrow(/non-symlink/i);
    expect(fs.readFileSync(regularHubPath, "utf8")).toBe("custom-binary-content");

    const autoRegular = setupManager.runAutoSetupAll({ preferRust: true }, { homeDir: homeRegular });
    expect(autoRegular.ok).toBe(true);
    expect(autoRegular.setup.hubEngine).toBe("file");
    expect(fs.readFileSync(regularHubPath, "utf8")).toBe("custom-binary-content");
  });

  it("toggles rust_activity_hook, rust_guide_hook, rust_auto_mode, rust_post_verifier, rust_agents_cli, and watchdog_auto", () => {
    const homeMissing = makeTmpHome({ withRust: false, withCli: true });
    createdHomes.push(homeMissing);
    const missingStatus = setupManager.getSetupStatus({ homeDir: homeMissing });
    expect(missingStatus.rustEngineTotal).toBe(9);
    expect(missingStatus.rustEngineCount).toBe(0);
    for (const id of [
      "rust_activity_hook",
      "rust_guide_hook",
      "rust_auto_mode",
      "rust_post_verifier",
      "rust_pretool_guard",
      "rust_agents_cli",
    ]) {
      expect(missingStatus.components.find((c) => c.id === id)).toMatchObject({
        enabled: false,
        available: false,
        toggleable: false,
        status: "unavailable",
        detail: "binary missing",
      });
      expect(() =>
        setupManager.toggleSetupComponent(id, true, { homeDir: homeMissing })
      ).toThrow(/not available/i);
    }

    expect(setupManager.TOGGLEABLE_COMPONENTS.has("watchdog_auto")).toBe(true);
    const origSkip = process.env.NATIVE_PERMISSIONS_SKIP_PROBES;
    process.env.NATIVE_PERMISSIONS_SKIP_PROBES = "1";
    const watchdogRes = setupManager.toggleSetupComponent("watchdog_auto", true, {
      homeDir: homeMissing,
    });
    expect(watchdogRes.ok).toBe(true);
    expect(watchdogRes.changed).toBe(false);
    if (origSkip === undefined) {
      delete process.env.NATIVE_PERMISSIONS_SKIP_PROBES;
    } else {
      process.env.NATIVE_PERMISSIONS_SKIP_PROBES = origSkip;
    }

    const homeDir = makeTmpHome({
      withRust: true,
      withRustMcp: true,
      withRustHub: true,
      withNodeHub: true,
      withCli: true,
      withRustActivity: true,
      withRustGuide: true,
      withRustAutoMode: true,
      withRustPostVerifier: true,
      withRustPretoolGuard: true,
      withRustAgentsCli: true,
    });
    createdHomes.push(homeDir);

    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [
            { matcher: "", hooks: [{ type: "command", command: "python3 ~/.gemini/hooks/auto_mode_router.py" }] },
          ],
          UserPromptSubmit: [
            { matcher: "", hooks: [{ type: "command", command: "python3 ~/.gemini/scripts/hook_9router_guide.py" }] },
          ],
          PreCompact: [
            { matcher: "", hooks: [{ type: "command", command: "python3 ~/.gemini/scripts/hook_9router_guide.py" }] },
          ],
          PostToolUse: [
            { matcher: "Bash", hooks: [{ type: "command", command: "echo keep-me" }] },
            { matcher: "*", hooks: [{ type: "command", command: "python3 ~/.gemini/hooks/activity_logger.py --source claude" }] },
            { matcher: "*", hooks: [{ type: "command", command: "python3 ~/.gemini/scripts/hook_post_tool_verifier.py" }] },
          ],
        },
      }),
      { mode: 0o600 }
    );

    fs.mkdirSync(path.join(homeDir, ".gemini"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".gemini", "settings.json"),
      JSON.stringify({
        hooks: {
          AfterTool: [
            { matcher: "*", hooks: [{ type: "command", command: "python3 ~/.gemini/hooks/activity_logger.py --source gemini" }] },
            { matcher: "*", hooks: [{ type: "command", command: "python3 ~/.gemini/scripts/hook_post_tool_verifier.py" }] },
          ],
        },
      }),
      { mode: 0o600 }
    );

    const before = setupManager.getSetupStatus({ homeDir });
    expect(before.activityEngine).toBe("python");
    expect(before.guideEngine).toBe("python");
    expect(before.autoModeEngine).toBe("python");
    expect(before.postVerifierEngine).toBe("python");
    expect(before.rustEngineCount).toBe(0);

    const actOn = setupManager.toggleSetupComponent("rust_activity_hook", true, { homeDir });
    expect(actOn.changed).toBe(true);
    expect(actOn.backup).toBeTruthy();
    expect(fs.statSync(actOn.backup).mode & 0o777).toBe(0o600);
    expect(actOn.setup.activityEngine).toBe("rust");

    const claudeAfterAct = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".claude", "settings.json"), "utf8")
    );
    expect(claudeAfterAct.hooks.PostToolUse[0].hooks[0].command).toBe("echo keep-me");
    expect(claudeAfterAct.hooks.PostToolUse[1].hooks[0].command).toContain("9router-activity-hook --source claude");

    const actOff = setupManager.toggleSetupComponent("rust_activity_hook", false, { homeDir });
    expect(actOff.changed).toBe(true);
    expect(actOff.setup.activityEngine).toBe("python");

    const guideOn = setupManager.toggleSetupComponent("rust_guide_hook", true, { homeDir });
    expect(guideOn.changed).toBe(true);
    expect(guideOn.setup.guideEngine).toBe("rust");
    const guideOff = setupManager.toggleSetupComponent("rust_guide_hook", false, { homeDir });
    expect(guideOff.changed).toBe(true);
    expect(guideOff.setup.guideEngine).toBe("python");

    const modeOn = setupManager.toggleSetupComponent("rust_auto_mode", true, { homeDir });
    expect(modeOn.changed).toBe(true);
    expect(modeOn.setup.autoModeEngine).toBe("rust");
    const modeOff = setupManager.toggleSetupComponent("rust_auto_mode", false, { homeDir });
    expect(modeOff.changed).toBe(true);
    expect(modeOff.setup.autoModeEngine).toBe("python");

    const verOn = setupManager.toggleSetupComponent("rust_post_verifier", true, { homeDir });
    expect(verOn.changed).toBe(true);
    expect(verOn.setup.postVerifierEngine).toBe("rust");
    const verOff = setupManager.toggleSetupComponent("rust_post_verifier", false, { homeDir });
    expect(verOff.changed).toBe(true);
    expect(verOff.setup.postVerifierEngine).toBe("python");

    const cliRsOn = setupManager.toggleSetupComponent("rust_agents_cli", true, { homeDir });
    expect(cliRsOn.changed).toBe(true);
    expect(cliRsOn.setup.agentsCliEngine).toBe("rust");
    expect(cliRsOn.setup.components.find((c) => c.id === "cli_symlink")?.enabled).toBe(true);
    expect(
      fs.readlinkSync(path.join(homeDir, ".local", "bin", "9router-agents"))
    ).toBe(path.join(homeDir, ".local", "share", "9router", "agent-board", "9router-agents-rs"));

    const cliRsOff = setupManager.toggleSetupComponent("rust_agents_cli", false, { homeDir });
    expect(cliRsOff.changed).toBe(true);
    expect(cliRsOff.setup.agentsCliEngine).toBe("python");
    expect(
      fs.readlinkSync(path.join(homeDir, ".local", "bin", "9router-agents"))
    ).toBe(path.join(homeDir, ".local", "share", "9router", "agent-board", "9router-agents"));

    const autoAll = setupManager.runAutoSetupAll({ preferRust: true }, { homeDir });
    expect(autoAll.ok).toBe(true);
    expect(autoAll.setup.rustEngineCount).toBe(9);
    expect(autoAll.setup.rustEngineTotal).toBe(9);
    expect(autoAll.setup.readyCount).toBe(14);
  });

  it("deduplicates flat-hook Gemini PostToolUse/AfterTool entries and toggles rust_pretool_guard", () => {
    const homeMissing = makeTmpHome({ withRustPretoolGuard: false });
    createdHomes.push(homeMissing);
    expect(() =>
      setupManager.toggleSetupComponent("rust_pretool_guard", true, { homeDir: homeMissing })
    ).toThrow(/not available/i);

    const homeDir = makeTmpHome({
      withRustActivity: true,
      withRustPostVerifier: true,
      withRustPretoolGuard: true,
    });
    createdHomes.push(homeDir);

    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher:
                "Edit|MultiEdit|Write|NotebookEdit|Bash|write_file|edit_file|run_command|replace_file_content|multi_replace_file_content|write_to_file",
              hooks: [{ type: "command", command: "python3 /home/tuong/.gemini/hooks/pretooluse_pretool_guard.py", timeout: 10 }],
            },
          ],
        },
      }),
      { mode: 0o600 }
    );

    fs.mkdirSync(path.join(homeDir, ".gemini"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".gemini", "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher:
                "Edit|MultiEdit|Write|NotebookEdit|Bash|write_file|edit_file|run_command|replace_file_content|multi_replace_file_content|write_to_file",
              command: "python3 /home/tuong/.gemini/hooks/pretooluse_pretool_guard.py",
              description: "PreToolUse write, sandbox, and secret guard",
              timeout: 10,
            },
          ],
          PostToolUse: [
            {
              matcher: "Write|Edit",
              command: "python3 /home/tuong/.gemini/scripts/graph_rag_extractor.py extract",
              timeout: 10,
            },
            {
              matcher: "Write|Edit|MultiEdit",
              command: "python3 /home/tuong/.gemini/scripts/hook_post_tool_verifier.py",
              timeout: 10,
            },
            {
              matcher: "Bash|Edit|Write",
              command: "python3 -I /home/tuong/.gemini/hooks/activity_logger.py --source gemini",
              timeout: 3,
            },
          ],
          AfterTool: [
            {
              matcher: "*",
              hooks: [
                {
                  type: "command",
                  command: path.join(homeDir, ".local", "share", "9router", "agent-board", "9router-activity-hook") + " --source gemini",
                  timeout: 10000,
                },
              ],
            },
            {
              matcher: "*",
              hooks: [
                {
                  type: "command",
                  command: path.join(homeDir, ".local", "share", "9router", "agent-board", "9router-post-verifier"),
                  timeout: 10000,
                },
              ],
            },
          ],
        },
      }),
      { mode: 0o600 }
    );

    const mixedStatus = setupManager.getSetupStatus({ homeDir });
    expect(mixedStatus.activityEngine).toBe("mixed");
    expect(mixedStatus.postVerifierEngine).toBe("mixed");
    expect(mixedStatus.pretoolGuardEngine).toBe("python");

    const actDedup = setupManager.toggleSetupComponent("rust_activity_hook", true, { homeDir });
    expect(actDedup.changed).toBe(true);
    expect(actDedup.backup).toBeTruthy();
    expect(fs.statSync(actDedup.backup).mode & 0o777).toBe(0o600);
    expect(actDedup.setup.activityEngine).toBe("rust");

    const verDedup = setupManager.toggleSetupComponent("rust_post_verifier", true, { homeDir });
    expect(verDedup.changed).toBe(true);
    expect(verDedup.setup.postVerifierEngine).toBe("rust");

    const geminiAfterDedup = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".gemini", "settings.json"), "utf8")
    );
    expect(geminiAfterDedup.hooks.PostToolUse).toHaveLength(1);
    expect(geminiAfterDedup.hooks.PostToolUse[0].command).toContain("graph_rag_extractor.py");
    expect(geminiAfterDedup.hooks.AfterTool).toHaveLength(2);

    const actPy = setupManager.toggleSetupComponent("rust_activity_hook", false, { homeDir });
    expect(actPy.changed).toBe(true);
    expect(actPy.setup.activityEngine).toBe("python");
    const geminiAfterPy = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".gemini", "settings.json"), "utf8")
    );
    expect(geminiAfterPy.hooks.PostToolUse).toHaveLength(1);

    const guardOn = setupManager.toggleSetupComponent("rust_pretool_guard", true, { homeDir });
    expect(guardOn.changed).toBe(true);
    expect(guardOn.backup).toBeTruthy();
    expect(fs.statSync(guardOn.backup).mode & 0o777).toBe(0o600);
    expect(guardOn.setup.pretoolGuardEngine).toBe("rust");

    const geminiGuardOn = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".gemini", "settings.json"), "utf8")
    );
    expect(geminiGuardOn.hooks.PreToolUse[0].command).toContain("9router-pretool-guard");
    expect(geminiGuardOn.hooks.BeforeTool).toBeUndefined();

    const guardOff = setupManager.toggleSetupComponent("rust_pretool_guard", false, { homeDir });
    expect(guardOff.changed).toBe(true);
    expect(guardOff.setup.pretoolGuardEngine).toBe("python");
  });

  it("prevents backup filename collisions, sets Gemini pretool timeout to 10000ms, and cleans missing python fallbacks", () => {
    const homeDir = makeTmpHome({
      withRust: true,
      withRustPretoolGuard: true,
      withPythonScripts: false,
    });
    createdHomes.push(homeDir);

    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".claude", "settings.json"), JSON.stringify({ hooks: {} }));
    fs.mkdirSync(path.join(homeDir, ".gemini"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".gemini", "settings.json"), JSON.stringify({ hooks: {} }));

    setupManager.toggleSetupComponent("claude_hooks", true, { homeDir });
    setupManager.toggleSetupComponent("gemini_hooks", true, { homeDir });

    const backupDir = path.join(homeDir, ".9router", "config-backups");
    const backups = fs.readdirSync(backupDir);
    expect(backups.some((f) => f.startsWith("claude-settings.json."))).toBe(true);
    expect(backups.some((f) => f.startsWith("gemini-settings.json."))).toBe(true);
    expect(backups.length).toBeGreaterThanOrEqual(2);

    const guardOn = setupManager.toggleSetupComponent("rust_pretool_guard", true, { homeDir });
    expect(guardOn.changed).toBe(true);
    const geminiAfterOn = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".gemini", "settings.json"), "utf8")
    );
    const guardEntry = geminiAfterOn.hooks.BeforeTool.find((g) =>
      g.hooks?.some((h) => h.command?.includes("9router-pretool-guard"))
    );
    expect(guardEntry.hooks[0].timeout).toBe(10000);

    const guardOff = setupManager.toggleSetupComponent("rust_pretool_guard", false, { homeDir });
    expect(guardOff.changed).toBe(true);
    const geminiAfterOff = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".gemini", "settings.json"), "utf8")
    );
    expect(
      geminiAfterOff.hooks.BeforeTool.some((g) =>
        g.hooks?.some((h) => h.command?.includes("pretool"))
      )
    ).toBe(false);
    expect(guardOff.setup.pretoolGuardEngine).toBe("none");

    const soloHome = makeTmpHome({
      withRustPretoolGuard: true,
      withPythonScripts: false,
    });
    createdHomes.push(soloHome);
    fs.mkdirSync(path.join(soloHome, ".gemini"), { recursive: true });
    fs.writeFileSync(path.join(soloHome, ".gemini", "settings.json"), JSON.stringify({ hooks: {} }));
    setupManager.toggleSetupComponent("rust_pretool_guard", true, { homeDir: soloHome });
    setupManager.toggleSetupComponent("rust_pretool_guard", false, { homeDir: soloHome });
    const soloAfterOff = JSON.parse(
      fs.readFileSync(path.join(soloHome, ".gemini", "settings.json"), "utf8")
    );
    expect(soloAfterOff.hooks.BeforeTool).toBeUndefined();
  });

  it("returns watchdog enabled false when systemctl exits non-zero and falls back only on ENOENT", () => {
    const homeDir = makeTmpHome();
    createdHomes.push(homeDir);
    const timerDir = path.join(homeDir, ".config", "systemd", "user");
    fs.mkdirSync(timerDir, { recursive: true });
    fs.writeFileSync(path.join(timerDir, "9router-ops-watchdog.timer"), "[Timer]\n");

    const fakeBin = path.join(homeDir, "fake-bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    const origHome = process.env.HOME;
    const origPath = process.env.PATH;
    const origSkip = process.env.NATIVE_PERMISSIONS_SKIP_PROBES;
    delete process.env.NATIVE_CONTROL_HOME;
    delete process.env.NATIVE_PERMISSIONS_SKIP_PROBES;
    process.env.HOME = homeDir;
    process.env.PATH = `${fakeBin}:${origPath || ""}`;

    try {
      const disabledStatus = setupManager.getSetupStatus();
      expect(disabledStatus.components.find((c) => c.id === "watchdog_auto")?.enabled).toBe(false);

      const emptyBin = path.join(homeDir, "empty-bin");
      fs.mkdirSync(emptyBin, { recursive: true });
      process.env.PATH = emptyBin;
      const enoentStatus = setupManager.getSetupStatus();
      expect(enoentStatus.components.find((c) => c.id === "watchdog_auto")?.enabled).toBe(true);
    } finally {
      process.env.HOME = origHome;
      process.env.PATH = origPath;
      if (origSkip !== undefined) {
        process.env.NATIVE_PERMISSIONS_SKIP_PROBES = origSkip;
      }
    }
  });

  it("emits agent.sweep SSE event when runThrottledSweep finds orphans or stale agents", async () => {
    const homeDir = makeTmpHome();
    createdHomes.push(homeDir);
    process.env.NATIVE_CONTROL_HOME = homeDir;
    mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
    mockDetectOrphans.mockResolvedValue({ orphanedCount: 1, orphanedSessions: ["s-orphan"] });
    mockMarkStale.mockResolvedValue({ markedCount: 1, staleSessions: ["s-stale"] });

    const received = [];
    const unsub = boardEvents.subscribeBoardEvents((evt) => received.push(evt));
    try {
      const res = await mainRoute.GET(
        new Request("http://127.0.0.1:20128/api/native-agents?force=1")
      );
      expect(res.status).toBe(200);
      expect(received.some((e) => e.action === "agent.sweep")).toBe(true);
    } finally {
      unsub();
    }
  });

  it("exports transferClaims and detects conflicts on pending_handoff claims", async () => {
    const actualBoard = await vi.importActual("@/lib/agents/agentBoard");
    expect(typeof actualBoard.transferClaims).toBe("function");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-transfer-test-"));
    createdHomes.push(tmpDir);
    const dbPath = path.join(tmpDir, "board.db");
    const targetFile = path.join(tmpDir, "file.js");
    fs.writeFileSync(targetFile, "console.log(1);\n");

    await actualBoard.registerAgent({ sessionId: "s-from", projectRoot: tmpDir, cwd: tmpDir }, { dbPath });
    await actualBoard.registerAgent({ sessionId: "s-to", projectRoot: tmpDir, cwd: tmpDir }, { dbPath });
    await actualBoard.registerAgent({ sessionId: "s-other", projectRoot: tmpDir, cwd: tmpDir }, { dbPath });

    await actualBoard.addClaims("s-from", [targetFile], { kind: "editing", projectRoot: tmpDir }, { dbPath });
    const pendingRes = await actualBoard.transferClaims(
      { fromSession: "s-from", toSession: "s-to", stage: "pending_handoff", paths: [targetFile] },
      { dbPath }
    );
    expect(pendingRes.pendingCount).toBe(1);

    const conflicts = await actualBoard.checkConflicts(
      { sessionId: "s-other", paths: [targetFile], projectRoot: tmpDir },
      { dbPath }
    );
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].otherSessionId).toBe("s-from");

    const acceptedRes = await actualBoard.transferClaims(
      { fromSession: "s-from", toSession: "s-to", stage: "accept_handoff" },
      { dbPath }
    );
    expect(acceptedRes.transferredCount).toBe(1);

    const conflictsAfter = await actualBoard.checkConflicts(
      { sessionId: "s-other", paths: [targetFile], projectRoot: tmpDir },
      { dbPath }
    );
    expect(conflictsAfter).toHaveLength(1);
    expect(conflictsAfter[0].otherSessionId).toBe("s-to");

    await actualBoard.closeAgentBoardDb({ dbPath });
  });
});
