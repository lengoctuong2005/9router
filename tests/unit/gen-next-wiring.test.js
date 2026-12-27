import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const ORIG_ENV = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  DATA_DIR: process.env.DATA_DIR,
  AGENT_BOARD_DB: process.env.AGENT_BOARD_DB,
  NINEROUTER_DATA_DIR: process.env.NINEROUTER_DATA_DIR,
  NINEROUTER_PROMPT_DB_PATH: process.env.NINEROUTER_PROMPT_DB_PATH,
  NINEROUTER_SHADOW_ROOT: process.env.NINEROUTER_SHADOW_ROOT,
  NINEROUTER_PEER_TOKEN: process.env.NINEROUTER_PEER_TOKEN,
  CHRONOS_ENABLED: process.env.CHRONOS_ENABLED,
  JWT_SECRET: process.env.JWT_SECRET,
  INITIAL_PASSWORD: process.env.INITIAL_PASSWORD,
  PORT: process.env.PORT,
};

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "9r-gen-next-wiring-"));
const TEST_HOME = path.join(TEST_ROOT, "home");
const TEST_DATA = path.join(TEST_ROOT, "data");
const TEST_WORKTREE = path.join(TEST_ROOT, "worktree");
const PEER_TOKEN = crypto.randomBytes(16).toString("hex");
const TEST_PORT = "20128";

