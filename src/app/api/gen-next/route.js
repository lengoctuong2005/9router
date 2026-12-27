import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { getAdapter } from "@/lib/db/driver.js";
import { getSettings } from "@/lib/localDb";
import { getDriftSummary } from "@/lib/modelCatalog/driftProbe.js";
import {
  ensureBudgetHydrated,
  getAtomicBudgetSnapshot,
  reapExpiredBudgetReservations,
} from "@/lib/budget/atomicBudget.js";
import { runDeterministicSimulation } from "@/lib/chronos/dstHarness.js";
import { REGRESSION_FIXTURES } from "@/lib/chronos/regressionLab.js";
import { isBwrapAvailable } from "@/lib/sandbox/bwrapRunner.js";
import { isZ3Available, probeVerilatorAvailability } from "@/lib/control/z3Oracle.js";
import { isEncryptedSecret } from "@/lib/security/credentialVault.js";
import { getBanditStatsSnapshot, resetBanditStats } from "open-sse/services/banditRouter.js";
import {
  clearCacheRoi,
  evaluateDeadWeightStages,
  getCacheRoiSnapshot,
} from "open-sse/rtk/cacheRoi.js";
import {
  clearLocalDedupCache,
  getLocalDedupStats,
} from "open-sse/services/localDedupCache.js";
import {
  classifyTaskGravity,
  resolveSlaClass,
  selectGearboxModels,
  selectSlaAwareModels,
} from "open-sse/services/gearbox.js";
import { sanitizeGemini4Request } from "open-sse/translator/concerns/gemini4Guard.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = ["GEN_NEXT_ADMIN_ORIGIN", "ADMIN_ORIGIN"];

const GEMINI4_CREW = Object.freeze([
  {
    id: "gemini-4-hydrogen",
    alias: "haiku",
    role: "Fast parallel worker",
    quotaWeight: 1.0,
    pricingPer1M: { input: 1.5, output: 7.5, cached: 0.075 },
    maxThinking: "xhigh",
  },
  {
    id: "gemini-4-neon",
    alias: "opus",
    role: "Planner and Judge",
    quotaWeight: 2.0,
    pricingPer1M: { input: 3.0, output: 15.0, cached: 0.15 },
    maxThinking: "xhigh",
  },
  {
    id: "gemini-4-carbon",
    alias: "fable",
    role: "Deep escalation",
    quotaWeight: 2.7,
    pricingPer1M: { input: 4.0, output: 20.0, cached: 0.2 },
    maxThinking: "high",
  },
  {
    id: "gemini-decision-1",
    alias: "decision",
    role: "Zero-output router and labeler",
    quotaWeight: 0.5,
    pricingPer1M: { input: 0.15, output: 0.6, cached: 0.015 },
    maxThinking: "low",
  },
]);

const GEMINI4_GUARDRAILS = Object.freeze({
  bannedParams: [
    "thinking_budget",
    "minimal",
    "temperature",
    "top_p",
    "top_k",
    "cachedContents",
  ],
  carbonMaxThinkingLevel: "high",
  implicitCacheMinPrefixTokens: 4096,
  multiTurnMinDeltaTokens: 2050,
});

const GEMINI4_PROVIDERS = [
  "antigravity",
  "agy",
  "gemini",
  "gemini-cli",
  "gc",
  "vertex",
  "google",
];

const SECRET_FIELDS = ["accessToken", "refreshToken", "apiKey", "idToken"];

const DEFAULT_GEARBOX_MODELS = [
  "agy/gemini-4-hydrogen-medium",
  "agy/gemini-4-neon-high",
  "agy/gemini-4-carbon-high",
];

const ALLOWED_DST_SCENARIOS = new Set([
  "rate-limit-fallback",
  "stream-truncation",
  "jitter-burst",
  "default",
]);

const MAX_GEN_NEXT_BODY_BYTES = 64 * 1024;
const MAX_SIM_HEADERS = 64;
const MAX_SIM_HEADER_VALUE_LEN = 1024;
const MAX_TAINT_LIST_ITEMS = 50;

