import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "@babel/parser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockAuthorizeAdminRequest = vi.fn();
let capturedExecutorBody = null;
const mockLogLines = [];

vi.mock("@/lib/auth/nativeAdminGuard", () => ({
  authorizeAdminRequest: (...args) => mockAuthorizeAdminRequest(...args),
  jsonResponse: (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    }),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: () => {},
  appendRequestLog: async () => {},
  saveRequestDetail: async () => {},
}));

vi.mock("open-sse/executors/index.js", () => ({
  getExecutor: () => ({
    execute: async (opts) => {
      capturedExecutorBody = opts.body;
      return {
        url: "https://mock.local/v1/chat/completions",
        headers: {},
        response: new Response(
          JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        ),
      };
    },
  }),
}));

const { mergeWithDefaults } = await import("@/lib/db/repos/settingsRepo.js");
const { injectDejaVuHints } = await import("open-sse/rtk/index.js");
const { handleChatCore } = await import("open-sse/handlers/chatCore.js");
const { POST: scopeFencePOST } = await import("@/app/api/native-agents/scope-fence/route.js");
const { GET: queueGET, POST: queuePOST } = await import("@/app/api/native-agents/queue/route.js");
const { POST: nativeAgentsPOST } = await import("@/app/api/native-agents/route.js");
const { closeAgentBoardDb, registerAgent, checkConflicts } = await import("@/lib/agents/agentBoard.js");

function makePngDataUrl(width, height) {
  const buf = Buffer.alloc(24);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf[4] = 0x0d;
  buf[5] = 0x0a;
  buf[6] = 0x1a;
  buf[7] = 0x0a;
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return `data:image/png;base64,${buf.toString("base64")}`;
}