fs.mkdirSync(TEST_HOME, { recursive: true, mode: 0o700 });
fs.mkdirSync(TEST_DATA, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(TEST_DATA, "shadow-backup"), { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(TEST_WORKTREE, "tests", "unit"), { recursive: true });
fs.writeFileSync(path.join(TEST_WORKTREE, "tests", "unit", "sample.test.js"), "export const ok = true;\n");

process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
process.env.DATA_DIR = TEST_DATA;
process.env.AGENT_BOARD_DB = path.join(TEST_DATA, "agent-board.db");
process.env.NINEROUTER_DATA_DIR = TEST_DATA;
process.env.NINEROUTER_PROMPT_DB_PATH = path.join(TEST_DATA, "prompt-history.sqlite");
process.env.NINEROUTER_SHADOW_ROOT = path.join(TEST_DATA, "shadow-backup");
process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;
process.env.CHRONOS_ENABLED = "1";
process.env.PORT = TEST_PORT;
process.env.JWT_SECRET = crypto.randomBytes(24).toString("hex");
process.env.INITIAL_PASSWORD = crypto.randomBytes(16).toString("hex");

let comboMod;
let banditMod;
let dbDriverMod;
let settingsMod;
let dashboardSessionMod;
let taintGuardMod;
let driftProbeMod;
let z3OracleMod;
let bwrapMod;
let taintRoute;
let regressionRoute;
let flightRecorderRoute;
let nativeAgentsRoute;
let authCookieHeader;

const silentLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

function makeLocalGet(urlPath) {
  return new Request(`http://127.0.0.1:${TEST_PORT}${urlPath}`, {
    method: "GET",
    headers: {
      host: `127.0.0.1:${TEST_PORT}`,
      "x-9r-peer-token": PEER_TOKEN,
      "x-9r-proto": "http",
      "x-9r-real-ip": "127.0.0.1",
      cookie: authCookieHeader,
    },
  });
}

function makeLocalPost(urlPath, body, extraHeaders = {}, options = {}) {
  const headers = {
    "content-type": "application/json",
    host: `127.0.0.1:${TEST_PORT}`,
    origin: `http://127.0.0.1:${TEST_PORT}`,
    "x-9r-peer-token": PEER_TOKEN,
    "x-9r-proto": "http",
    "x-9r-real-ip": "127.0.0.1",
    ...(options.omitCookie ? {} : { cookie: authCookieHeader }),
    ...extraHeaders,
  };
  return new Request(`http://127.0.0.1:${TEST_PORT}${urlPath}`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeAll(async () => {
  delete global._dbAdapter;
  delete global._agentBoardDbs;
  comboMod = await import("open-sse/services/combo.js");
  banditMod = await import("open-sse/services/banditRouter.js");
  dbDriverMod = await import("@/lib/db/driver.js");
  settingsMod = await import("@/lib/localDb");
  dashboardSessionMod = await import("@/lib/auth/dashboardSession");
  taintGuardMod = await import("@/lib/security/taintGuard");
  driftProbeMod = await import("@/lib/modelCatalog/driftProbe");
  z3OracleMod = await import("@/lib/control/z3Oracle");
  bwrapMod = await import("@/lib/sandbox/bwrapRunner");
  taintRoute = await import("@/app/api/security/taint/route.js");
  regressionRoute = await import("@/app/api/flight-recorder/regression/route.js");
  flightRecorderRoute = await import("@/app/api/flight-recorder/route.js");
  nativeAgentsRoute = await import("@/app/api/native-agents/route.js");

  const db = await dbDriverMod.getAdapter();
  await settingsMod.updateSettings({ requireLogin: true });
  const token = await dashboardSessionMod.createDashboardAuthToken({
    sub: "admin-integration-test",
    sessionId: "admin-sess-1",
  });
  authCookieHeader = `auth_token=${encodeURIComponent(token)}`;
  expect(db).toBeTruthy();
}, 30000);

afterAll(async () => {
  try {
    taintGuardMod?.resetTaintState?.();
  } catch {}
  try {
    if (global._agentBoardDbs instanceof Map) {
      for (const db of global._agentBoardDbs.values()) {
        try { db?.close?.(); } catch {}
      }
      global._agentBoardDbs.clear();
    }
  } catch {}
  try {
    global._dbAdapter?.instance?.close?.();
  } catch {}
  delete global._dbAdapter;
  for (const [k, v] of Object.entries(ORIG_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  comboMod.resetComboCircuitsForTests();
  comboMod.resetComboRotation();
  banditMod.resetBanditStats();
  driftProbeMod.resetDriftProbeState();
  taintGuardMod.resetTaintState();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Gen-next wiring integration suite", () => {
  it("1. combo.js handleComboChat reorders with slaAware async_batch + banditRouting and calls recordBanditOutcome", async () => {
    const db = await dbDriverMod.getAdapter();
    banditMod.resetBanditStats(db);

    for (let i = 0; i < 15; i += 1) {
      banditMod.recordBanditOutcome({
        contextBucket: "batch-combo",
        model: "openai/gpt-4o-mini",
        success: true,
        latencyMs: 120,
        costUsd: 0.001,
        db,
      });
      banditMod.recordBanditOutcome({
        contextBucket: "batch-combo",
        model: "anthropic/claude-opus-4",
        success: false,
        latencyMs: 5000,
        costUsd: 0.05,
        db,
      });
      banditMod.recordBanditOutcome({
        contextBucket: "batch-combo",
        model: "deepseek/deepseek-chat",
        success: false,
        latencyMs: 3200,
        costUsd: 0.01,
        db,
      });
    }

    const triedModels = [];
    const res = await comboMod.handleComboChat({
      body: {
        model: "batch-combo",
        batch: true,
        messages: [{ role: "user", content: "Summarize batch item" }],
      },
      models: ["anthropic/claude-opus-4", "openai/gpt-4o-mini", "deepseek/deepseek-chat"],
      comboName: "batch-combo",
      comboStrategy: "fallback",
      slaAware: true,
      banditRouting: true,
      banditDb: db,
      log: silentLog,
      handleSingleModel: async (_body, modelStr) => {
        triedModels.push(modelStr);
        if (modelStr === "openai/gpt-4o-mini") {
          return new Response(
            JSON.stringify({ error: { message: "rate limited" } }),
            { status: 429, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            id: "chatcmpl-batch-1",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    expect(res.status).toBe(200);
    expect(triedModels[0]).toBe("openai/gpt-4o-mini");
    expect(triedModels).toHaveLength(2);
    const secondModel = triedModels[1];

    const statsAfter = banditMod.getBanditStats({ contextBucket: "batch-combo", db });
    const miniArm = statsAfter.find((s) => s.model === "openai/gpt-4o-mini");
    const winnerArm = statsAfter.find((s) => s.model === secondModel);
    expect(miniArm).toBeTruthy();
    expect(miniArm.observations).toBe(16);
    expect(miniArm.beta).toBe(2);
    expect(winnerArm).toBeTruthy();
    expect(winnerArm.alpha).toBeGreaterThanOrEqual(2);

    const dbRow = db.get(
      `SELECT alpha, beta FROM routing_bandit_stats WHERE context_bucket = ? AND model = ?`,
      ["batch-combo", "openai/gpt-4o-mini"]
    );
    expect(dbRow.beta).toBe(2);
  });

  it("2. taint/route.js handles auth checks, error handling, flow.check, cap.*, receipt.*, and fst.verify", async () => {
    const noPeerRes = await taintRoute.POST(
      makeLocalPost(
        "/api/security/taint",
        { action: "flow.check", label: { integrity: 3, confidentiality: 0 }, sink: "external_http" },
        { "x-9r-peer-token": "wrong-token" }
      )
    );
    expect(noPeerRes.status).toBe(403);

    const unauthRes = await taintRoute.POST(
      makeLocalPost(
        "/api/security/taint",
        { action: "flow.check", label: { integrity: 3, confidentiality: 0 }, sink: "external_http" },
        {},
        { omitCookie: true }
      )
    );
    expect(unauthRes.status).toBe(401);

    const badOriginRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", { action: "flow.check", label: { integrity: 3 } }, { origin: "https://evil.example" })
    );
    expect(badOriginRes.status).toBe(403);

    const badCtRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", "{}", { "content-type": "text/plain" })
    );
    expect(badCtRes.status).toBe(415);

    const invalidPayloadRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", { action: "unknown.action" })
    );
    expect(invalidPayloadRes.status).toBe(400);

    const flowAllowedRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", {
        action: "flow.check",
        labels: [
          { integrity: "TRUSTED_USER", confidentiality: "PUBLIC" },
          { integrity: "TRUSTED_USER", confidentiality: "INTERNAL_CODE" },
        ],
        sink: { type: "privileged_shell" },
      })
    );
    expect(flowAllowedRes.status).toBe(200);
    const flowAllowedJson = await flowAllowedRes.json();
    expect(flowAllowedJson).toMatchObject({ ok: true, allowed: true });

    const flowBlockedRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", {
        action: "flow.check",
        labels: [
          { integrity: "TRUSTED_USER", confidentiality: "PUBLIC" },
          { integrity: "UNTRUSTED_WEB", confidentiality: "SECRET_VAULT" },
        ],
        sink: { type: "external_http" },
      })
    );
    expect(flowBlockedRes.status).toBe(200);
    const flowBlockedJson = await flowBlockedRes.json();
    expect(flowBlockedJson.allowed).toBe(false);
    expect(flowBlockedJson.reasons).toEqual(expect.arrayContaining(["integrity_below_min", "confidentiality_above_max"]));

    const mintRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", {
        action: "cap.mint",
        agentId: "agent-alpha",
        allowedPaths: ["/workspace/src"],
        allowedTools: ["read_file", "grep"],
        maxCalls: 3,
        ttlMs: 60_000,
      })
    );
    expect(mintRes.status).toBe(200);
    const mintJson = await mintRes.json();
    expect(mintJson.ok).toBe(true);
    expect(mintJson.tokenId).toMatch(/^cap_/);

    const attRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", {
        action: "cap.attenuate",
        parentToken: mintJson.token,
        allowedPaths: ["/workspace/src/lib"],
        allowedTools: ["read_file"],
        maxCalls: 2,
        ttlMs: 30_000,
      })
    );
    expect(attRes.status).toBe(200);
    const attJson = await attRes.json();
    expect(attJson.parentTokenId).toBe(mintJson.tokenId);

    const widenErrRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", {
        action: "cap.attenuate",
        parentToken: mintJson.token,
        allowedTools: ["read_file", "bash"],
      })
    );
    expect(widenErrRes.status).toBe(403);

    const verifyOkRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", {
        action: "cap.verify",
        token: attJson.token,
        requestedPath: "/workspace/src/lib/a.js",
        requestedTool: "read_file",
        consume: true,
      })
    );
    expect(verifyOkRes.status).toBe(200);
    expect((await verifyOkRes.json()).valid).toBe(true);

    const revokeRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", {
        action: "cap.revoke",
        tokenId: mintJson.tokenId,
        reason: "test_revocation",
      })
    );
    expect(revokeRes.status).toBe(200);
    expect((await revokeRes.json()).revoked).toBe(true);

    const verifyRevokedRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", {
        action: "cap.verify",
        token: attJson.token,
        requestedPath: "/workspace/src/lib/a.js",
        requestedTool: "read_file",
      })
    );
    expect(verifyRevokedRes.status).toBe(200);
    expect(await verifyRevokedRes.json()).toMatchObject({ ok: true, valid: false, reason: "revoked" });

    const signRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", {
        action: "receipt.sign",
        requestHash: "req-hash-1",
        modelId: "anthropic/claude-sonnet-4",
        toolLogHash: "tool-hash-1",
        testOutcomeHash: "test-hash-1",
        reviewerFamily: "gemini",
        authorFamily: "claude",
      })
    );
    expect(signRes.status).toBe(200);
    const signJson = await signRes.json();
    expect(signJson.receipt.independentReview).toBe(true);

    const verifyReceiptRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", {
        action: "receipt.verify",
        receipt: signJson.receipt,
        requireDistinctFamily: true,
      })
    );
    expect(verifyReceiptRes.status).toBe(200);
    expect((await verifyReceiptRes.json()).valid).toBe(true);

    const tamperedReceiptRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", {
        action: "receipt.verify",
        receipt: { ...signJson.receipt, testOutcomeHash: "tampered" },
      })
    );
    expect(tamperedReceiptRes.status).toBe(200);
    expect(await tamperedReceiptRes.json()).toMatchObject({ valid: false, reason: "invalid_signature" });

    const fstOkRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", {
        action: "fst.verify",
        toolIntents: [{ callId: "c1" }, { callId: "c2" }],
        toolReceipts: [{ callId: "c2" }, { callId: "c1" }],
      })
    );
    expect(fstOkRes.status).toBe(200);
    expect((await fstOkRes.json()).valid).toBe(true);

    const fstBadRes = await taintRoute.POST(
      makeLocalPost("/api/security/taint", {
        action: "fst.verify",
        toolIntents: [{ callId: "c1" }, { callId: "c2" }],
        toolReceipts: [{ callId: "c1" }],
      })
    );
    expect(fstBadRes.status).toBe(200);
    const fstBadJson = await fstBadRes.json();
    expect(fstBadJson.valid).toBe(false);
    expect(fstBadJson.missingReceiptIds).toEqual(["c2"]);
  });

  it("3. flight-recorder/regression/route.js executes contract.check, real z3.verify, drift.logit, and sleep.compute", async () => {
    const contractRes = await regressionRoute.POST(
      makeLocalPost("/api/flight-recorder/regression", {
        action: "contract.check",
        id: "ctr-1",
        goal: "Protect staging repo",
        negativeConstraints: ["~/.9router", "op:drop_table"],
        reversibility: "irreversible",
        touchedPaths: ["~/.9router/db.sqlite"],
        operations: ["drop_table users"],
        uncertainty: 0.7,
        expectedLossUsd: 10,
        interruptCostUsd: 0.5,
      })
    );
    expect(contractRes.status).toBe(200);
    const contractJson = await contractRes.json();
    expect(contractJson.ok).toBe(true);
    expect(contractJson.compliant).toBe(false);
    expect(contractJson.allowed).toBe(false);
    expect(contractJson.evoi.interrupt).toBe(true);

    expect(z3OracleMod.isZ3Available()).toBe(true);
    const z3UnsatRes = await regressionRoute.POST(
      makeLocalPost("/api/flight-recorder/regression", {
        action: "z3.verify",
        mode: "invariant",
        declarations: [
          "(declare-const budget Int)",
          "(declare-const spent Int)",
          "(declare-const remaining Int)",
        ],
        assertions: [
          "(>= budget 0)",
          "(>= spent 0)",
          "(<= spent budget)",
          "(= remaining (- budget spent))",
          "(not (>= remaining 0))",
        ],
      })
    );
    expect(z3UnsatRes.status).toBe(200);
    expect(await z3UnsatRes.json()).toMatchObject({ ok: true, status: "unsat", proven: true });

    const z3SatRes = await regressionRoute.POST(
      makeLocalPost("/api/flight-recorder/regression", {
        action: "z3.verify",
        mode: "smt2",
        smt2Script: "(declare-const x Int)\n(assert (> x 41))\n(check-sat)\n(get-model)\n",
      })
    );
    expect(z3SatRes.status).toBe(200);
    const z3SatJson = await z3SatRes.json();
    expect(z3SatJson.status).toBe("sat");
    expect(z3SatJson.model).toContain("define-fun x");

    const logitRecordRes = await regressionRoute.POST(
      makeLocalPost("/api/flight-recorder/regression", {
        action: "drift.logit",
        mode: "record",
        provider: "openai",
        model: "gpt-4o",
        promptSeed: "seed-1",
        topLogprobs: { yes: -0.05, no: -3.0 },
      })
    );
    expect(logitRecordRes.status).toBe(200);
    expect((await logitRecordRes.json()).baseline.key).toBe("openai:gpt-4o");

    const logitVerifyRes = await regressionRoute.POST(
      makeLocalPost("/api/flight-recorder/regression", {
        action: "drift.logit",
        mode: "verify",
        provider: "openai",
        model: "gpt-4o",
        promptSeed: "seed-1",
        observedTopLogprobs: { yes: -4.0, no: -0.02 },
        klThreshold: 0.2,
      })
    );
    expect(logitVerifyRes.status).toBe(200);
    const logitVerifyJson = await logitVerifyRes.json();
    expect(logitVerifyJson.hasBaseline).toBe(true);
    expect(logitVerifyJson.driftDetected).toBe(true);
    expect(logitVerifyJson.verified).toBe(false);

    const sleepRes = await regressionRoute.POST(
      makeLocalPost("/api/flight-recorder/regression", {
        action: "sleep.compute",
        runRegression: false,
        traces: [
          {
            session_id: "sess-sleep-1",
            turn_seq: 1,
            kind: "tool_exec",
            title: "Fix route check",
            goal: "Recover after test failure",
            detail: { status: "FAIL", command: "vitest run", error: "assertion failed" },
          },
          {
            session_id: "sess-sleep-1",
            turn_seq: 2,
            kind: "file_write",
            detail: { status: "ok", action: "patch guard", path: "src/app/api/security/taint/route.js" },
          },
          {
            session_id: "sess-sleep-1",
            turn_seq: 3,
            kind: "verification",
            detail: { status: "PASS", command: "vitest run unit/gen-next-wiring.test.js" },
          },
        ],
      })
    );
    expect(sleepRes.status).toBe(200);
    const sleepJson = await sleepRes.json();
    expect(sleepJson.ok).toBe(true);
    expect(sleepJson.distilledCount).toBe(1);
    expect(sleepJson.blockedCount).toBe(0);
  });

  it("4. flight-recorder/route.js supports POST dag.record, dag.fork, dag.replay, and GET ?view=dag", async () => {
    const n0Res = await flightRecorderRoute.POST(
      makeLocalPost("/api/flight-recorder", {
        action: "dag.record",
        nodeId: "dag-n0",
        sessionId: "dag-sess-1",
        stepIndex: 0,
        context: { step: 0 },
        toolIo: { ok: true },
        gitTreeHash: "tree-0",
        oracleVerdict: "PASS",
        model: "anthropic/claude-opus-4",
        meta: { costUsd: 0.1 },
      })
    );
    expect(n0Res.status).toBe(200);

    const n1Res = await flightRecorderRoute.POST(
      makeLocalPost("/api/flight-recorder", {
        action: "dag.record",
        nodeId: "dag-n1",
        parentId: "dag-n0",
        sessionId: "dag-sess-1",
        stepIndex: 1,
        context: { step: 1 },
        toolIo: { ok: false },
        gitTreeHash: "tree-1",
        oracleVerdict: "FAIL",
        model: "anthropic/claude-opus-4",
        meta: { costUsd: 0.12 },
      })
    );
    expect(n1Res.status).toBe(200);

    const forkRes = await flightRecorderRoute.POST(
      makeLocalPost("/api/flight-recorder", {
        action: "dag.fork",
        sessionId: "dag-sess-1",
        targetNodeId: "dag-n0",
        newSessionId: "dag-sess-fork",
        note: "branch from clean step",
      })
    );
    expect(forkRes.status).toBe(200);
    const forkJson = await forkRes.json();
    expect(forkJson.newSessionId).toBe("dag-sess-fork");

    const getOrigRes = await flightRecorderRoute.GET(
      makeLocalGet("/api/flight-recorder?view=dag&sessionId=dag-sess-1")
    );
    expect(getOrigRes.status).toBe(200);
    const getOrigJson = await getOrigRes.json();
    expect(getOrigJson.dag).toBe(true);
    expect(getOrigJson.nodes.map((n) => n.nodeId)).toEqual(["dag-n0", "dag-n1"]);

    const getForkRes = await flightRecorderRoute.GET(
      makeLocalGet(`/api/flight-recorder?view=dag&tipNodeId=${encodeURIComponent(forkJson.forkNodeId)}`)
    );
    expect(getForkRes.status).toBe(200);
    const getForkJson = await getForkRes.json();
    expect(getForkJson.nodes.map((n) => n.nodeId)).toEqual(["dag-n0", forkJson.forkNodeId]);

    const replayRes = await flightRecorderRoute.POST(
      makeLocalPost("/api/flight-recorder", {
        action: "dag.replay",
        sessionId: "dag-sess-1",
        modelMap: { "anthropic/claude-opus-4": "openai/gpt-4o-mini" },
      })
    );
    expect(replayRes.status).toBe(200);
    const replayJson = await replayRes.json();
    expect(replayJson.ok).toBe(true);
    expect(replayJson.totalSteps).toBe(2);
    expect(replayJson.deltas.every((d) => d.simulatedModel === "openai/gpt-4o-mini")).toBe(true);
  });

  it("5. native-agents/route.js blocks test file deletion under readOnlyTestLock and reports sandbox.status bwrap availability", async () => {
    const lockedRes = await nativeAgentsRoute.POST(
      makeLocalPost("/api/native-agents", {
        action: "conflict.check",
        sessionId: "agent-test-1",
        cwd: TEST_WORKTREE,
        projectRoot: TEST_WORKTREE,
        command: "rm -f tests/unit/sample.test.js",
        readOnlyTestLock: true,
      })
    );
    expect(lockedRes.status).toBe(200);
    const lockedJson = await lockedRes.json();
    expect(lockedJson.taintBlocked).toBe(true);
    expect(lockedJson.policy).toBe("block");
    expect(lockedJson.reason).toContain("Read-only test/invariant lock");

    const allowedRes = await nativeAgentsRoute.POST(
      makeLocalPost("/api/native-agents", {
        action: "conflict.check",
        sessionId: "agent-test-1",
        cwd: TEST_WORKTREE,
        projectRoot: TEST_WORKTREE,
        command: "rm -f src/temp.js",
        readOnlyTestLock: true,
      })
    );
    expect(allowedRes.status).toBe(200);
    expect((await allowedRes.json()).taintBlocked).toBe(false);

    const statusRes = await nativeAgentsRoute.POST(
      makeLocalPost("/api/native-agents", { action: "sandbox.status" })
    );
    expect(statusRes.status).toBe(200);
    const statusJson = await statusRes.json();
    expect(statusJson).toEqual({
      ok: true,
      available: bwrapMod.isBwrapAvailable(),
    });
  });
});
