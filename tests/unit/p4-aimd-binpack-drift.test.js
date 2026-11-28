import { beforeEach, describe, expect, it } from "vitest";
import {
  getAdaptiveConcurrencyStats,
  getEffectiveAccountLimit,
  recordAccountLatencyOutcome,
  resetAccountConcurrency,
} from "../../src/sse/services/accountConcurrency.js";
import {
  scoreAccountForBinPacking,
  selectAccountsBinPacked,
} from "../../src/shared/services/quotaBinPacking.js";
import {
  detectCatalogDrift,
  getRuntimeDriftOverride,
  listDriftFindings,
  probeModelCapabilityDrift,
  resetDriftProbeState,
} from "../../src/lib/modelCatalog/driftProbe.js";

beforeEach(() => {
  resetAccountConcurrency();
  resetDriftProbeState();
});

describe("AIMD + EWMA adaptive account concurrency", () => {
  it("increases limit after 3 healthy outcomes and halves on rate limit or EWMA spike", () => {
    const id = "acc-aimd";
    expect(getEffectiveAccountLimit(id, { maxConcurrentPerAccount: 6 })).toBe(6);

    recordAccountLatencyOutcome(id, { latencyMs: 200, ok: true, rateLimited: true, maxLimit: 6, now: 1000 });
    expect(getEffectiveAccountLimit(id, { maxConcurrentPerAccount: 6 })).toBe(3);

    recordAccountLatencyOutcome(id, { latencyMs: 150, ok: true, maxLimit: 6, now: 2000 });
    recordAccountLatencyOutcome(id, { latencyMs: 160, ok: true, maxLimit: 6, now: 3000 });
    expect(getEffectiveAccountLimit(id, { maxConcurrentPerAccount: 6 })).toBe(3);

    recordAccountLatencyOutcome(id, { latencyMs: 140, ok: true, maxLimit: 6, now: 4000 });
    expect(getEffectiveAccountLimit(id, { maxConcurrentPerAccount: 6 })).toBe(4);

    recordAccountLatencyOutcome(id, { latencyMs: 30000, ok: true, maxLimit: 6, now: 5000 });
    expect(getEffectiveAccountLimit(id, { maxConcurrentPerAccount: 6 })).toBe(2);

    const stats = getAdaptiveConcurrencyStats();
    expect(stats[id].limit).toBe(2);
    expect(stats[id].ewmaMs).toBeGreaterThan(8000);
    expect(stats[id].streak).toBe(0);
    expect(stats[id].updatedAt).toBe(5000);

    expect(getEffectiveAccountLimit(id, { maxConcurrentPerAccount: 0 })).toBe(0);
  });

  it("clears AIMD state on resetAccountConcurrency", () => {
    recordAccountLatencyOutcome("acc-reset", { latencyMs: 100, ok: false, maxLimit: 4 });
    expect(Object.keys(getAdaptiveConcurrencyStats())).toHaveLength(1);
    resetAccountConcurrency();
    expect(Object.keys(getAdaptiveConcurrencyStats())).toHaveLength(0);
  });
});

describe("Predictive 5h quota bin-packing", () => {
  it("sorts exhausted last, drains expiring 5h quota for small requests, and keeps high-capacity for large requests", () => {
    const now = 1_700_000_000_000;
    const exhausted = {
      connectionId: "acc-exhausted",
      providerSpecificData: { quotaSnapshot: { remainingRatio: 0, resetAt: now + 1800_000 } },
    };
    const expiringSmall = {
      connectionId: "acc-expiring",
      providerSpecificData: { quotaSnapshot: { remainingRatio: 0.4, resetAt: now + 900_000 } },
    };
    const freshFull = {
      connectionId: "acc-fresh-full",
      quota: { remainingRatio: 0.95, resetAt: now + 12 * 3600_000 },
    };

    expect(scoreAccountForBinPacking(exhausted, { estimatedTokens: 1000, now })).toBe(-Infinity);

    const smallOrder = selectAccountsBinPacked([exhausted, freshFull, expiringSmall], {
      estimatedTokens: 1000,
      now,
    });
    expect(smallOrder.map((c) => c.connectionId)).toEqual(["acc-expiring", "acc-fresh-full", "acc-exhausted"]);

    const largeOrder = selectAccountsBinPacked([exhausted, expiringSmall, freshFull], {
      estimatedTokens: 64000,
      now,
    });
    expect(largeOrder.map((c) => c.connectionId)).toEqual(["acc-fresh-full", "acc-expiring", "acc-exhausted"]);
  });

  it("honors preferredConnectionId unless exhausted", () => {
    const now = 1_700_000_000_000;
    const accA = { connectionId: "acc-a", quota: { remainingRatio: 0.3, resetAt: now + 10 * 3600_000 } };
    const accB = { connectionId: "acc-b", quota: { remainingRatio: 0.5, resetAt: now + 1800_000 } };
    const accDead = { connectionId: "acc-dead", quota: { remainingRatio: 0 } };

    const sticky = selectAccountsBinPacked([accB, accA, accDead], {
      estimatedTokens: 500,
      preferredConnectionId: "acc-a",
      now,
    });
    expect(sticky[0].connectionId).toBe("acc-a");

    const fallback = selectAccountsBinPacked([accA, accB, accDead], {
      estimatedTokens: 500,
      preferredConnectionId: "acc-dead",
      now,
    });
    expect(fallback[0].connectionId).toBe("acc-b");
    expect(fallback[2].connectionId).toBe("acc-dead");
  });
});

describe("Capability and latency drift probe", () => {
  it("detects catalog drift and records bounded runtime overrides without touching disk", () => {
    const diff = detectCatalogDrift(
      { vision: false, contextWindow: 128000 },
      { vision: true, contextWindow: 200000 }
    );
    expect(diff.hasDrift).toBe(true);
    expect(diff.diffs).toHaveLength(2);

    const modalityProbe = probeModelCapabilityDrift({
      provider: "openai",
      model: "gpt-4o-mini",
      observedStatus: 400,
      observedError: "This model does not support image input",
      storedCapabilities: { vision: true, contextWindow: 128000 },
    });
    expect(modalityProbe.detected).toBe(true);
    expect(getRuntimeDriftOverride("openai", "gpt-4o-mini")).toEqual({ vision: false });

    const ctxProbe = probeModelCapabilityDrift({
      provider: "openai",
      model: "gpt-4o-mini",
      observedStatus: 400,
      observedError: "maximum context length is 64000 tokens",
      storedCapabilities: { vision: true, contextWindow: 128000 },
    });
    expect(ctxProbe.detected).toBe(true);
    expect(getRuntimeDriftOverride("openai", "gpt-4o-mini")).toEqual({
      vision: false,
      contextWindow: 64000,
    });
    expect(listDriftFindings()).toHaveLength(1);
  });

  it("bounds drift map to 500 entries", () => {
    for (let i = 0; i < 510; i++) {
      probeModelCapabilityDrift({
        provider: "testprov",
        model: `m-${i}`,
        observedStatus: 400,
        observedError: "unsupported pdf modality",
      });
    }
    expect(listDriftFindings()).toHaveLength(500);
    expect(getRuntimeDriftOverride("testprov", "m-0")).toBeNull();
    expect(getRuntimeDriftOverride("testprov", "m-509")).toEqual({ pdf: false });
  });
});