const ACTION_ALLOWED_KEYS = {
  "dst.run": new Set(["action", "seed", "scenario"]),
  "cacheRoi.reset": new Set(["action"]),
  "dedup.clear": new Set(["action"]),
  "bandit.reset": new Set(["action", "comboKey"]),
  "budget.reap": new Set(["action"]),
  "gearbox.simulate": new Set(["action", "models", "body", "headers", "modelMarker", "sessionId"]),
  "gemini4.sanitizePreview": new Set(["action", "model", "payload"]),
};

const require = createRequire(import.meta.url);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyAllowedKeys(obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isBoundedString(value, maxLen = 256) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLen &&
    !value.includes("\0")
  );
}

function isValidSimHeaders(headers) {
  if (!isPlainObject(headers)) return false;
  const entries = Object.entries(headers);
  if (entries.length > MAX_SIM_HEADERS) return false;
  for (const [key, val] of entries) {
    if (key.length === 0 || key.length > 128 || key.includes("\0")) return false;
    if (typeof val !== "string" || val.length > MAX_SIM_HEADER_VALUE_LEN || val.includes("\0")) {
      return false;
    }
  }
  return true;
}

async function readBoundedJsonBody(request, maxBytes) {
  const contentLengthHeader = request.headers?.get?.("content-length");
  if (contentLengthHeader !== null && contentLengthHeader !== undefined && contentLengthHeader !== "") {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      return { ok: false, status: 413, error: "Request body too large" };
    }
  }

  let rawText = "";
  try {
    if (request.body && typeof request.body.getReader === "function") {
      const reader = request.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const buf = Buffer.isBuffer(value)
            ? value
            : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          totalBytes += buf.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            return { ok: false, status: 413, error: "Request body too large" };
          }
          chunks.push(buf);
        }
      } finally {
        reader.releaseLock();
      }
      rawText = Buffer.concat(chunks).toString("utf8");
    } else {
      rawText = await request.text();
      if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
        return { ok: false, status: 413, error: "Request body too large" };
      }
    }
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON body" };
  }

  try {
    return { ok: true, body: JSON.parse(rawText) };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON body" };
  }
}

function resolveVerificationReservePct(settings) {
  const raw = settings?.verificationReservePct;
  if (raw === undefined || raw === null) return 20;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return 20;
  if (num > 0 && num <= 1) return Math.round(num * 100);
  return Math.min(100, Math.round(num));
}

function sanitizeAtomicBudgetSnapshot(snapshot, verificationReservePct = 20) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const { byApiKeySpent, pendingByApiKey, ...safe } = snapshot;
  return {
    ...safe,
    reservedUsd: Number(safe.pendingGlobalUsd || 0),
    verificationReservePct,
    apiKeyCount: isPlainObject(byApiKeySpent) ? Object.keys(byApiKeySpent).length : 0,
    pendingApiKeyCount: isPlainObject(pendingByApiKey) ? Object.keys(pendingByApiKey).length : 0,
  };
}

function parseTimestampMs(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum)) return asNum;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function safeCount(db, sql, params = []) {
  if (!db || typeof db.get !== "function") return 0;
  try {
    const row = db.get(sql, params);
    return Number(row?.cnt || 0);
  } catch {
    return 0;
  }
}

function probeGemini4ConnectionCount(db) {
  const placeholders = GEMINI4_PROVIDERS.map(() => "?").join(", ");
  return safeCount(
    db,
    `SELECT COUNT(*) AS cnt FROM providerConnections WHERE isActive != 0 AND lower(provider) IN (${placeholders})`,
    GEMINI4_PROVIDERS
  );
}

