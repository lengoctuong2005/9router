import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "9router-gen-next-cp-"));
const tempDataDir = path.join(tempRoot, "data");
const tempBoardDbPath = path.join(tempRoot, "agent-board.sqlite");
fs.mkdirSync(tempDataDir, { recursive: true, mode: 0o700 });

const savedEnv = {
  DATA_DIR: process.env.DATA_DIR,
  AGENT_BOARD_DB: process.env.AGENT_BOARD_DB,
  JWT_SECRET: process.env.JWT_SECRET,
  NINEROUTER_PEER_TOKEN: process.env.NINEROUTER_PEER_TOKEN,
  PORT: process.env.PORT,
  NINEROUTER_ROLE: process.env.NINEROUTER_ROLE,
  NINEROUTER_PUBLIC_PORT: process.env.NINEROUTER_PUBLIC_PORT,
  GEN_NEXT_ADMIN_ORIGIN: process.env.GEN_NEXT_ADMIN_ORIGIN,
  COMBOS_ADMIN_ORIGIN: process.env.COMBOS_ADMIN_ORIGIN,
  ADMIN_ORIGIN: process.env.ADMIN_ORIGIN,
  BASE_URL: process.env.BASE_URL,
  NEXT_PUBLIC_BASE_URL: process.env.NEXT_PUBLIC_BASE_URL,
};

process.env.DATA_DIR = tempDataDir;
process.env.AGENT_BOARD_DB = tempBoardDbPath;
delete process.env.JWT_SECRET;
delete process.env.GEN_NEXT_ADMIN_ORIGIN;
delete process.env.COMBOS_ADMIN_ORIGIN;
delete process.env.ADMIN_ORIGIN;
delete process.env.BASE_URL;
delete process.env.NEXT_PUBLIC_BASE_URL;
process.env.NINEROUTER_PEER_TOKEN = crypto.randomBytes(24).toString("hex");
process.env.PORT = "20128";

const { getSettings, updateSettings } = await import("@/lib/localDb");
const { getAdapter } = await import("@/lib/db/driver.js");
const {
  reserveBudgetSlot,
  resetAtomicBudgetState,
} = await import("@/lib/budget/atomicBudget.js");
const { recordDagNode } = await import("@/lib/chronos/executionDag.js");
const {
  recordSessionTaint,
  requestDestructiveApproval,
  resetTaintState,
} = await import("@/lib/security/taintGuard.js");
const { PASSWORD_POLICY_VERSION, createDashboardAuthToken } = await import("@/lib/auth/dashboardSession");
const { isDirectLoopbackRequest } = await import("@/lib/auth/hookAuth");
const {
  getBanditStatsSnapshot,
  rankModelsWithBandit,
  recordBanditOutcome,
  resetBanditStats,
} = await import("open-sse/services/banditRouter.js");
const { handleComboChat, resetComboCircuitsForTests } = await import("open-sse/services/combo.js");
const { runTournamentArbiter } = await import("open-sse/services/fusionAgentic.js");
const {
  clearCacheRoi,
  getCacheRoiSnapshot,
  recordStageCompression,
} = await import("open-sse/rtk/cacheRoi.js");
const {
  clearLocalDedupCache,
  getCachedOrExecute,
  getLocalDedupStats,
} = await import("open-sse/services/localDedupCache.js");
const {
  getDriftSummary,
  recordLogitBaseline,
  resetDriftProbeState,
  shouldPenalizeModelForRequest,
  verifyLogitSpotProof,
} = await import("@/lib/modelCatalog/driftProbe.js");
const { buildPresetItems } = await import("@/lib/comboPresets");
const { GET: genNextGET, POST: genNextPOST } = await import("@/app/api/gen-next/route");
const { GET: presetsGET, POST: presetsPOST } = await import("@/app/api/combos/presets/route");
const { POST: dagPOST } = await import("@/app/api/native-agents/dag/route");
const { GET: regressionGET } = await import("@/app/api/flight-recorder/regression/route");

