import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  getRuntimeDriftOverride,
  hydrateDriftOverridesFromDb,
  persistDriftOverride,
  probeModelCapabilityDrift,
  resetDriftProbeState,
  scheduleCanaryProbeCheck,
  shouldPenalizeModelForRequest,
} from "../../src/lib/modelCatalog/driftProbe.js";
import {
  getBanditStats,
  rankModelsWithBandit,
  recordBanditOutcome,
  resetBanditStats,
} from "../../open-sse/services/banditRouter.js";

function makeSeededRng(seed = 123456789) {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

let tempDir;
const originalDataDir = process.env.DATA_DIR;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-gen3-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  resetDriftProbeState();
  resetBanditStats();
  vi.resetModules();
});

afterEach(() => {
  try {
    global._dbAdapter?.instance?.close?.();
  } catch {}
  delete global._dbAdapter;
  resetDriftProbeState();
  resetBanditStats();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("Schema v3 migration and tables", () => {
  it("creates all 5 gen3 tables at schemaVersion 3 and upgrades from v2", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const { latestVersion } = await import("@/lib/db/migrations/index.js");
    expect(latestVersion()).toBe(3);

    const db = await getAdapter();
    const verRow = db.get(`SELECT value FROM _meta WHERE key = 'schemaVersion'`);
    expect(parseInt(verRow.value, 10)).toBe(3);

    const v3Tables = [
      "model_drift_overrides",
      "routing_bandit_stats",
      "execution_dag_nodes",
      "pure_action_cache",
      "taint_capability_revocations",
    ];
    const tables = db.all(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((r) => r.name);
    expect(tables).toEqual(expect.arrayContaining(v3Tables));

    for (const tbl of v3Tables) {
      db.exec(`DROP TABLE IF EXISTS ${tbl}`);
    }
    db.run(`UPDATE _meta SET value = '2' WHERE key = 'schemaVersion'`);
    db.close?.();

    delete global._dbAdapter;
    vi.resetModules();

    const { getAdapter: getAdapter2 } = await import("@/lib/db/driver.js");
    const db2 = await getAdapter2();
    const verRow2 = db2.get(`SELECT value FROM _meta WHERE key = 'schemaVersion'`);
    expect(parseInt(verRow2.value, 10)).toBe(3);

    const tables2 = db2.all(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((r) => r.name);
    expect(tables2).toEqual(expect.arrayContaining(v3Tables));
  });
});

describe("Drift persistence, hydration, request gating, and canary probes", () => {
  it("persists overrides to SQLite and hydrates them after state reset", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();

    const saved = persistDriftOverride(db, {
      provider: "openai",
      model: "gpt-4o-mini",
      override: { vision: false, contextWindow: 64000 },
    });
    expect(saved.key).toBe("openai:gpt-4o-mini");

    persistDriftOverride(db, {
      provider: "openai",
      model: "gpt-4o-mini",
      override: { vision: false, contextWindow: 32000 },
    });

    const row = db.get(`SELECT hits, override_json FROM model_drift_overrides WHERE key = ?`, [
      "openai:gpt-4o-mini",
    ]);
    expect(row.hits).toBe(2);
    expect(JSON.parse(row.override_json)).toEqual({ vision: false, contextWindow: 32000 });

    resetDriftProbeState();
    expect(getRuntimeDriftOverride("openai", "gpt-4o-mini")).toBeNull();

    const count = hydrateDriftOverridesFromDb(db);
    expect(count).toBe(1);
    expect(getRuntimeDriftOverride("openai", "gpt-4o-mini")).toEqual({
      vision: false,
      contextWindow: 32000,
    });
  });

  it("evaluates shouldPenalizeModelForRequest against modalities and token limits", () => {
    probeModelCapabilityDrift({
      provider: "anthropic",
      model: "claude-test",
      observedStatus: 400,
      observedError: "This model does not support image input",
    });
    probeModelCapabilityDrift({
      provider: "anthropic",
      model: "claude-test",
      observedStatus: 400,
      observedError: "maximum context length is 32000 tokens",
    });

    expect(shouldPenalizeModelForRequest("anthropic", "claude-test", {})).toBe(false);
    expect(shouldPenalizeModelForRequest("anthropic", "claude-test", { vision: true })).toBe(true);
    expect(
      shouldPenalizeModelForRequest("anthropic", "claude-test", { requiredCapabilities: ["vision"] })
    ).toBe(true);
    expect(
      shouldPenalizeModelForRequest("anthropic", "claude-test", { contextTokens: 16000 })
    ).toBe(false);
    expect(
      shouldPenalizeModelForRequest("anthropic", "claude-test", { contextTokens: 48000 })
    ).toBe(true);
    expect(shouldPenalizeModelForRequest("anthropic", "unknown-model", { vision: true })).toBe(false);
  });

  it("runs canary probes and persists detected capability drift", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();

    const probes = [
      {
        provider: "openai",
        model: "gpt-4.1",
        storedCapabilities: { vision: true, pdf: true },
      },
      {
        provider: "google",
        model: "gemini-2.5-flash",
        storedCapabilities: { vision: true, audioInput: true },
      },
      {
        provider: "xai",
        model: "grok-3",
        storedCapabilities: { pdf: true },
      },
    ];

    const summary = await scheduleCanaryProbeCheck({
      probes,
      db,
      probeRunner: async (probe) => {
        if (probe.model === "gpt-4.1") {
          return { observedStatus: 200 };
        }
        if (probe.model === "gemini-2.5-flash") {
          return {
            observedStatus: 422,
            observedError: "Model does not support audio input",
          };
        }
        throw Object.assign(new Error("unsupported pdf document"), { status: 400 });
      },
    });

    expect(summary.checked).toBe(3);
    expect(summary.driftDetected).toBe(2);
    expect(summary.persisted).toBe(2);
    expect(getRuntimeDriftOverride("openai", "gpt-4.1")).toBeNull();
    expect(getRuntimeDriftOverride("google", "gemini-2.5-flash")).toEqual({ audioInput: false });
    expect(getRuntimeDriftOverride("xai", "grok-3")).toEqual({ pdf: false });

    resetDriftProbeState();
    expect(hydrateDriftOverridesFromDb(db)).toBe(2);
    expect(shouldPenalizeModelForRequest("xai", "grok-3", { pdf: true })).toBe(true);
  });
});

describe("Contextual Thompson-Sampling / UCB-lite bandit router", () => {
  it("records outcomes, tracks Brier calibration, and reloads persisted stats from SQLite", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();

    const r1 = recordBanditOutcome({
      contextBucket: "coding",
      model: "anthropic/claude-sonnet-4",
      success: true,
      latencyMs: 400,
      costUsd: 0.01,
      predictedProb: 0.8,
      db,
    });
    const r2 = recordBanditOutcome({
      contextBucket: "coding",
      model: "anthropic/claude-sonnet-4",
      success: false,
      latencyMs: 600,
      costUsd: 0.02,
      predictedProb: 0.6,
      db,
    });

    expect(r2.alpha).toBe(2);
    expect(r2.beta).toBe(2);
    expect(r2.avgLatencyMs).toBeCloseTo(500, 6);
    expect(r2.avgCostUsd).toBeCloseTo(0.015, 6);
    expect(r2.brierCount).toBe(2);
    expect(r2.brierScore).toBeCloseTo((0.04 + 0.36) / 2, 6);
    expect(r1.observations).toBe(1);

    banditArmsClearOnly();
    const loaded = getBanditStats({ contextBucket: "coding", db });
    expect(loaded).toHaveLength(1);
    expect(loaded[0].alpha).toBe(2);
    expect(loaded[0].beta).toBe(2);
    expect(loaded[0].brierScore).toBeCloseTo(0.2, 6);
  });

  it("ranks winning models higher, honors SLA weights, and penalizes drifted models", () => {
    const rng = makeSeededRng(42);

    for (let i = 0; i < 20; i++) {
      recordBanditOutcome({
        contextBucket: "chat",
        model: "openai/gpt-fast-good",
        success: i < 18,
        latencyMs: 250,
        costUsd: 0.03,
      });
      recordBanditOutcome({
        contextBucket: "chat",
        model: "openai/gpt-slow-cheap",
        success: i < 18,
        latencyMs: 8000,
        costUsd: 0.001,
      });
      recordBanditOutcome({
        contextBucket: "chat",
        model: "openai/gpt-failing",
        success: i < 2,
        latencyMs: 200,
        costUsd: 0.001,
      });
    }

    const interactiveRanked = rankModelsWithBandit({
      models: ["openai/gpt-failing", "openai/gpt-slow-cheap", "openai/gpt-fast-good"],
      contextBucket: "chat",
      slaClass: "interactive",
      rng,
    });
    expect(interactiveRanked[0].model).toBe("openai/gpt-fast-good");
    expect(interactiveRanked[2].model).toBe("openai/gpt-failing");

    const batchRanked = rankModelsWithBandit({
      models: ["openai/gpt-fast-good", "openai/gpt-slow-cheap"],
      contextBucket: "chat",
      slaClass: "batch",
      rng: () => 0.5,
    });
    expect(batchRanked[0].model).toBe("openai/gpt-slow-cheap");

    probeModelCapabilityDrift({
      provider: "openai",
      model: "gpt-fast-good",
      observedStatus: 400,
      observedError: "This model does not support vision",
    });

    const driftRanked = rankModelsWithBandit({
      models: [
        { provider: "openai", model: "gpt-fast-good" },
        { provider: "openai", model: "gpt-slow-cheap" },
      ],
      contextBucket: "chat",
      slaClass: "interactive",
      driftChecker: (m) => shouldPenalizeModelForRequest(m.provider, m.model, { vision: true }),
      rng: () => 0.5,
    });
    expect(driftRanked[0].model).toBe("gpt-slow-cheap");
    expect(driftRanked[1].model).toBe("gpt-fast-good");
    expect(driftRanked[1].penalized).toBe(true);
    expect(driftRanked[0].penalized).toBe(false);
  });

  it("handles degenerate rng without hanging and resets DB stats cleanly", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();

    recordBanditOutcome({ contextBucket: "edge", model: "m1", success: true, db });
    const ranked = rankModelsWithBandit({
      models: ["m1", "m2"],
      contextBucket: "edge",
      rng: () => 0.9999,
      db,
    });
    expect(ranked).toHaveLength(2);

    resetBanditStats(db);
    expect(getBanditStats({ db })).toEqual([]);
  });
});

function banditArmsClearOnly() {
  globalThis._9routerBanditArms?.clear();
}
