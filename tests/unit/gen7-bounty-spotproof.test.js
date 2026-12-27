import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  computeBrierPenalty,
  updateBrierCalibration,
  runRedTeamBounty,
  extractModelFamily,
  selectCrossFamilyReviewer,
  buildCrossFamilyReviewPrompt,
  scoreTournamentCandidate,
  runTournamentArbiter,
  handleFusionAgenticChat,
} from "../../open-sse/services/fusionAgentic.js";
import {
  recordLogitBaseline,
  verifyLogitSpotProof,
  listDriftFindings,
  getRuntimeDriftOverride,
  probeModelCapabilityDrift,
  resetDriftProbeState,
} from "../../src/lib/modelCatalog/driftProbe.js";

describe("Gen-7 Red-Team Bounty & Brier Calibration", () => {
  it("preserves existing fusionAgentic exports", () => {
    expect(typeof extractModelFamily).toBe("function");
    expect(typeof selectCrossFamilyReviewer).toBe("function");
    expect(typeof buildCrossFamilyReviewPrompt).toBe("function");
    expect(typeof scoreTournamentCandidate).toBe("function");
    expect(typeof runTournamentArbiter).toBe("function");
    expect(typeof handleFusionAgenticChat).toBe("function");
  });

  it("computes quadratic Brier penalties with clamping and steep overconfidence penalty", () => {
    expect(computeBrierPenalty(1, true)).toBe(0);
    expect(computeBrierPenalty(0, false)).toBe(0);
    expect(computeBrierPenalty(0.99, false)).toBeCloseTo(0.9801, 6);
    expect(computeBrierPenalty(0.5, false)).toBeCloseTo(0.25, 6);
    expect(computeBrierPenalty(0.1, false)).toBeCloseTo(0.01, 6);
    expect(computeBrierPenalty(0.99, false)).toBeGreaterThan(computeBrierPenalty(0.5, false) * 3);

    expect(computeBrierPenalty(1.5, true)).toBe(0);
    expect(computeBrierPenalty(-0.4, false)).toBe(0);
    expect(computeBrierPenalty(Number.NaN, true)).toBeCloseTo(0.25, 6);
  });

  it("updates Brier calibration map honestly across sequential predictions", () => {
    const calibrationMap = new Map();

    const honest1 = updateBrierCalibration(calibrationMap, "openai/gpt-5", 0.9, true);
    const honest2 = updateBrierCalibration(calibrationMap, "openai/gpt-5", 0.1, false);
    expect(honest1.count).toBe(1);
    expect(honest2.count).toBe(2);
    expect(honest2.successes).toBe(1);
    expect(honest2.brierScore).toBeCloseTo(0.01, 6);
    expect(honest2.calibrationWeight).toBeCloseTo(0.99, 6);

    const overconfident = updateBrierCalibration(calibrationMap, "xai/grok-3", 0.98, false);
    expect(overconfident.brierScore).toBeCloseTo(0.9604, 6);
    expect(overconfident.calibrationWeight).toBeLessThan(0.05);
    expect(honest2.calibrationWeight).toBeGreaterThan(overconfident.calibrationWeight);
  });

  it("awards positive bounty only when runBreakerFn confirms a failure on coderPatch", async () => {
    const calibrationMap = new Map();
    const coderPatch = "diff --git a/a.js b/a.js\n+return x + 1;";

    const res = await runRedTeamBounty({
      coderPatch,
      calibrationMap,
      breakerCandidates: [
        { model: "anthropic/claude-sonnet-4", test: "assert(fn(1) === 2)", predictedProb: 0.9 },
        { model: "deepseek/deepseek-r1", test: "assert(fn(0) === 1)", predictedProb: 0.95 },
        { model: "qwen/qwen3-coder", test: "   ", predictedProb: 0.99 },
      ],
      runBreakerFn: async ({ coderPatch: patch, candidate }) => {
        expect(patch).toBe(coderPatch);
        if (candidate.model === "anthropic/claude-sonnet-4") {
          return { reproduced: true };
        }
        return { reproduced: false };
      },
    });

    expect(res.hasConfirmedFailure).toBe(true);
    expect(res.confirmedBugs).toHaveLength(1);
    expect(res.confirmedBugs[0].model).toBe("anthropic/claude-sonnet-4");
    expect(res.results[0].bounty).toBeGreaterThan(0);
    expect(res.results[0].brierPenalty).toBeCloseTo(0.01, 6);

    expect(res.results[1].reproduced).toBe(false);
    expect(res.results[1].bounty).toBe(0);
    expect(res.results[1].brierPenalty).toBeCloseTo(0.9025, 6);

    expect(res.results[2].reproduced).toBe(false);
    expect(res.results[2].bounty).toBe(0);
    expect(res.results[2].brierPenalty).toBeCloseTo(0.9801, 6);

    expect(res.totalBounty).toBe(res.results[0].bounty);
    expect(calibrationMap.get("deepseek/deepseek-r1").brierScore).toBeCloseTo(0.9025, 6);
  });

  it("supports alternate runner return formats and handles missing runner or thrown errors safely", async () => {
    const resAlt = await runRedTeamBounty({
      coderPatch: "patch-1",
      breakerCandidates: [
        { model: "m-exit", test: "t1", predictedProb: 0.8 },
        { model: "m-pass", test: "t2", predictedProb: 0.9 },
        { model: "m-throw", test: "t3", predictedProb: 0.9 },
      ],
      runBreakerFn: async ({ model }) => {
        if (model === "m-exit") return { exitCode: 1 };
        if (model === "m-pass") return { passed: true };
        throw new Error("sandbox crash");
      },
    });

    expect(resAlt.results[0].reproduced).toBe(true);
    expect(resAlt.results[0].bounty).toBeGreaterThan(0);
    expect(resAlt.results[1].reproduced).toBe(false);
    expect(resAlt.results[1].bounty).toBe(0);
    expect(resAlt.results[2].reproduced).toBe(false);
    expect(resAlt.results[2].bounty).toBe(0);
    expect(resAlt.results[2].error).toBe("sandbox crash");

    const resNoRunner = await runRedTeamBounty({
      coderPatch: "patch-2",
      breakerCandidates: [{ model: "m-no-runner", test: "t1", predictedProb: 1 }],
    });
    expect(resNoRunner.hasConfirmedFailure).toBe(false);
    expect(resNoRunner.totalBounty).toBe(0);
    expect(resNoRunner.results[0].bounty).toBe(0);
  });
});