describe("Wave B wiring", () => {
  let tmpDir;
  let prevAgentBoardDb;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedExecutorBody = null;
    mockLogLines.length = 0;
    mockAuthorizeAdminRequest.mockResolvedValue({ ok: true });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave-b-wiring-"));
    prevAgentBoardDb = process.env.AGENT_BOARD_DB;
  });

  afterEach(() => {
    if (prevAgentBoardDb === undefined) {
      delete process.env.AGENT_BOARD_DB;
    } else {
      process.env.AGENT_BOARD_DB = prevAgentBoardDb;
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("includes vision and dejaVu defaults in settingsRepo", () => {
    const merged = mergeWithDefaults({});
    expect(merged.visionTileOptimizerEnabled).toBe(true);
    expect(merged.visionMaxDimension).toBe(1568);
    expect(merged.dejaVuHintEnabled).toBe(true);
  });

  it("re-exports injectDejaVuHints from open-sse/rtk/index.js", () => {
    expect(typeof injectDejaVuHints).toBe("function");
    const body = {
      messages: [
        { role: "tool", is_error: true, content: "Error: connect ECONNREFUSED 127.0.0.1:20128" },
      ],
    };
    const stats = injectDejaVuHints(body);
    expect(stats.injectedCount).toBeGreaterThan(0);
    expect(body.messages[0].content).toContain("[Known Fix Hint]");
  });

  it("enforces auth and scope-fence checks on POST /api/native-agents/scope-fence", async () => {
    mockAuthorizeAdminRequest.mockResolvedValueOnce({
      ok: false,
      response: new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }),
    });
    const unauth = await scopeFencePOST(
      new Request("http://127.0.0.1:20128/api/native-agents/scope-fence", {
        method: "POST",
        body: JSON.stringify({}),
      })
    );
    expect(unauth.status).toBe(401);

    const allowedDir = path.join(tmpDir, "allowed");
    const blockedDir = path.join(tmpDir, "blocked");
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(blockedDir, { recursive: true });

    const res = await scopeFencePOST(
      new Request("http://127.0.0.1:20128/api/native-agents/scope-fence", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectRoot: tmpDir,
          allowedDirs: ["allowed"],
          paths: ["allowed/ok.js", "blocked/nope.js"],
        }),
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.allowed).toBe(false);
    expect(json.violations).toHaveLength(1);
    expect(json.violations[0].path).toBe("blocked/nope.js");
    expect(json.violations[0].reason).toBe("scope_fence");

    const badBodyRes = await scopeFencePOST(
      new Request("http://127.0.0.1:20128/api/native-agents/scope-fence", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(["not", "an", "object"]),
      })
    );
    expect(badBodyRes.status).toBe(400);

    const emptyFenceRes = await scopeFencePOST(
      new Request("http://127.0.0.1:20128/api/native-agents/scope-fence", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectRoot: tmpDir,
          allowedDirs: [],
          paths: ["allowed/ok.js"],
        }),
      })
    );
    expect(emptyFenceRes.status).toBe(400);
  });

  it("supports enqueue, list, claim, complete, and fail on /api/native-agents/queue while stripping HTTP dbPath", async () => {
    const dbPath = path.join(tmpDir, "lounge-queue.db");
    const evilDbPath = path.join(tmpDir, "evil-arbitrary.db");
    process.env.AGENT_BOARD_DB = dbPath;

    mockAuthorizeAdminRequest.mockResolvedValueOnce({
      ok: false,
      response: new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }),
    });
    const unauth = await queueGET(
      new Request(`http://127.0.0.1:20128/api/native-agents/queue?dbPath=${encodeURIComponent(evilDbPath)}`)
    );
    expect(unauth.status).toBe(401);

    const enq1 = await queuePOST(
      new Request("http://127.0.0.1:20128/api/native-agents/queue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "enqueue", title: "Task 1", priority: 5, dbPath: evilDbPath }),
      })
    );
    expect(enq1.status).toBe(200);
    expect(fs.existsSync(evilDbPath)).toBe(false);
    const { task: t1 } = await enq1.json();
    expect(t1.status).toBe("pending");

    const enq2 = await queuePOST(
      new Request("http://127.0.0.1:20128/api/native-agents/queue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "enqueue", title: "Task 2", priority: 1, dbPath: evilDbPath }),
      })
    );
    expect(enq2.status).toBe(200);
    const { task: t2 } = await enq2.json();

    const listRes = await queueGET(
      new Request(`http://127.0.0.1:20128/api/native-agents/queue?dbPath=${encodeURIComponent(evilDbPath)}`)
    );
    expect(listRes.status).toBe(200);
    expect(fs.existsSync(evilDbPath)).toBe(false);
    const listed = await listRes.json();
    expect(listed.tasks).toHaveLength(2);

    const claimRes = await queuePOST(
      new Request("http://127.0.0.1:20128/api/native-agents/queue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "claim", agentId: "worker-a", dbPath: evilDbPath }),
      })
    );
    expect(claimRes.status).toBe(200);
    const claimJson = await claimRes.json();
    expect(claimJson.claimed).toBe(true);
    expect(claimJson.task.id).toBe(t1.id);

    const completeRes = await queuePOST(
      new Request("http://127.0.0.1:20128/api/native-agents/queue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "complete", id: t1.id, result: { ok: true }, dbPath: evilDbPath }),
      })
    );
    expect(completeRes.status).toBe(200);
    const completeJson = await completeRes.json();
    expect(completeJson.task.status).toBe("completed");

    const failRes = await queuePOST(
      new Request("http://127.0.0.1:20128/api/native-agents/queue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "fail", id: t2.id, error: "boom", dbPath: evilDbPath }),
      })
    );
    expect(failRes.status).toBe(200);
    const failJson = await failRes.json();
    expect(failJson.task.status).toBe("failed");
    expect(failJson.task.error).toBe("boom");
    expect(fs.existsSync(evilDbPath)).toBe(false);
  });

  it("wires visionTileOptimizer and dejaVuHint into chatCore and logs DEJAVU", async () => {
    const oversizedImg = makePngDataUrl(2400, 2400);
    const res = await handleChatCore({
      body: {
        model: "gpt-4o",
        stream: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "inspect" },
              { type: "image_url", image_url: { url: oversizedImg, detail: "high" } },
            ],
          },
          { role: "assistant", content: "running" },
          { role: "tool", tool_call_id: "c1", is_error: true, content: "Error: connect ECONNREFUSED 127.0.0.1:9999" },
        ],
      },
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: { apiKey: "sk-test", connectionId: "conn-1" },
      settings: { visionTileOptimizerEnabled: true, visionMaxDimension: 1568, dejaVuHintEnabled: true },
      log: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        line: (_tag, _sym, msg) => mockLogLines.push(msg),
      },
    });

    expect(res.success).toBe(true);
    expect(capturedExecutorBody).toBeTruthy();
    const imgBlock = capturedExecutorBody.messages[0].content.find((b) => b.type === "image_url");
    expect(imgBlock.image_url.detail).toBe("low");
    const toolMsg = capturedExecutorBody.messages.find((m) => m.role === "tool");
    expect(toolMsg.content).toContain("[Known Fix Hint]");
    expect(mockLogLines.some((l) => l.includes("DEJAVU"))).toBe(true);
  });

  it("respects visionTileOptimizerEnabled=false and dejaVuHintEnabled=false in chatCore", async () => {
    const oversizedImg = makePngDataUrl(2400, 2400);
    const res = await handleChatCore({
      body: {
        model: "gpt-4o",
        stream: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: oversizedImg, detail: "high" } },
            ],
          },
          { role: "tool", tool_call_id: "c1", is_error: true, content: "Error: connect ECONNREFUSED 127.0.0.1:9999" },
        ],
      },
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: { apiKey: "sk-test", connectionId: "conn-1" },
      settings: { visionTileOptimizerEnabled: false, dejaVuHintEnabled: false },
      log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    });

    expect(res.success).toBe(true);
    const imgBlock = capturedExecutorBody.messages[0].content.find((b) => b.type === "image_url");
    expect(imgBlock.image_url.detail).toBe("high");
    const toolMsg = capturedExecutorBody.messages.find((m) => m.role === "tool");
    expect(toolMsg.content).not.toContain("[Known Fix Hint]");
  });

  it("enforces agent allowedDirs in agentBoard checkConflicts and /api/native-agents policy=block", async () => {
    const dbPath = path.join(tmpDir, "agent-board-fence.db");
    process.env.AGENT_BOARD_DB = dbPath;
    const allowedDir = path.join(tmpDir, "src");
    const forbiddenDir = path.join(tmpDir, "secrets");
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(forbiddenDir, { recursive: true });

    await registerAgent(
      {
        sessionId: "fence-agent-1",
        harness: "claude",
        cwd: tmpDir,
        projectRoot: tmpDir,
        allowedDirs: ["src"],
      },
      { dbPath }
    );

    const allowedConflicts = await checkConflicts(
      {
        sessionId: "fence-agent-1",
        paths: ["src/ok.js"],
        cwd: tmpDir,
        projectRoot: tmpDir,
      },
      { dbPath }
    );
    expect(allowedConflicts).toEqual([]);

    const blockedConflicts = await checkConflicts(
      {
        sessionId: "fence-agent-1",
        paths: ["secrets/leak.js"],
        cwd: tmpDir,
        projectRoot: tmpDir,
      },
      { dbPath }
    );
    expect(blockedConflicts.some((c) => c.reason === "scope_fence_violation")).toBe(true);

    const routeRes = await nativeAgentsPOST(
      new Request("http://127.0.0.1:20128/api/native-agents", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:20128" },
        body: JSON.stringify({
          action: "conflict.check",
          sessionId: "fence-agent-1",
          paths: ["secrets/leak.js"],
          cwd: tmpDir,
          projectRoot: tmpDir,
        }),
      })
    );
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();
    expect(routeJson.policy).toBe("block");
    expect(routeJson.scopeFenceBlocked).toBe(true);
    expect(routeJson.conflicts.some((c) => c.reason === "scope_fence_violation")).toBe(true);
    await closeAgentBoardDb({ dbPath });
  });

  it("wires LOUNGE Task Queue UI in AgentOfficeStage.js and selectedProject in agents/page.js with zero comments", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const stagePath = path.join(repoRoot, "src/app/(dashboard)/dashboard/agents/components/AgentOfficeStage.js");
    const pagePath = path.join(repoRoot, "src/app/(dashboard)/dashboard/agents/page.js");

    const stageSrc = fs.readFileSync(stagePath, "utf8");
    const pageSrc = fs.readFileSync(pagePath, "utf8");

    const stageAst = parse(stageSrc, { sourceType: "module", plugins: ["jsx"] });
    const pageAst = parse(pageSrc, { sourceType: "module", plugins: ["jsx"] });

    expect(stageAst.comments).toHaveLength(0);
    expect(pageAst.comments).toHaveLength(0);
    expect(stageSrc).toContain("/api/native-agents/queue");
    expect(stageSrc).toContain("LOUNGE Task Queue");
    expect(stageSrc).toContain("Pull Next");
    expect(pageSrc).toContain("selectedProject={selectedProject}");
  });
});