function probeVaultCounts(db) {
  if (!db || typeof db.all !== "function") {
    return { encrypted: 0, plaintext: 0 };
  }
  let encrypted = 0;
  let plaintext = 0;
  try {
    const rows = db.all("SELECT data FROM providerConnections");
    for (const row of rows || []) {
      if (typeof row?.data !== "string") continue;
      let parsed;
      try {
        parsed = JSON.parse(row.data);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      let hasAnySecret = false;
      let hasPlaintextSecret = false;
      for (const field of SECRET_FIELDS) {
        const val = parsed[field];
        if (typeof val === "string" && val.length > 0) {
          hasAnySecret = true;
          if (!isEncryptedSecret(val)) {
            hasPlaintextSecret = true;
          }
        }
      }
      if (!hasAnySecret) continue;
      if (hasPlaintextSecret) plaintext += 1;
      else encrypted += 1;
    }
  } catch {}
  return { encrypted, plaintext };
}

function probeTaintSummary(mainDb) {
  const summary = {
    taintedSessions: 0,
    canaryAlerts: 0,
    pendingChallenges: 0,
    revokedCapabilities: safeCount(mainDb, "SELECT COUNT(*) AS cnt FROM taint_capability_revocations"),
  };
  const taintedSessionList = [];
  const pendingChallengeList = [];

  try {
    const dataDir = process.env.DATA_DIR || path.join(os.homedir(), ".9router");
    const dbPath = process.env.AGENT_BOARD_DB || path.join(dataDir, "agent-board.db");
    if (!fs.existsSync(dbPath)) {
      return { summary, taintedSessionList, pendingChallengeList };
    }

    const [major, minor] = process.versions.node.split(".").map(Number);
    let Database = null;
    if (!process.versions.bun && major < 24) {
      try {
        Database = require("better-sqlite3");
      } catch {}
    }
    if (!Database && !process.versions.bun && (major > 22 || (major === 22 && minor >= 5))) {
      Database = require("node:sqlite").DatabaseSync;
    }
    if (!Database && process.versions.bun) {
      try {
        Database = require("bun:sqlite").Database;
      } catch {}
    }
    if (!Database) {
      return { summary, taintedSessionList, pendingChallengeList };
    }

    const taintDb = new Database(dbPath, { readOnly: true });
    try {
      try {
        const revRow = taintDb.prepare("SELECT COUNT(*) AS cnt FROM taint_capability_revocations").get();
        summary.revokedCapabilities += Number(revRow?.cnt || 0);
      } catch {}

      let rows = [];
      try {
        rows = taintDb.prepare("SELECT key, scope, value FROM security_taint_kv").all();
      } catch {
        rows = [];
      }

      const now = Date.now();
      for (const row of rows || []) {
        let parsed;
        try {
          parsed = JSON.parse(row.value);
        } catch {
          continue;
        }
        if (row.scope === "taint" && isPlainObject(parsed?.flags) && Object.values(parsed.flags).some(Boolean)) {
          summary.taintedSessions += 1;
          if (parsed.flags.canaryTriggered === true) {
            summary.canaryAlerts += 1;
          }
          if (taintedSessionList.length < MAX_TAINT_LIST_ITEMS) {
            taintedSessionList.push({
              sessionId: String(row.key || ""),
              flags: { ...parsed.flags },
              updatedAt: parsed.updatedAt ?? null,
            });
          }
        } else if (row.scope === "session" && Array.isArray(parsed?.flags) && parsed.flags.length > 0) {
          summary.taintedSessions += 1;
          if (parsed.flags.includes("canaryTriggered")) {
            summary.canaryAlerts += 1;
          }
          if (taintedSessionList.length < MAX_TAINT_LIST_ITEMS) {
            const flagsObj = {};
            for (const flag of parsed.flags) {
              if (typeof flag === "string" && flag) {
                flagsObj[flag] = true;
              }
            }
            taintedSessionList.push({
              sessionId: String(row.key || ""),
              flags: flagsObj,
              updatedAt: parsed.updatedAt ?? null,
            });
          }
        } else if (
          row.scope === "challenge" &&
          parsed &&
          !parsed.approved &&
          !parsed.consumed &&
          (!Number.isFinite(parsed.expiresAt) || parsed.expiresAt > now)
        ) {
          summary.pendingChallenges += 1;
          if (pendingChallengeList.length < MAX_TAINT_LIST_ITEMS) {
            pendingChallengeList.push({
              challengeId: String(parsed.challengeId || row.key || ""),
              sessionId: String(parsed.sessionId || ""),
              action: String(parsed.action || ""),
              target: String(parsed.target || ""),
              commandHash: String(parsed.commandHash || ""),
              cwd: String(parsed.cwd || ""),
              strongMode: Boolean(parsed.strongMode),
              createdAt: parsed.createdAt ?? null,
              expiresAt: parsed.expiresAt ?? null,
            });
          }
        } else if (row.scope === "revoked_cap") {
          summary.revokedCapabilities += 1;
        }
      }
    } finally {
      try {
        taintDb.close();
      } catch {}
    }
  } catch {}

  return { summary, taintedSessionList, pendingChallengeList };
}

function probeRecentDagSessions(db) {
  if (!db || typeof db.all !== "function") return [];
  const merged = new Map();
  const tables = ["chronos_execution_dag", "execution_dag_nodes"];
  for (const table of tables) {
    try {
      const rows = db.all(
        `SELECT session_id AS sessionId, COUNT(*) AS nodeCount, MAX(created_at) AS lastCreatedAt
         FROM ${table}
         GROUP BY session_id
         ORDER BY lastCreatedAt DESC
         LIMIT 20`
      );
      for (const r of rows || []) {
        const sessionId = String(r.sessionId || "");
        if (!sessionId) continue;
        const nodeCount = Number(r.nodeCount || 0);
        const lastCreatedAt = parseTimestampMs(r.lastCreatedAt);
        const prev = merged.get(sessionId);
        if (prev) {
          prev.nodeCount += nodeCount;
          if (lastCreatedAt > prev.lastCreatedAt) {
            prev.lastCreatedAt = lastCreatedAt;
          }
        } else {
          merged.set(sessionId, { sessionId, nodeCount, lastCreatedAt });
        }
      }
    } catch {}
  }
  return Array.from(merged.values())
    .sort((a, b) => b.lastCreatedAt - a.lastCreatedAt)
    .slice(0, 10);
}

function buildDstScenarioFn(scenario) {
  return async ({ rng, clock, emit, createVcr }) => {
    if (scenario === "stream-truncation") {
      const vcr = createVcr({
        fixtures: [
          {
            id: "primary-trunc",
            url: "https://upstream.local/v1/chat",
            method: "POST",
            fault: "truncated-sse",
            latencyMs: 35,
          },
          {
            id: "fallback-ok",
            url: "https://upstream.local/v1/chat",
            method: "POST",
            status: 200,
            latencyMs: 20,
            body: { ok: true, model: "agy/gemini-4-hydrogen-medium" },
          },
        ],
      });
      const r1 = await vcr.fetch("https://upstream.local/v1/chat", { method: "POST" });
      emit("stream.truncated", { status: r1.status });
      const r2 = await vcr.fetch("https://upstream.local/v1/chat", { method: "POST" });
      const payload = await r2.json();
      emit("fallback.recovered", payload);
      return { recovered: Boolean(payload?.ok), attempts: 2, elapsedMs: clock.now() };
    }

    if (scenario === "jitter-burst") {
      const latencies = [];
      for (let i = 0; i < 5; i += 1) {
        const delay = rng.int(10, 120);
        clock.advance(delay);
        latencies.push(delay);
        emit("request.step", { index: i, delayMs: delay });
      }
      return { steps: latencies.length, totalDelayMs: latencies.reduce((a, b) => a + b, 0) };
    }

    const vcr = createVcr({
      fixtures: [
        {
          id: "primary-429",
          url: "https://upstream.local/v1/chat",
          method: "POST",
          fault: { type: "429", retryAfterSec: 2 },
          latencyMs: 15,
        },
        {
          id: "secondary-ok",
          url: "https://upstream.local/v1/chat",
          method: "POST",
          status: 200,
          latencyMs: 25,
          body: { ok: true, provider: "antigravity" },
        },
      ],
    });
    const first = await vcr.fetch("https://upstream.local/v1/chat", { method: "POST" });
    emit("primary.status", { status: first.status });
    clock.advance(rng.int(100, 300));
    const second = await vcr.fetch("https://upstream.local/v1/chat", { method: "POST" });
    const body = await second.json();
    emit("secondary.status", { status: second.status, ok: Boolean(body?.ok) });
    return { recovered: second.ok, firstStatus: first.status, secondStatus: second.status };
  };
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  let db = null;
  try {
    db = await getAdapter();
  } catch {
    db = null;
  }

  let activeGemini4Connections = 0;
  try {
    activeGemini4Connections = probeGemini4ConnectionCount(db);
  } catch {}

  let banditArms = [];
  try {
    banditArms = getBanditStatsSnapshot(db);
  } catch {}

  let driftSummary = { overrides: [], logitProofs: [] };
  try {
    driftSummary = getDriftSummary(db);
  } catch {}

  let cacheRoi = {};
  try {
    cacheRoi = getCacheRoiSnapshot();
  } catch {}

  let deadWeightStages = [];
  try {
    deadWeightStages = evaluateDeadWeightStages();
  } catch {}

  let dedup = {};
  try {
    dedup = getLocalDedupStats();
  } catch {}

  let pureActionCacheCount = 0;
  try {
    pureActionCacheCount = safeCount(db, "SELECT COUNT(*) AS cnt FROM pure_action_cache");
  } catch {}

  let atomicBudget = null;
  try {
    await ensureBudgetHydrated();
    let verificationReservePct = 20;
    try {
      const settings = await getSettings();
      verificationReservePct = resolveVerificationReservePct(settings);
    } catch {}
    atomicBudget = sanitizeAtomicBudgetSnapshot(
      getAtomicBudgetSnapshot(),
      verificationReservePct
    );
  } catch {}

  let bwrapAvailable = false;
  try {
    bwrapAvailable = Boolean(isBwrapAvailable());
  } catch {}

  let z3Available = false;
  try {
    z3Available = Boolean(isZ3Available());
  } catch {}

  let verilatorAvailable = false;
  try {
    verilatorAvailable = Boolean(probeVerilatorAvailability()?.available);
  } catch {}

  let vault = { encrypted: 0, plaintext: 0 };
  try {
    vault = probeVaultCounts(db);
  } catch {}

  let taintSummary = {
    taintedSessions: 0,
    canaryAlerts: 0,
    pendingChallenges: 0,
    revokedCapabilities: 0,
  };
  let taintedSessionList = [];
  let pendingChallengeList = [];
  try {
    const taintState = probeTaintSummary(db);
    taintSummary = taintState.summary;
    taintedSessionList = taintState.taintedSessionList;
    pendingChallengeList = taintState.pendingChallengeList;
  } catch {}

  let dagNodeCount = 0;
  try {
    dagNodeCount =
      safeCount(db, "SELECT COUNT(*) AS cnt FROM chronos_execution_dag") +
      safeCount(db, "SELECT COUNT(*) AS cnt FROM execution_dag_nodes");
  } catch {}

  let recentDagSessions = [];
  try {
    recentDagSessions = probeRecentDagSessions(db);
  } catch {}

  const regressionFixturesCount = Array.isArray(REGRESSION_FIXTURES)
    ? REGRESSION_FIXTURES.length
    : 0;

  return jsonResponse(
    {
      ok: true,
      generatedAt: new Date().toISOString(),
      gemini4: {
        crew: GEMINI4_CREW,
        guardrails: GEMINI4_GUARDRAILS,
        activeGemini4Connections,
      },
      routing: {
        slaClasses: ["interactive", "async_batch"],
        banditArms,
        driftOverrides: driftSummary.overrides,
        logitProofs: driftSummary.logitProofs,
      },
      cacheAndBudget: {
        cacheRoi,
        deadWeightStages,
        dedup,
        pureActionCacheCount,
        atomicBudget,
      },
      security: {
        bwrapAvailable,
        z3Available,
        verilatorAvailable,
        vault,
        taintSummary,
        taintedSessionList,
        pendingChallenges: pendingChallengeList,
      },
      chronos: {
        dagNodeCount,
        recentDagSessions,
        regressionFixturesCount,
      },
    },
    200
  );
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  const mediaType = (request.headers?.get?.("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (mediaType !== "application/json") {
    return jsonResponse({ error: "Unsupported Content-Type" }, 415);
  }

  const parsedBody = await readBoundedJsonBody(request, MAX_GEN_NEXT_BODY_BYTES);
  if (!parsedBody.ok) {
    return jsonResponse({ error: parsedBody.error }, parsedBody.status);
  }
  const body = parsedBody.body;

  try {
    if (!isPlainObject(body) || typeof body.action !== "string") {
      return jsonResponse({ error: "Invalid request payload" }, 400);
    }

    if (!Object.hasOwn(ACTION_ALLOWED_KEYS, body.action)) {
      return jsonResponse({ error: "Unsupported action" }, 400);
    }
    const allowedKeys = ACTION_ALLOWED_KEYS[body.action];
    if (!hasOnlyAllowedKeys(body, allowedKeys)) {
      return jsonResponse({ error: "Unexpected request fields" }, 400);
    }

    if (body.action === "dst.run") {
      const seed = body.seed === undefined ? 42 : body.seed;
      if (!Number.isInteger(seed) || seed < -2147483648 || seed > 2147483647) {
        return jsonResponse({ error: "seed must be an integer" }, 400);
      }
      const scenario = body.scenario === undefined ? "rate-limit-fallback" : body.scenario;
      if (
        typeof scenario !== "string" ||
        !ALLOWED_DST_SCENARIOS.has(scenario)
      ) {
        return jsonResponse({ error: "Unsupported DST scenario" }, 400);
      }
      const simulation = await runDeterministicSimulation({
        seed,
        scenarioFn: buildDstScenarioFn(scenario),
      });
      return jsonResponse({ ok: true, action: "dst.run", scenario, simulation }, 200);
    }

    if (body.action === "cacheRoi.reset") {
      clearCacheRoi();
      return jsonResponse({ ok: true, action: "cacheRoi.reset", cleared: true }, 200);
    }

    if (body.action === "dedup.clear") {
      clearLocalDedupCache();
      return jsonResponse({ ok: true, action: "dedup.clear", cleared: true }, 200);
    }

    if (body.action === "bandit.reset") {
      let comboKey = null;
      if (body.comboKey !== undefined && body.comboKey !== null) {
        if (!isBoundedString(body.comboKey, 128)) {
          return jsonResponse({ error: "Invalid comboKey" }, 400);
        }
        comboKey = body.comboKey.trim();
      }
      let db = null;
      try {
        db = await getAdapter();
      } catch {
        db = null;
      }
      const result = resetBanditStats(db, comboKey);
      return jsonResponse({ ok: true, action: "bandit.reset", comboKey, ...result }, 200);
    }

    if (body.action === "budget.reap") {
      await ensureBudgetHydrated();
      const reaped = reapExpiredBudgetReservations();
      return jsonResponse({ ok: true, action: "budget.reap", result: reaped }, 200);
    }

    if (body.action === "gearbox.simulate") {
      const models = body.models === undefined ? DEFAULT_GEARBOX_MODELS : body.models;
      if (
        !Array.isArray(models) ||
        models.length === 0 ||
        models.length > 32 ||
        models.some((m) => !isBoundedString(m, 160))
      ) {
        return jsonResponse({ error: "Invalid models array" }, 400);
      }
      const simBody = body.body === undefined ? { messages: [] } : body.body;
      if (!isPlainObject(simBody)) {
        return jsonResponse({ error: "Invalid simulation body" }, 400);
      }
      const simHeaders = body.headers === undefined ? {} : body.headers;
      if (!isValidSimHeaders(simHeaders)) {
        return jsonResponse({ error: "Invalid simulation headers" }, 400);
      }
      if (body.modelMarker !== undefined && !isBoundedString(body.modelMarker, 64)) {
        return jsonResponse({ error: "Invalid modelMarker" }, 400);
      }
      if (body.sessionId !== undefined && !isBoundedString(body.sessionId, 128)) {
        return jsonResponse({ error: "Invalid sessionId" }, 400);
      }

      const gravity = classifyTaskGravity({
        body: simBody,
        headers: simHeaders,
        modelMarker: body.modelMarker || null,
        sessionId: body.sessionId || null,
      });
      const slaClass = resolveSlaClass({ body: simBody, headers: simHeaders });
      const selectedModels = selectGearboxModels({
        models,
        level: gravity.level,
        preferDownshift: gravity.downshifted,
      });
      const slaModels = selectSlaAwareModels({
        models: selectedModels,
        body: simBody,
        headers: simHeaders,
      });
      return jsonResponse(
        {
          ok: true,
          action: "gearbox.simulate",
          gravity,
          slaClass,
          selectedModels,
          slaModels,
        },
        200
      );
    }

    if (body.action === "gemini4.sanitizePreview") {
      if (!isBoundedString(body.model, 160)) {
        return jsonResponse({ error: "Valid model is required" }, 400);
      }
      if (!isPlainObject(body.payload)) {
        return jsonResponse({ error: "Valid payload object is required" }, 400);
      }
      const preview = sanitizeGemini4Request(structuredClone(body.payload), body.model.trim());
      return jsonResponse(
        {
          ok: true,
          action: "gemini4.sanitizePreview",
          model: body.model.trim(),
          preview,
        },
        200
      );
    }

    return jsonResponse({ error: "Unsupported action" }, 400);
  } catch {
    return jsonResponse({ error: "Failed to process gen-next action" }, 500);
  }
}
