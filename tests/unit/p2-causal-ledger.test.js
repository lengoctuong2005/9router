import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NextResponse } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const fsMod = process.getBuiltinModule("node:fs");
  const osMod = process.getBuiltinModule("node:os");
  const pathMod = process.getBuiltinModule("node:path");
  const root = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "p2-causal-ledger-"));
  process.env.HOME = root;
  process.env.NATIVE_CONTROL_HOME = root;
  process.env.DATA_DIR = pathMod.join(root, "data");
  process.env.AGENT_BOARD_DB = pathMod.join(root, "data", "agent-board.db");
  process.env.NINEROUTER_PROMPT_DB_PATH = pathMod.join(root, "data", "prompt-history.sqlite");
  process.env.NINEROUTER_SHADOW_ROOT = pathMod.join(root, "shadow");
  process.env.CHRONOS_ENABLED = "1";
  process.env.ENABLE_REQUEST_LOGS = "true";
  process.env.OBSERVABILITY_BATCH_SIZE = "1";
  return { root };
});

const mockAuthorizeAdminRequest = vi.fn();

vi.mock("@/lib/auth/nativeAdminGuard", () => ({
  NO_STORE_HEADERS: { "Cache-Control": "no-store" },
  jsonResponse: (body, status = 200) =>
    NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } }),
  authorizeAdminRequest: (...args) => mockAuthorizeAdminRequest(...args),
}));

import {
  createChronosTraceContext,
  extractCausalEnvelope,
  resolveCausalParentId,
} from "open-sse/utils/sessionManager.js";
import {
  getUsageHistoryByCausalKeys,
  saveRequestUsage,
} from "@/lib/db/repos/usageRepo.js";
import {
  __test__ as requestDetailsTest,
  flushRequestDetails,
  getRequestDetailsByCausalKeys,
  saveRequestDetail,
} from "@/lib/db/repos/requestDetailsRepo.js";
import m002 from "@/lib/db/migrations/002-causal-envelope.js";
import {
  closePromptVaultDb,
  getChronosTrace,
  getSessionEntries,
  listChronosTracesForTurn,
  recordChronosCorrelation,
  recordPrompt,
} from "@/lib/prompts/promptVault.js";
import {
  addClaims,
  closeAgentBoardDb,
  getFlightRecorderTimeline,
  recordAudit,
  recordChronosFeedback,
  recordFileEvent,
  registerAgent,
} from "@/lib/agents/agentBoard.js";
import { backup } from "@/lib/agents/shadowBackup.js";
import { recoverToNewCopy } from "@/lib/agents/chronosRecovery.js";
import {
  archiveStaleAsset,
  readCuratorLedger,
  rollbackCuratorOperation,
} from "@/lib/knowledge/curator.js";
import {
  getRecentMeshSignals,
  routePromptContext,
} from "@/lib/knowledge/knowledgeBroker.js";
import { queryUnifiedFlightLedger } from "@/lib/flightRecorder/unifiedLedger.js";
import { updateSettings } from "@/lib/db/index.js";
import { GET as getFlightRecorder, POST as postFlightRecorder } from "@/app/api/flight-recorder/route.js";
import { handleChat } from "@/sse/handlers/chat.js";