describe("Gen-7 Logit Spot-Proof Verification", () => {
  beforeEach(() => {
    resetDriftProbeState();
  });

  afterEach(() => {
    resetDriftProbeState();
  });

  it("verifies matching and near-matching distributions without flagging drift", () => {
    const baseline = recordLogitBaseline({
      provider: "openai",
      model: "gpt-4o",
      promptSeed: "canary-math-v1",
      topLogprobs: {
        "4": Math.log(0.9),
        "5": Math.log(0.1),
      },
    });
    expect(baseline).not.toBeNull();
    expect(baseline.distribution["4"]).toBeCloseTo(0.9, 6);

    const exact = verifyLogitSpotProof({
      provider: "openai",
      model: "gpt-4o",
      promptSeed: "canary-math-v1",
      observedTopLogprobs: {
        "4": Math.log(0.9),
        "5": Math.log(0.1),
      },
    });
    expect(exact.verified).toBe(true);
    expect(exact.hasBaseline).toBe(true);
    expect(exact.driftDetected).toBe(false);
    expect(exact.divergence).toBe(0);
    expect(listDriftFindings()).toEqual([]);

    const noisy = verifyLogitSpotProof({
      provider: "openai",
      model: "gpt-4o",
      promptSeed: "canary-math-v1",
      observedTopLogprobs: [
        { token: "4", logprob: Math.log(0.88) },
        { token: "5", logprob: Math.log(0.12) },
      ],
    });
    expect(noisy.verified).toBe(true);
    expect(noisy.driftDetected).toBe(false);
    expect(noisy.divergence).toBeGreaterThan(0);
    expect(noisy.divergence).toBeLessThan(0.25);
    expect(listDriftFindings()).toEqual([]);
  });

  it("flags drift and records a drift entry when divergence meets or exceeds klThreshold", () => {
    recordLogitBaseline({
      provider: "anthropic",
      model: "claude-sonnet-4",
      promptSeed: "seed-42",
      topLogprobs: new Map([
        ["yes", Math.log(0.9)],
        ["no", Math.log(0.1)],
      ]),
    });

    const drifted = verifyLogitSpotProof({
      provider: "anthropic",
      model: "claude-sonnet-4",
      promptSeed: "seed-42",
      observedTopLogprobs: {
        yes: Math.log(0.1),
        no: Math.log(0.9),
      },
    });

    expect(drifted.verified).toBe(false);
    expect(drifted.hasBaseline).toBe(true);
    expect(drifted.driftDetected).toBe(true);
    expect(drifted.divergence).toBeGreaterThanOrEqual(0.25);

    const findings = listDriftFindings();
    expect(findings).toHaveLength(1);
    expect(findings[0].key).toBe("anthropic:claude-sonnet-4");
    expect(findings[0].findings[0].type).toBe("logit_spot_proof");
    expect(findings[0].findings[0].promptSeed).toBe("seed-42");

    const override = getRuntimeDriftOverride("anthropic", "claude-sonnet-4");
    expect(override.logitDrift).toBe(true);
    expect(override.lastLogitDivergence).toBe(drifted.divergence);
  });

  it("handles disjoint token supports, extreme negative logprobs, missing baselines, and state resets", () => {
    recordLogitBaseline({
      provider: "google",
      model: "gemini-2.5-flash",
      promptSeed: 0,
      topLogprobs: { alpha: -800, beta: -802 },
    });

    const disjoint = verifyLogitSpotProof({
      provider: "google",
      model: "gemini-2.5-flash",
      promptSeed: 0,
      observedTopLogprobs: { gamma: -0.01 },
    });
    expect(disjoint.driftDetected).toBe(true);
    expect(disjoint.divergence).toBeCloseTo(1, 6);

    const missing = verifyLogitSpotProof({
      provider: "google",
      model: "gemini-2.5-flash",
      promptSeed: "unknown-seed",
      observedTopLogprobs: { alpha: -0.1 },
    });
    expect(missing.hasBaseline).toBe(false);
    expect(missing.verified).toBe(false);
    expect(missing.driftDetected).toBe(false);
    expect(missing.divergence).toBeNull();

    probeModelCapabilityDrift({
      provider: "google",
      model: "gemini-2.5-flash",
      observedStatus: 400,
      observedError: "Model does not support audio input",
    });
    expect(getRuntimeDriftOverride("google", "gemini-2.5-flash").audioInput).toBe(false);

    resetDriftProbeState();
    expect(listDriftFindings()).toEqual([]);
    const afterReset = verifyLogitSpotProof({
      provider: "google",
      model: "gemini-2.5-flash",
      promptSeed: 0,
      observedTopLogprobs: { alpha: -0.1 },
    });
    expect(afterReset.hasBaseline).toBe(false);
  });
});
