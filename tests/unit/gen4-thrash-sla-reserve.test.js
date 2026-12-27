import { beforeEach, describe, expect, it } from "vitest";
import {
  computeThrashIndex,
  resetAllSteeringState,
  clearSteeringSession,
} from "../../open-sse/services/runtimeSteering.js";
import {
  resolveSlaClass,
  selectSlaAwareModels,
  clearGearboxState,
} from "../../open-sse/services/gearbox.js";
import {
  checkVerificationReserve,
  resetAtomicBudgetState,
} from "../../src/lib/budget/atomicBudget.js";

beforeEach(() => {
  resetAllSteeringState();
  clearGearboxState();
  resetAtomicBudgetState();
});

describe("computeThrashIndex", () => {
  it("stays non-thrashing below repeat thresholds and tracks per-session isolation", () => {
    const r1 = computeThrashIndex("sess-a", { editTarget: "src/app.js" });
    expect(r1.thrashing).toBe(false);
    expect(r1.recommendedAction).toBeNull();

    const r2 = computeThrashIndex("sess-a", { editTarget: "src/app.js" });
    expect(r2.thrashing).toBe(false);
    expect(r2.score).toBeGreaterThan(r1.score);

    const other = computeThrashIndex("sess-b", { editTarget: "src/app.js" });
    expect(other.thrashing).toBe(false);
  });

  it("detects repeated same editTarget >= 3 and oscillation A-B-A-B-A", () => {
    computeThrashIndex("sess-osc", { editTarget: "a.js" });
    computeThrashIndex("sess-osc", { editTarget: "b.js" });
    computeThrashIndex("sess-osc", { editTarget: "a.js" });
    computeThrashIndex("sess-osc", { editTarget: "b.js" });
    const trig = computeThrashIndex("sess-osc", { editTarget: "a.js" });

    expect(trig.thrashing).toBe(true);
    expect(trig.recommendedAction).toBe("escalate");
    expect(trig.reason).toContain("repeated_edit_target:a.js(3)");
    expect(trig.score).toBeGreaterThanOrEqual(0.7);
  });

  it("detects repeated errorSig >= 3 and redacts secret tokens in reason", () => {
    const sig = "Auth failed Bearer sk-live-1234567890abcdef";
    expect(computeThrashIndex("sess-err", { errorSig: sig }).thrashing).toBe(false);
    expect(computeThrashIndex("sess-err", { errorSig: sig }).thrashing).toBe(false);
    const trig = computeThrashIndex("sess-err", { errorSig: sig });
    expect(trig.thrashing).toBe(true);
    expect(trig.recommendedAction).toBe("escalate");
    expect(trig.reason).toContain("repeated_error_sig(3)");
    expect(trig.reason).not.toContain("sk-live-1234567890abcdef");
  });

  it("detects reasoningTokens >= 4000 with toolCallsCount === 0 and escalates to abort on severe thrashing", () => {
    const withTools = computeThrashIndex("sess-spin", {
      reasoningTokens: 4500,
      toolCallsCount: 1,
    });
    expect(withTools.thrashing).toBe(false);

    const spin = computeThrashIndex("sess-spin", {
      reasoningTokens: 4000,
      toolCallsCount: 0,
    });
    expect(spin.thrashing).toBe(true);
    expect(spin.recommendedAction).toBe("escalate");
    expect(spin.reason).toContain("reasoning_spin(4000)");

    const severeSpin = computeThrashIndex("sess-spin", {
      reasoningTokens: 8000,
      toolCallsCount: 0,
    });
    expect(severeSpin.thrashing).toBe(true);
    expect(severeSpin.recommendedAction).toBe("abort");
    expect(severeSpin.score).toBe(1);

    clearSteeringSession("sess-spin");
    expect(computeThrashIndex("sess-spin", { editTarget: "x.js" }).thrashing).toBe(false);
  });

  it("recommends abort when edit and error thrashing compound", () => {
    for (let i = 0; i < 2; i++) {
      computeThrashIndex("sess-combo", { editTarget: "main.js", errorSig: "ENOENT" });
    }
    const trig = computeThrashIndex("sess-combo", { editTarget: "main.js", errorSig: "ENOENT" });
    expect(trig.thrashing).toBe(true);
    expect(trig.recommendedAction).toBe("abort");
    expect(trig.score).toBe(1);
  });
});