describe("P2-2 Unified Causal Keys & Flight Recorder Ledger", () => {
  beforeEach(() => {
    mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
  });

  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    closePromptVaultDb();
    await closeAgentBoardDb({ dbPath: process.env.AGENT_BOARD_DB });
    fs.rmSync(hoisted.root, { recursive: true, force: true });
  });

  it("extracts and normalizes causal keys in sessionManager", () => {
    expect(
      resolveCausalParentId({ "X-9R-Causal-Parent-Id": "  parent-123  " }, {})
    ).toBe("parent-123");
    expect(
      resolveCausalParentId({ "x-causal-parent-id": "parent-456" }, {})
    ).toBe("parent-456");
    expect(
      resolveCausalParentId({}, { causalParentId: "body-parent-789" })
    ).toBe("body-parent-789");

    const ctx = createChronosTraceContext({
      headers: { "x-9r-causal-parent-id": "root-trace-1" },
      body: {},
      sessionId: "sess-a",
    });
    expect(ctx).toBeTruthy();
    expect(ctx.sessionId).toBe("sess-a");
    expect(ctx.causalParentId).toBe("root-trace-1");
    expect(typeof ctx.traceId).toBe("string");

    expect(
      extractCausalEnvelope({
        sessionId: " s1 ",
        trace_id: " t1 ",
        turnSeq: "3",
        causalParentId: "  ",
      })
    ).toEqual({
      session_id: "s1",
      trace_id: "t1",
      turn_seq: 3,
      causal_parent_id: null,
    });
  });

  it("runs 002-causal-envelope migration idempotently on legacy schema", () => {
    const legacyDbPath = path.join(hoisted.root, "legacy-data.sqlite");
    const db = new DatabaseSync(legacyDbPath);
    db.exec(`
      CREATE TABLE usageHistory (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, provider TEXT);
      CREATE TABLE requestDetails (id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, data TEXT NOT NULL);
    `);
    const adapter = {
      all: (sql, params = []) => db.prepare(sql).all(...params),
      exec: (sql) => db.exec(sql),
    };
    m002.up(adapter);
    m002.up(adapter);
    const uhCols = db.prepare("PRAGMA table_info(usageHistory)").all().map((c) => c.name);
    const rdCols = db.prepare("PRAGMA table_info(requestDetails)").all().map((c) => c.name);
    expect(uhCols).toEqual(expect.arrayContaining(["session_id", "trace_id", "turn_seq", "causal_parent_id"]));
    expect(rdCols).toEqual(expect.arrayContaining(["session_id", "trace_id", "turn_seq", "causal_parent_id"]));
    db.close();
  });

  it("correlates all 6 stores with parent->child causal traversal and unified API", async () => {
    const sessionId = "sess-p2-e2e";
    const rootTraceId = "trace-root-001";
    const childTraceId = "trace-child-002";

    const workDir = path.join(hoisted.root, "workspace");
    fs.mkdirSync(workDir, { recursive: true });
    const targetFile = path.join(workDir, "app.js");
    fs.writeFileSync(targetFile, "console.log('v1');\n", "utf8");

    await saveRequestUsage({
      provider: "openai",
      model: "gpt-4o",
      tokens: { prompt_tokens: 100, completion_tokens: 50 },
      timestamp: "2026-11-29T10:00:00.000Z",
      client: "claude",
      sessionId,
      traceId: rootTraceId,
      turnSeq: 1,
      causalParentId: null,
    });

    await saveRequestUsage({
      provider: "anthropic",
      model: "claude-sonnet-4",
      tokens: { prompt_tokens: 200, completion_tokens: 80 },
      timestamp: "2026-11-29T10:00:05.000Z",
      client: "claude",
      chronos: {
        sessionId,
        traceId: childTraceId,
        turnSeq: 2,
        causalParentId: rootTraceId,
      },
    });

    const sanitizedMeta = requestDetailsTest.sanitizeChronosMeta({
      chronos: {
        traceId: childTraceId,
        sessionId,
        turnSeq: 2,
        turnKnown: true,
        causalParentId: rootTraceId,
      },
    });
    expect(sanitizedMeta.causalParentId).toBe(rootTraceId);

    await saveRequestDetail({
      id: "rd-root-1",
      provider: "openai",
      model: "gpt-4o",
      timestamp: "2026-11-29T10:00:00.500Z",
      status: "success",
      cost: 0.0125,
      pxpipe: { tokensSaved: 120 },
      tokens: { prompt_tokens: 100, completion_tokens: 50 },
      request: {},
      response: {},
      chronos: {
        sessionId,
        traceId: rootTraceId,
        turnSeq: 1,
        turnKnown: true,
        causalParentId: null,
      },
    });

    await saveRequestDetail({
      id: "rd-child-2",
      provider: "anthropic",
      model: "claude-sonnet-4",
      timestamp: "2026-11-29T10:00:05.500Z",
      status: "success",
      cost: 0.0275,
      pxpipe: { tokensSaved: 80 },
      tokens: { prompt_tokens: 200, completion_tokens: 80 },
      request: {},
      response: {},
      chronos: {
        sessionId,
        traceId: childTraceId,
        turnSeq: 2,
        turnKnown: true,
        causalParentId: rootTraceId,
      },
    });

    await flushRequestDetails();

    const uhRows = await getUsageHistoryByCausalKeys({ sessionId, traceId: childTraceId });
    expect(uhRows).toHaveLength(1);
    expect(uhRows[0].causal_parent_id).toBe(rootTraceId);

    const rdRows = await getRequestDetailsByCausalKeys({ causalParentId: rootTraceId });
    expect(rdRows).toHaveLength(1);
    expect(rdRows[0].trace_id).toBe(childTraceId);

    const promptRes = recordPrompt({
      sessionId,
      client: "claude",
      workspacePath: workDir,
      model: "gpt-4o",
      promptText: "Implement causal keys across all stores",
      createdAt: Date.parse("2026-11-29T10:00:00.100Z"),
      traceId: rootTraceId,
      causalParentId: null,
      skipFavoritesCapture: true,
    });
    expect(promptRes.inserted).toBe(true);

    const corrRes = recordChronosCorrelation({
      traceId: childTraceId,
      sessionId,
      turnSeq: 2,
      turnEntryId: promptRes.id,
      turnKnown: true,
      client: "claude",
      model: "claude-sonnet-4",
      causalParentId: rootTraceId,
      createdAt: Date.parse("2026-11-29T10:00:05.100Z"),
    });
    expect(corrRes.causalParentId).toBe(rootTraceId);
    expect(getChronosTrace(childTraceId)?.causalParentId).toBe(rootTraceId);
    expect(listChronosTracesForTurn({ sessionId, turnSeq: 2 })[0]?.causalParentId).toBe(rootTraceId);

    await registerAgent({
      sessionId,
      harness: "claude",
      model: "claude-sonnet-4",
      cwd: workDir,
      projectRoot: workDir,
    });
    const claims = await addClaims(sessionId, [targetFile], {
      kind: "editing",
      traceId: childTraceId,
      turnSeq: 2,
      causalParentId: rootTraceId,
    });
    expect(claims[0].trace_id).toBe(childTraceId);
    expect(claims[0].causal_parent_id).toBe(rootTraceId);

    const fileEv = await recordFileEvent({
      sessionId,
      path: targetFile,
      op: "edit",
      tool: "Edit",
      ts: Date.parse("2026-11-29T10:00:06.000Z"),
      traceId: childTraceId,
      turnSeq: 2,
      causalParentId: rootTraceId,
    });
    expect(fileEv.trace_id).toBe(childTraceId);
    expect(fileEv.causal_parent_id).toBe(rootTraceId);

    const auditEv = await recordAudit({
      action: "causal_check",
      actor: "test",
      sessionId,
      projectRoot: workDir,
      ts: Date.parse("2026-11-29T10:00:06.500Z"),
      traceId: childTraceId,
      turnSeq: 2,
      causalParentId: rootTraceId,
    });
    expect(auditEv.trace_id).toBe(childTraceId);
    expect(auditEv.causal_parent_id).toBe(rootTraceId);

    const fbEv = await recordChronosFeedback({
      sessionId,
      model: "claude-sonnet-4",
      verifiedResult: "pass",
      traceId: childTraceId,
      turnSeq: 2,
      causalParentId: rootTraceId,
    });
    expect(fbEv.traceId).toBe(childTraceId);
    expect(fbEv.causalParentId).toBe(rootTraceId);

    const timeline = await getFlightRecorderTimeline({ sessionId });
    expect(timeline.events.some((e) => e.traceId === childTraceId && e.causalParentId === rootTraceId)).toBe(true);

    const bk = backup([targetFile], {
      env: process.env,
      now: Date.parse("2026-11-29T10:00:04.000Z"),
      causalEnvelope: {
        session_id: sessionId,
        trace_id: childTraceId,
        turn_seq: 2,
        causal_parent_id: rootTraceId,
      },
    });
    expect(bk.causalEnvelope?.trace_id).toBe(childTraceId);
    const rec = recoverToNewCopy(bk.id, {
      confirm: true,
      workspaceRoot: workDir,
      env: process.env,
    });
    expect(rec.ok).toBe(true);

    const geminiSkillDir = path.join(hoisted.root, ".gemini", "skills", "stale-skill");
    fs.mkdirSync(geminiSkillDir, { recursive: true });
    fs.writeFileSync(path.join(geminiSkillDir, "SKILL.md"), "# stale\n", "utf8");
    const archived = archiveStaleAsset(
      "stale-skill",
      {
        srcPath: geminiSkillDir,
        reason: "unused",
        sessionId,
        traceId: childTraceId,
        turnSeq: 2,
        causalParentId: rootTraceId,
      },
      process.env
    );
    expect(archived.trace_id).toBe(childTraceId);
    const rb = rollbackCuratorOperation(archived.opId, process.env);
    expect(rb.ok).toBe(true);
    const curatorLedger = readCuratorLedger(process.env);
    expect(curatorLedger).toHaveLength(2);
    expect(curatorLedger[1].causal_parent_id).toBe(rootTraceId);

    routePromptContext({
      sessionId,
      traceId: childTraceId,
      turnSeq: 2,
      causalParentId: rootTraceId,
      prompt: "Check unified causal telemetry signals in knowledge broker",
      env: process.env,
    });
    const signals = getRecentMeshSignals();
    expect(signals[0].trace_id).toBe(childTraceId);
    expect(signals[0].causal_parent_id).toBe(rootTraceId);

    const chronosEventsFile = path.join(process.env.NINEROUTER_SHADOW_ROOT, "chronos-events.jsonl");
    fs.mkdirSync(path.dirname(chronosEventsFile), { recursive: true });
    fs.writeFileSync(
      chronosEventsFile,
      JSON.stringify({
        ts: "2026-11-29T10:00:07.000Z",
        sessionId,
        traceId: childTraceId,
        turnSeq: 2,
        causalParentId: rootTraceId,
        harness: "claude",
        tool: "Edit",
        op: "edit",
        targets: [targetFile],
        tokensSaved: 50,
      }) + "\n",
      "utf8"
    );

    const unifiedByRoot = queryUnifiedFlightLedger({ traceId: rootTraceId });
    expect(unifiedByRoot.missingStores).toEqual([]);
    expect(unifiedByRoot.summary.totalEvents).toBeGreaterThanOrEqual(9);
    expect(unifiedByRoot.summary.chainDepth).toBe(2);
    expect(unifiedByRoot.summary.causalRoots).toContain(rootTraceId);
    const uhAll = await getUsageHistoryByCausalKeys({ sessionId });
    const uhCost = uhAll.reduce((sum, r) => sum + (r.cost || 0), 0);
    expect(unifiedByRoot.summary.totalCostUsd).toBeCloseTo(0.04 + uhCost, 6);
    expect(unifiedByRoot.summary.totalTokensSaved).toBe(250);
    expect(unifiedByRoot.summary.models).toEqual(["claude-sonnet-4", "gpt-4o"]);

    const apiResRoot = await getFlightRecorder(
      new Request(`http://localhost:20128/api/flight-recorder?view=unified&traceId=${rootTraceId}`)
    );
    expect(apiResRoot.status).toBe(200);
    const apiBodyRoot = await apiResRoot.json();
    expect(apiBodyRoot.unified).toBe(true);
    expect(apiBodyRoot.summary.chainDepth).toBe(2);

    const apiResFile = await getFlightRecorder(
      new Request(`http://localhost:20128/api/flight-recorder?filePath=${encodeURIComponent(targetFile)}`)
    );
    expect(apiResFile.status).toBe(200);
    const apiBodyFile = await apiResFile.json();
    expect(apiBodyFile.unified).toBe(true);
    expect(apiBodyFile.events.some((e) => e.store === "shadowBackup")).toBe(true);
    expect(apiBodyFile.events.some((e) => e.store === "agentBoard.file_events")).toBe(true);

    const emptyRoot = path.join(hoisted.root, "empty-env");
    fs.mkdirSync(emptyRoot, { recursive: true });
    const failOpen = queryUnifiedFlightLedger({
      traceId: "non-existent",
      env: {
        HOME: emptyRoot,
        NATIVE_CONTROL_HOME: emptyRoot,
        DATA_DIR: path.join(emptyRoot, "data"),
        AGENT_BOARD_DB: path.join(emptyRoot, "agent-board.db"),
        NINEROUTER_PROMPT_DB_PATH: path.join(emptyRoot, "prompt.sqlite"),
        NINEROUTER_SHADOW_ROOT: path.join(emptyRoot, "shadow"),
      },
    });
    expect(failOpen.events).toEqual([]);
    expect(failOpen.missingStores.length).toBe(6);
  });

  it("rejects symlinked JSONL logs and shadow backup manifests in unified ledger", () => {
    const symRoot = path.join(hoisted.root, "sym-env");
    const symHome = path.join(symRoot, "home");
    const symShadow = path.join(symRoot, "shadow");
    const symRouterDir = path.join(symHome, ".9router");
    const symManifestDir = path.join(symShadow, "2026-11-29", "bk-sym");
    fs.mkdirSync(symRouterDir, { recursive: true });
    fs.mkdirSync(symManifestDir, { recursive: true });

    const realCurator = path.join(symRoot, "real-curator.jsonl");
    fs.writeFileSync(
      realCurator,
      JSON.stringify({ ts: "2026-11-29T12:00:00.000Z", action: "archive", traceId: "sym-trace-1" }) + "\n"
    );
    fs.symlinkSync(realCurator, path.join(symRouterDir, "curator-ledger.jsonl"));

    const realEvents = path.join(symRoot, "real-events.jsonl");
    fs.writeFileSync(
      realEvents,
      JSON.stringify({ ts: "2026-11-29T12:00:01.000Z", op: "edit", traceId: "sym-trace-2" }) + "\n"
    );
    fs.symlinkSync(realEvents, path.join(symShadow, "chronos-events.jsonl"));

    const realManifest = path.join(symRoot, "real-manifest.json");
    fs.writeFileSync(
      realManifest,
      JSON.stringify({
        id: "bk-sym",
        date: "2026-11-29",
        createdAt: "2026-11-29T12:00:02.000Z",
        causalEnvelope: { trace_id: "sym-trace-3" },
        files: [],
      })
    );
    fs.symlinkSync(realManifest, path.join(symManifestDir, "manifest.json"));

    const res = queryUnifiedFlightLedger({
      env: {
        HOME: symHome,
        NATIVE_CONTROL_HOME: symHome,
        DATA_DIR: path.join(symRoot, "data"),
        AGENT_BOARD_DB: path.join(symRoot, "agent-board.db"),
        NINEROUTER_PROMPT_DB_PATH: path.join(symRoot, "prompt.sqlite"),
        NINEROUTER_SHADOW_ROOT: symShadow,
      },
    });
    expect(res.events).toEqual([]);
  });

  it("POST /api/flight-recorder accepts traceId, turnSeq, and causalParentId", async () => {
    const res = await postFlightRecorder(
      new Request("http://localhost:20128/api/flight-recorder", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-post-causal",
          model: "gpt-4o",
          verifiedResult: "pass",
          traceId: "trace-post-2",
          turnSeq: 4,
          causalParentId: "trace-post-1",
        }),
      })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.traceId).toBe("trace-post-2");
    expect(body.causalParentId).toBe("trace-post-1");
  });

  it.each([
    ["messages", "1", false],
    ["input", "1", false],
    ["messages", "0", false],
    ["input", "0", false],
    ["messages", "0", true],
  ])("handleChat correlates %s when capture=%s and hook=%s", async (shape, optIn, hook) => {
    vi.stubEnv("CHRONOS_CAPTURE_PROMPTS", optIn);
    await updateSettings({ requireApiKey: false });
    const sessionId = `sess-gateway-${shape}-${optIn}-${hook}`;
    const content = "Correlate synthetic prompt";
    if (hook) recordPrompt({ sessionId, client: "claude", promptText: content });
    const headers = {
      "content-type": "application/json",
      "x-9r-session-id": sessionId,
      "x-9r-causal-parent-id": "trace-chat-parent-1",
      ...(hook ? { "user-agent": "claude-code" } : {}),
    };
    const body = { model: "test-no-upstream/offline", [shape]: [{ role: "user", content }] };
    const endpoint = shape === "input" ? "/v1/responses" : "/v1/chat/completions";
    const raw = { endpoint, body, headers };
    const req = new Request(`http://localhost:20128${endpoint}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    expect((await handleChat(req, raw)).status).toBe(404);
    const hasTurn = hook || optIn === "1";
    await vi.waitFor(() => expect(getChronosTrace(raw.chronos.traceId)).toMatchObject({
      sessionId,
      turnSeq: hasTurn ? 1 : null,
      turnKnown: hasTurn,
      causalParentId: "trace-chat-parent-1",
    }));
    const { entries } = getSessionEntries({ sessionId });
    expect(entries.map((entry) => entry.prompt_text)).toEqual(hasTurn ? [content] : []);
  });

  it("deduplicates shutdown listeners across 12 module reloads while flushing all pending buffers", async () => {
    const events = ["beforeExit", "SIGINT", "SIGTERM", "exit"];
    const baseCounts = Object.fromEntries(events.map((ev) => [ev, process.listenerCount(ev)]));

    vi.stubEnv("OBSERVABILITY_BATCH_SIZE", "50");
    vi.stubEnv("OBSERVABILITY_FLUSH_INTERVAL_MS", "60000");

    const instances = [];
    for (let i = 0; i < 12; i++) {
      vi.resetModules();
      instances.push(await import("@/lib/db/repos/requestDetailsRepo.js"));
    }

    for (const ev of events) {
      expect(process.listenerCount(ev)).toBe(baseCounts[ev]);
    }

    await instances[0].saveRequestDetail({
      id: "rd-reload-0",
      provider: "openai",
      model: "gpt-4o",
      status: "success",
      tokens: {},
      request: {},
      response: {},
    });
    await instances[instances.length - 1].saveRequestDetail({
      id: "rd-reload-11",
      provider: "openai",
      model: "gpt-4o",
      status: "success",
      tokens: {},
      request: {},
      response: {},
    });

    expect(await instances[0].getRequestDetailById("rd-reload-0")).toBeNull();
    expect(await instances[instances.length - 1].getRequestDetailById("rd-reload-11")).toBeNull();

    const registry = globalThis[Symbol.for("9router.requestDetailsRepo.shutdownRegistry")];
    expect(process.listeners("beforeExit")[0]).toBe(registry.flushAll);
    await registry.flushAll();

    expect(await instances[0].getRequestDetailById("rd-reload-0")).not.toBeNull();
    expect(await instances[instances.length - 1].getRequestDetailById("rd-reload-11")).not.toBeNull();
  });
});