const LOOPBACK_ORIGIN = "http://127.0.0.1:20128";
const STRONG_FIXTURE_INPUT = `fixture-${crypto.randomUUID()}`;
let validSessionCookie;

function restoreEnvKey(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function makeLoopbackRequest(
  urlPath,
  {
    method = "POST",
    body,
    includePeer = true,
    includeOrigin = method !== "GET",
    includeCookie = true,
    contentType = body !== undefined ? "application/json" : null,
    headers = {},
    port = "20128",
  } = {}
) {
  const origin = `http://127.0.0.1:${port}`;
  const reqHeaders = new Headers();
  if (includePeer) {
    reqHeaders.set("host", `127.0.0.1:${port}`);
    reqHeaders.set("x-9r-proto", "http");
    reqHeaders.set("x-9r-peer-token", process.env.NINEROUTER_PEER_TOKEN);
    reqHeaders.set("x-9r-real-ip", "127.0.0.1");
  }
  if (includeOrigin) {
    reqHeaders.set("origin", origin);
  }
  if (includeCookie && validSessionCookie) {
    reqHeaders.set("cookie", `auth_token=${validSessionCookie}`);
  }
  if (contentType) {
    reqHeaders.set("content-type", contentType);
  }
  for (const [k, v] of Object.entries(headers)) {
    reqHeaders.set(k, v);
  }
  const init = { method, headers: reqHeaders };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  return new Request(`${origin}${urlPath}`, init);
}

function createTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(tempRoot, "arbiter-repo-"));
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@9router.local"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "9Router Test"], { cwd: dir, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "app.txt"), "base-line\n", "utf8");
  execFileSync("git", ["add", "app.txt"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
  return dir;
}

beforeAll(async () => {
  const strongHash = await bcrypt.hash(STRONG_FIXTURE_INPUT, 10);
  validSessionCookie = await createDashboardAuthToken({ authenticated: true });
  await updateSettings({
    requireLogin: true,
    authMode: "password",
    password: strongHash,
    passwordPolicyVersion: PASSWORD_POLICY_VERSION,
  });
});

beforeEach(() => {
  resetBanditStats();
  resetDriftProbeState();
  resetComboCircuitsForTests();
  clearCacheRoi();
  clearLocalDedupCache();
  resetAtomicBudgetState();
  resetTaintState();
});

afterAll(() => {
  try {
    global._dbAdapter?.instance?.close?.();
  } catch {}
  delete global._dbAdapter;
  for (const [key, val] of Object.entries(savedEnv)) {
    restoreEnvKey(key, val);
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("BanditRouter async_batch SLA weights, snapshot, and scoped reset", () => {
  it("optimizes cost for async_batch identically to batch and supports snapshot + comboKey reset", async () => {
    const db = await getAdapter();
    for (let i = 0; i < 15; i += 1) {
      recordBanditOutcome({
        contextBucket: "batch-combo",
        model: "openai/gpt-fast-expensive",
        success: true,
        latencyMs: 200,
        costUsd: 0.08,
        db,
      });
      recordBanditOutcome({
        contextBucket: "batch-combo",
        model: "agy/gemini-4-hydrogen-medium",
        success: true,
        latencyMs: 6500,
        costUsd: 0.002,
        db,
      });
    }
    recordBanditOutcome({
      contextBucket: "other-combo",
      model: "cc/claude-opus-5-5",
      success: true,
      latencyMs: 300,
      costUsd: 0.02,
      db,
    });

    const ranked = rankModelsWithBandit({
      models: ["openai/gpt-fast-expensive", "agy/gemini-4-hydrogen-medium"],
      contextBucket: "batch-combo",
      slaClass: "async_batch",
      rng: () => 0.5,
      db,
    });
    expect(ranked[0].model).toBe("agy/gemini-4-hydrogen-medium");

    const snap = getBanditStatsSnapshot(db);
    expect(snap.length).toBe(3);

    const missingTableSnap = getBanditStatsSnapshot({
      all() {
        throw new Error("no such table: routing_bandit_stats");
      },
    });
    expect(Array.isArray(missingTableSnap)).toBe(true);

    const scopedReset = resetBanditStats(db, "batch-combo");
    expect(scopedReset.deleted).toBe(2);
    const remaining = getBanditStatsSnapshot(db);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].contextBucket).toBe("other-combo");

    const fullReset = resetBanditStats(db);
    expect(fullReset.deleted).toBe(1);
    expect(getBanditStatsSnapshot(db)).toEqual([]);
  });
});

describe("DriftProbe logitDrift penalty and non-bandit combo deprioritization", () => {
  it("penalizes logit-drifted models with reason logit-drift and deprioritizes them in fallback combos", async () => {
    recordLogitBaseline({
      provider: "openai",
      model: "gpt-drifted",
      promptSeed: "spot-1",
      topLogprobs: { yes: Math.log(0.95), no: Math.log(0.05) },
    });
    const proof = verifyLogitSpotProof({
      provider: "openai",
      model: "gpt-drifted",
      promptSeed: "spot-1",
      observedTopLogprobs: { yes: Math.log(0.05), no: Math.log(0.95) },
      klThreshold: 0.25,
    });
    expect(proof.driftDetected).toBe(true);

    const decision = shouldPenalizeModelForRequest("openai", "gpt-drifted", {});
    expect(decision).toEqual({ penalize: true, penalized: true, reason: "logit-drift" });

    const summary = getDriftSummary();
    expect(summary.overrides.some((o) => o.key === "openai:gpt-drifted")).toBe(true);
    expect(summary.logitProofs.some((p) => p.key === "openai:gpt-drifted" && p.logitDrift)).toBe(true);

    const attempted = [];
    const res = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }], stream: false },
      models: ["openai/gpt-drifted", "agy/gemini-4-hydrogen-medium"],
      comboName: "fallback-drift-test",
      comboStrategy: "fallback",
      banditRouting: false,
      log: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
      driftChecker: (item) => {
        const idx = item.indexOf("/");
        return shouldPenalizeModelForRequest(item.slice(0, idx), item.slice(idx + 1), {});
      },
      handleSingleModel: async (_body, modelStr) => {
        attempted.push(modelStr);
        return new Response(
          JSON.stringify({ choices: [{ message: { content: `ok:${modelStr}` }, finish_reason: "stop" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });
    expect(res.ok).toBe(true);
    expect(attempted[0]).toBe("agy/gemini-4-hydrogen-medium");
  });
});

describe("FusionAgentic redTeamBounty blocks applyWinner on confirmed failure", () => {
  it("refuses to apply winning patch when red-team breaker confirms a failure", async () => {
    const repoRoot = createTempGitRepo();
    const diff = [
      "diff --git a/app.txt b/app.txt",
      "--- a/app.txt",
      "+++ b/app.txt",
      "@@ -1 +1 @@",
      "-base-line",
      "+buggy-change",
    ].join("\n");

    const outcome = await runTournamentArbiter({
      candidates: [{ model: "agy/gemini-4-neon-high", diff, testPassed: true, lintPassed: true }],
      repoRoot,
      applyWinner: true,
      redTeamBounty: {
        breakerCandidates: [
          { model: "cc/claude-fable-5-2", test: "assert(false)", predictedProb: 0.9 },
        ],
        runBreakerFn: async () => ({ reproduced: true }),
      },
    });

    expect(outcome.applied).toBe(false);
    expect(outcome.blockedByRedTeam).toBe(true);
    expect(outcome.reason).toBe("blocked_by_red_team");
    expect(outcome.bountyResult?.hasConfirmedFailure).toBe(true);
    expect(fs.readFileSync(path.join(repoRoot, "app.txt"), "utf8")).toBe("base-line\n");
  });
});

describe("/api/gen-next unified control plane", () => {
  it("enforces admin auth/origin and Content-Type 415 guards", async () => {
    const unauthGet = await genNextGET(
      makeLoopbackRequest("/api/gen-next", { method: "GET", includeCookie: false })
    );
    expect(unauthGet.status).toBe(401);

    const noOriginPost = await genNextPOST(
      makeLoopbackRequest("/api/gen-next", {
        method: "POST",
        includeOrigin: false,
        body: { action: "cacheRoi.reset" },
      })
    );
    expect(noOriginPost.status).toBe(403);

    const wrongCt = await genNextPOST(
      makeLoopbackRequest("/api/gen-next", {
        method: "POST",
        contentType: "text/plain",
        body: JSON.stringify({ action: "cacheRoi.reset" }),
      })
    );
    expect(wrongCt.status).toBe(415);
    expect(wrongCt.headers.get("cache-control")).toBe("no-store");
  });

  it("returns aggregated GET snapshot with no-store and supports POST operational actions", async () => {
    const getRes = await genNextGET(makeLoopbackRequest("/api/gen-next", { method: "GET" }));
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    const snap = await getRes.json();
    expect(snap.ok).toBe(true);
    expect(snap.gemini4.crew).toHaveLength(4);
    expect(snap.gemini4.guardrails.carbonMaxThinkingLevel).toBe("high");
    expect(snap.routing.slaClasses).toEqual(["interactive", "async_batch"]);
    expect(typeof snap.security.vault.encrypted).toBe("number");
    expect(typeof snap.security.vault.plaintext).toBe("number");
    expect(typeof snap.chronos.regressionFixturesCount).toBe("number");

    const dstRes1 = await genNextPOST(
      makeLoopbackRequest("/api/gen-next", {
        body: { action: "dst.run", seed: 1337, scenario: "rate-limit-fallback" },
      })
    );
    expect(dstRes1.status).toBe(200);
    const dst1 = await dstRes1.json();
    const dstRes2 = await genNextPOST(
      makeLoopbackRequest("/api/gen-next", {
        body: { action: "dst.run", seed: 1337, scenario: "rate-limit-fallback" },
      })
    );
    const dst2 = await dstRes2.json();
    expect(dst1.simulation.traceDigest).toBe(dst2.simulation.traceDigest);

    const simRes = await genNextPOST(
      makeLoopbackRequest("/api/gen-next", {
        body: {
          action: "gearbox.simulate",
          models: ["agy/gemini-4-hydrogen-medium", "agy/gemini-4-neon-high", "agy/gemini-4-carbon-high"],
          headers: { "x-9r-sla": "async_batch" },
          body: { messages: [{ role: "user", content: "Batch summarize docs" }] },
        },
      })
    );
    expect(simRes.status).toBe(200);
    const simJson = await simRes.json();
    expect(simJson.slaClass).toBe("async_batch");
    expect(Array.isArray(simJson.selectedModels)).toBe(true);
    expect(Array.isArray(simJson.slaModels)).toBe(true);

    recordStageCompression({ provider: "antigravity", stage: "rtk", tokensSaved: 500 });
    expect(Object.keys(getCacheRoiSnapshot()).length).toBeGreaterThan(0);
    const roiReset = await genNextPOST(
      makeLoopbackRequest("/api/gen-next", { body: { action: "cacheRoi.reset" } })
    );
    expect(roiReset.status).toBe(200);
    expect(getCacheRoiSnapshot()).toEqual({});

    await getCachedOrExecute({
      key: "dedup-probe",
      body: { messages: [{ role: "user", content: "hi" }], stream: false, temperature: 0 },
      scope: "test",
      execute: async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    });
    expect(getLocalDedupStats().size).toBeGreaterThanOrEqual(1);
    const dedupClear = await genNextPOST(
      makeLoopbackRequest("/api/gen-next", { body: { action: "dedup.clear" } })
    );
    expect(dedupClear.status).toBe(200);
    expect(getLocalDedupStats().size).toBe(0);

    recordBanditOutcome({ contextBucket: "api-reset-combo", model: "agy/gemini-4-neon-high", success: true });
    const banditReset = await genNextPOST(
      makeLoopbackRequest("/api/gen-next", { body: { action: "bandit.reset", comboKey: "api-reset-combo" } })
    );
    expect(banditReset.status).toBe(200);
    const banditResetJson = await banditReset.json();
    expect(banditResetJson.deleted).toBe(1);

    const reapRes = await genNextPOST(
      makeLoopbackRequest("/api/gen-next", { body: { action: "budget.reap" } })
    );
    expect(reapRes.status).toBe(200);

    const sanitizeRes = await genNextPOST(
      makeLoopbackRequest("/api/gen-next", {
        body: {
          action: "gemini4.sanitizePreview",
          model: "agy/gemini-4-carbon-high",
          payload: {
            temperature: 0.7,
            thinking_budget: 2048,
            generationConfig: {
              topP: 0.9,
              thinkingConfig: { thinkingLevel: "xhigh" },
            },
          },
        },
      })
    );
    expect(sanitizeRes.status).toBe(200);
    const sanJson = await sanitizeRes.json();
    expect(sanJson.ok).toBe(true);
    expect(sanJson.preview.body.temperature).toBeUndefined();
    expect(sanJson.preview.body.thinking_budget).toBeUndefined();
    expect(sanJson.preview.body.generationConfig.topP).toBeUndefined();
    expect(sanJson.preview.body.generationConfig.thinkingConfig.thinkingLevel).toBe("high");
    expect(sanJson.preview.stripped.length).toBeGreaterThanOrEqual(3);
    expect(sanJson.preview.clamped.length).toBeGreaterThanOrEqual(1);

    const extraKeyRes = await genNextPOST(
      makeLoopbackRequest("/api/gen-next", {
        body: { action: "cacheRoi.reset", injected: true },
      })
    );
    expect(extraKeyRes.status).toBe(400);
  });

  it("redacts raw sk-... keys from atomicBudget and exposes sanitized taint, chronos DAG, and logit-proof baselines", async () => {
    const secretKey = "sk-live-secret-budget-key-do-not-leak-9999";
    const reserve = await reserveBudgetSlot({
      settings: { dailyBudgetUsd: 50 },
      apiKey: secretKey,
      sessionId: "sess-budget-1",
      estimatedCostUsd: 0.25,
    });
    expect(reserve.allowed).toBe(true);

    const db = await getAdapter();
    recordDagNode({
      db,
      sessionId: "sess-dag-visible",
      context: { step: 1 },
      toolIo: { ok: true },
      model: "agy/gemini-4-neon-high",
    });

    recordSessionTaint("sess-tainted-ui", "canaryTriggered", {
      source: "unit-test",
      detail: "canary probe",
    });
    const challenge = requestDestructiveApproval({
      sessionId: "sess-tainted-ui",
      action: "git.force_push",
      target: "origin/main",
    });

    const getRes = await genNextGET(makeLoopbackRequest("/api/gen-next", { method: "GET" }));
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    const rawText = await getRes.text();
    expect(rawText).not.toContain(secretKey);
    expect(rawText).not.toContain(challenge.code);
    if (challenge.oobToken) {
      expect(rawText).not.toContain(challenge.oobToken);
    }

    const snap = JSON.parse(rawText);
    expect(snap.cacheAndBudget.atomicBudget.byApiKeySpent).toBeUndefined();
    expect(snap.cacheAndBudget.atomicBudget.pendingByApiKey).toBeUndefined();
    expect(snap.cacheAndBudget.atomicBudget.apiKeyCount).toBe(0);
    expect(snap.cacheAndBudget.atomicBudget.pendingApiKeyCount).toBe(1);
    expect(snap.cacheAndBudget.atomicBudget.reservedUsd).toBeCloseTo(0.25, 5);
    expect(typeof snap.cacheAndBudget.atomicBudget.verificationReservePct).toBe("number");

    expect(snap.chronos.dagNodeCount).toBeGreaterThanOrEqual(1);
    const dagSess = snap.chronos.recentDagSessions.find((s) => s.sessionId === "sess-dag-visible");
    expect(dagSess).toBeTruthy();
    expect(dagSess.nodeCount).toBeGreaterThanOrEqual(1);
    expect(Number.isFinite(dagSess.lastCreatedAt) && dagSess.lastCreatedAt > 0).toBe(true);

    expect(snap.security.taintSummary.taintedSessions).toBeGreaterThanOrEqual(1);
    expect(snap.security.taintSummary.canaryAlerts).toBeGreaterThanOrEqual(1);
    expect(snap.security.taintSummary.pendingChallenges).toBeGreaterThanOrEqual(1);
    expect(
      snap.security.taintedSessionList.some((item) => item.sessionId === "sess-tainted-ui")
    ).toBe(true);
    const exposedChallenge = snap.security.pendingChallenges.find(
      (item) => item.challengeId === challenge.challengeId
    );
    expect(exposedChallenge).toBeTruthy();
    expect(exposedChallenge.code).toBeUndefined();
    expect(exposedChallenge.oobToken).toBeUndefined();
    expect(exposedChallenge.secretHash).toBeUndefined();

    recordLogitBaseline({
      provider: "antigravity",
      model: "gemini-4-neon-high",
      promptSeed: "baseline-only",
      topLogprobs: { yes: -0.1, no: -2.4 },
    });
    const logitRes = await regressionGET(
      makeLoopbackRequest("/api/flight-recorder/regression?view=logit-proofs", { method: "GET" })
    );
    expect(logitRes.status).toBe(200);
    const logitJson = await logitRes.json();
    expect(logitJson.total).toBeGreaterThanOrEqual(1);
    expect(
      logitJson.logitProofs.some(
        (item) => item.key === "antigravity:gemini-4-neon-high" && item.promptSeed === "baseline-only"
      )
    ).toBe(true);
  });

  it("rejects prototype-chain action names with 400 no-store and oversized payloads with 413", async () => {
    const protoRes = await genNextPOST(
      makeLoopbackRequest("/api/gen-next", {
        body: { action: "toString" },
      })
    );
    expect(protoRes.status).toBe(400);
    expect(protoRes.headers.get("cache-control")).toBe("no-store");

    const ctorRes = await genNextPOST(
      makeLoopbackRequest("/api/gen-next", {
        body: { action: "constructor" },
      })
    );
    expect(ctorRes.status).toBe(400);
    expect(ctorRes.headers.get("cache-control")).toBe("no-store");

    const hugePayload = JSON.stringify({
      action: "gearbox.simulate",
      body: { messages: [{ role: "user", content: "x".repeat(70 * 1024) }] },
    });
    const oversizedRes = await genNextPOST(
      makeLoopbackRequest("/api/gen-next", {
        body: hugePayload,
        contentType: "application/json",
      })
    );
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.headers.get("cache-control")).toBe("no-store");
  });
});

describe("Hardened /api/combos/presets, /api/native-agents/dag, and hookAuth port alignment", () => {
  it("enforces auth, Content-Type 415, Cache-Control no-store, curated gen-next presets, and persists comboStrategies", async () => {
    const genNextItems = buildPresetItems("gen-next", { existingNames: [] });
    expect(genNextItems.map((i) => i.name)).toEqual([
      "gemini-4-crew-orchestrator",
      "gen5-fable-opus-judge-team",
    ]);

    const unauthPresets = await presetsGET(
      makeLoopbackRequest("/api/combos/presets?source=gen-next", { method: "GET", includeCookie: false })
    );
    expect(unauthPresets.status).toBe(401);

    const okGet = await presetsGET(
      makeLoopbackRequest("/api/combos/presets?source=gen-next", { method: "GET" })
    );
    expect(okGet.status).toBe(200);
    expect(okGet.headers.get("cache-control")).toBe("no-store");
    const data = await okGet.json();
    expect(data.items).toHaveLength(2);

    const badCt = await presetsPOST(
      makeLoopbackRequest("/api/combos/presets", {
        method: "POST",
        contentType: "text/plain",
        body: JSON.stringify({ source: "gen-next" }),
      })
    );
    expect(badCt.status).toBe(415);
    expect(badCt.headers.get("cache-control")).toBe("no-store");

    const createRes = await presetsPOST(
      makeLoopbackRequest("/api/combos/presets", {
        method: "POST",
        body: { source: "gen-next" },
      })
    );
    expect(createRes.status).toBe(200);
    const createJson = await createRes.json();
    expect(createJson.createdCount).toBe(2);

    const settings = await getSettings();
    expect(settings.comboStrategies["gemini-4-crew-orchestrator"]).toMatchObject({
      fallbackStrategy: "bandit",
      gearboxAuto: true,
      banditRouting: true,
    });
    expect(settings.comboStrategies["gen5-fable-opus-judge-team"]).toMatchObject({
      fallbackStrategy: "fusion-agentic",
      judgeModel: "cc/claude-fable-5-2",
      gearboxAuto: true,
    });
  });

  it("enforces 415 Content-Type, key allowlist, and NUL-byte options.projectRoot rejection on /api/native-agents/dag", async () => {
    const badCt = await dagPOST(
      makeLoopbackRequest("/api/native-agents/dag", {
        method: "POST",
        contentType: "text/plain",
        body: JSON.stringify({ action: "slice", dirs: [] }),
      })
    );
    expect(badCt.status).toBe(415);

    const badKeys = await dagPOST(
      makeLoopbackRequest("/api/native-agents/dag", {
        method: "POST",
        body: { action: "slice", dirs: [], sneakyKey: 1 },
      })
    );
    expect(badKeys.status).toBe(400);

    const nulRootRes = await dagPOST(
      makeLoopbackRequest("/api/native-agents/dag", {
        method: "POST",
        body: {
          action: "slice",
          dirs: ["src"],
          options: { projectRoot: "relative/\0bad" },
        },
      })
    );
    expect(nulRootRes.status).toBe(400);
    const nulRootBody = await nulRootRes.text();
    expect(nulRootBody).not.toContain(process.cwd());

    const badOptionKeyRes = await dagPOST(
      makeLoopbackRequest("/api/native-agents/dag", {
        method: "POST",
        body: {
          action: "plan",
          tasks: [],
          options: { unexpectedOption: true },
        },
      })
    );
    expect(badOptionKeyRes.status).toBe(400);

    const tooManyTasks = Array.from({ length: 101 }, (_, idx) => ({ id: `t-${idx}` }));
    const overLimitRes = await dagPOST(
      makeLoopbackRequest("/api/native-agents/dag", {
        method: "POST",
        body: { action: "plan", tasks: tooManyTasks },
      })
    );
    expect(overLimitRes.status).toBe(400);
  });

  it("resolves NINEROUTER_PUBLIC_PORT ahead of PORT when NINEROUTER_ROLE=control in hookAuth", () => {
    const prevRole = process.env.NINEROUTER_ROLE;
    const prevPub = process.env.NINEROUTER_PUBLIC_PORT;
    const prevPort = process.env.PORT;
    try {
      process.env.NINEROUTER_ROLE = "control";
      process.env.NINEROUTER_PUBLIC_PORT = "20128";
      process.env.PORT = "20129";

      const publicPortReq = makeLoopbackRequest("/api/native-agents", {
        method: "POST",
        port: "20128",
        includeOrigin: true,
        includeCookie: false,
      });
      const internalPortReq = makeLoopbackRequest("/api/native-agents", {
        method: "POST",
        port: "20129",
        includeOrigin: true,
        includeCookie: false,
      });

      expect(isDirectLoopbackRequest(publicPortReq)).toBe(true);
      expect(isDirectLoopbackRequest(internalPortReq)).toBe(false);
    } finally {
      restoreEnvKey("NINEROUTER_ROLE", prevRole);
      restoreEnvKey("NINEROUTER_PUBLIC_PORT", prevPub);
      restoreEnvKey("PORT", prevPort);
    }
  });
});