describe("resolveSlaClass & selectSlaAwareModels", () => {
  it("prioritizes x-9r-sla header over body markers", () => {
    expect(resolveSlaClass({ body: { background: true }, headers: { "x-9r-sla": "interactive" } })).toBe("interactive");
    expect(resolveSlaClass({ body: {}, headers: { "x-9r-sla": "async_batch" } })).toBe("async_batch");
    expect(resolveSlaClass({ body: {}, headers: new Headers({ "x-9r-sla": "batch" }) })).toBe("async_batch");
  });

  it("detects batch/background markers in body and headers and defaults to interactive", () => {
    expect(resolveSlaClass({})).toBe("interactive");
    expect(resolveSlaClass({ body: { background: true } })).toBe("async_batch");
    expect(resolveSlaClass({ body: { service_tier: "batch" } })).toBe("async_batch");
    expect(resolveSlaClass({ body: { service_tier: "flex" } })).toBe("async_batch");
    expect(resolveSlaClass({ body: { metadata: { sla: "background" } } })).toBe("async_batch");
    expect(resolveSlaClass({ body: { model: "openai/gpt-5[batch]" } })).toBe("async_batch");
    expect(resolveSlaClass({ headers: { "x-9r-batch": "true" } })).toBe("async_batch");
  });

  it("preserves stickyModel on interactive while sorting cost-efficient models first on async_batch", () => {
    const models = [
      "cc/claude-opus-4",
      "cc/claude-sonnet-4",
      "cc/claude-haiku-4",
      "cx/gpt-5-mini",
    ];

    const interactive = selectSlaAwareModels({
      models,
      body: { messages: [{ role: "user", content: "hi" }] },
      headers: { "x-9r-sla": "interactive" },
      stickyModel: "cc/claude-sonnet-4",
    });
    expect(interactive).toEqual([
      "cc/claude-sonnet-4",
      "cc/claude-opus-4",
      "cc/claude-haiku-4",
      "cx/gpt-5-mini",
    ]);

    const batch = selectSlaAwareModels({
      models,
      body: { background: true },
      stickyModel: "cc/claude-opus-4",
    });
    expect(batch).toEqual([
      "cc/claude-haiku-4",
      "cx/gpt-5-mini",
      "cc/claude-sonnet-4",
      "cc/claude-opus-4",
    ]);
    expect(batch).toHaveLength(models.length);
  });
});

describe("checkVerificationReserve", () => {
  it("blocks non-verification work encroaching on the 20% verification reserve", () => {
    const allowed = checkVerificationReserve({
      dailyBudgetUsd: 10,
      currentSpendUsd: 7.5,
      reservedUsd: 0.2,
      estimatedCostUsd: 0.3,
    });
    expect(allowed.allowed).toBe(true);
    expect(allowed.effectiveCapUsd).toBeCloseTo(8.0);
    expect(allowed.reserveUsd).toBeCloseTo(2.0);

    const encroaching = checkVerificationReserve({
      dailyBudgetUsd: 10,
      currentSpendUsd: 7.5,
      reservedUsd: 0.2,
      estimatedCostUsd: 0.35,
    });
    expect(encroaching.allowed).toBe(false);
    expect(encroaching.reason).toBe("verification_reserve_protected");

    const atCap = checkVerificationReserve({
      dailyBudgetUsd: 10,
      currentSpendUsd: 8.0,
      estimatedCostUsd: 0,
    });
    expect(atCap.allowed).toBe(false);
    expect(atCap.reason).toBe("verification_reserve_protected");
  });

  it("permits isVerification: true up to full dailyBudgetUsd and blocks past dailyBudgetUsd", () => {
    const verifyAllowed = checkVerificationReserve({
      dailyBudgetUsd: 10,
      currentSpendUsd: 8.5,
      reservedUsd: 0.5,
      estimatedCostUsd: 1.0,
      reserveRatio: 0.20,
      isVerification: true,
    });
    expect(verifyAllowed.allowed).toBe(true);
    expect(verifyAllowed.effectiveCapUsd).toBeCloseTo(10.0);

    const verifyBlocked = checkVerificationReserve({
      dailyBudgetUsd: 10,
      currentSpendUsd: 9.2,
      reservedUsd: 0.5,
      estimatedCostUsd: 0.4,
      reserveRatio: 0.20,
      isVerification: true,
    });
    expect(verifyBlocked.allowed).toBe(false);
    expect(verifyBlocked.reason).toBe("daily_budget_exceeded");
  });

  it("allows requests when dailyBudgetUsd is unset or non-positive", () => {
    expect(checkVerificationReserve({ dailyBudgetUsd: 0, currentSpendUsd: 50, estimatedCostUsd: 5 }).allowed).toBe(true);
    expect(checkVerificationReserve({ dailyBudgetUsd: undefined, currentSpendUsd: 50 }).allowed).toBe(true);
  });
});
