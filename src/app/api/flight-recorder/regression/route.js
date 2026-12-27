import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { runChronosRegressionSuite } from "@/lib/chronos/regressionLab";
import {
  computeEvoiInterruptDecision,
  createExecutableContract,
  validateContractCompliance,
} from "@/lib/control/intentContract";
import {
  checkSmt2Formula,
  probeVerilatorAvailability,
  verifyNumericInvariant,
} from "@/lib/control/z3Oracle";
import { getAdapter } from "@/lib/db/driver";
import { distillSessionToSkillDraft } from "@/lib/knowledge/skillDistiller";
import { runSleepTimeComputeCycle } from "@/lib/knowledge/sleepCompute";
import {
  getLogitSpotProofs,
  listDriftFindings,
  recordLogitBaseline,
  scheduleCanaryProbeCheck,
  verifyLogitSpotProof,
} from "@/lib/modelCatalog/driftProbe";
import { runRedTeamBounty } from "open-sse/services/fusionAgentic.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "FLIGHT_RECORDER_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const REGRESSION_RUN_KEYS = new Set(["action", "suite", "category"]);
const SKILL_DISTILL_KEYS = new Set([
  "action",
  "sessionId",
  "title",
  "goal",
  "steps",
  "commands",
  "filesTouched",
  "checks",
]);
const BOUNTY_RUN_KEYS = new Set(["action", "coderPatch", "breakerCandidates"]);
const BOUNTY_CANDIDATE_KEYS = new Set([
  "model",
  "test",
  "reproTest",
  "reproductionTest",
  "testCode",
  "command",
  "predictedProb",
  "baseBounty",
  "reproduced",
  "simulatedResult",
]);
const DRIFT_CANARY_KEYS = new Set(["action", "probes", "persist"]);
const DRIFT_PROBE_KEYS = new Set([
  "provider",
  "model",
  "observedError",
  "error",
  "observedStatus",
  "status",
  "observedFeatures",
  "features",
  "storedCapabilities",
  "detected",
  "override",
  "findings",
]);
const DRIFT_LOGIT_KEYS = new Set([
  "action",
  "mode",
  "provider",
  "model",
  "promptSeed",
  "topLogprobs",
  "observedTopLogprobs",
  "klThreshold",
]);
const CONTRACT_CHECK_KEYS = new Set([
  "action",
  "contract",
  "id",
  "goal",
  "inputs",
  "outputs",
  "invariants",
  "negativeConstraints",
  "reversibility",
  "maxInterruptBudget",
  "touchedPaths",
  "operations",
  "uncertainty",
  "expectedLossUsd",
  "interruptCostUsd",
  "usedInterrupts",
]);
const Z3_VERIFY_KEYS = new Set([
  "action",
  "mode",
  "declarations",
  "assertions",
  "smt2Script",
  "timeoutMs",
  "probeVerilator",
]);
const SLEEP_COMPUTE_KEYS = new Set(["action", "traces", "runRegression", "draftDir"]);

function hasOnlyAllowedKeys(obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value, maxLen = 256) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLen &&
    !value.includes("\0")
  );
}

function isOptionalString(value, maxLen = 1024) {
  if (value === undefined) return true;
  return typeof value === "string" && value.length <= maxLen && !value.includes("\0");
}

function isStringArray(value, maxItems = 200, maxItemLen = 1024) {
  if (!Array.isArray(value) || value.length > maxItems) return false;
  for (const item of value) {
    if (typeof item !== "string" || item.length > maxItemLen || item.includes("\0")) return false;
  }
  return true;
}

function isValidTopLogprobs(value) {
  if (Array.isArray(value)) {
    if (value.length === 0 || value.length > 500) return false;
    return value.every(
      (item) =>
        isPlainObject(item) &&
        isNonEmptyString(item.token, 256) &&
        typeof item.logprob === "number" &&
        Number.isFinite(item.logprob)
    );
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0 || entries.length > 500) return false;
    return entries.every(
      ([tok, lp]) =>
        tok.length > 0 &&
        tok.length <= 256 &&
        typeof lp === "number" &&
        Number.isFinite(lp)
    );
  }
  return false;
}

function parseRegressionPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (typeof body.action !== "string") return null;

  switch (body.action) {
    case "regression.run": {
      if (!hasOnlyAllowedKeys(body, REGRESSION_RUN_KEYS)) return null;
      if (body.suite !== undefined && !isNonEmptyString(body.suite, 128)) return null;
      if (body.category !== undefined && body.category !== null && !isNonEmptyString(body.category, 128)) return null;
      return {
        action: body.action,
        suite: typeof body.suite === "string" ? body.suite : "all",
        category: typeof body.category === "string" ? body.category : null,
      };
    }
    case "skill.distill": {
      if (!hasOnlyAllowedKeys(body, SKILL_DISTILL_KEYS)) return null;
      if (body.sessionId !== undefined && typeof body.sessionId !== "string") return null;
      if (body.title !== undefined && typeof body.title !== "string") return null;
      if (body.goal !== undefined && typeof body.goal !== "string") return null;
      if (body.steps !== undefined && !Array.isArray(body.steps)) return null;
      if (body.commands !== undefined && !Array.isArray(body.commands)) return null;
      if (body.filesTouched !== undefined && !Array.isArray(body.filesTouched)) return null;
      if (body.checks !== undefined && !Array.isArray(body.checks)) return null;
      return {
        action: body.action,
        sessionId: body.sessionId,
        title: body.title,
        goal: body.goal,
        steps: body.steps,
        commands: body.commands,
        filesTouched: body.filesTouched,
        checks: body.checks,
      };
    }
    case "bounty.run": {
      if (!hasOnlyAllowedKeys(body, BOUNTY_RUN_KEYS)) return null;
      if (!isOptionalString(body.coderPatch, 200_000)) return null;
      if (!Array.isArray(body.breakerCandidates) || body.breakerCandidates.length > 50) return null;
      for (const c of body.breakerCandidates) {
        if (!isPlainObject(c) || !hasOnlyAllowedKeys(c, BOUNTY_CANDIDATE_KEYS)) return null;
        if (c.model !== undefined && !isNonEmptyString(c.model, 128)) return null;
        for (const k of ["test", "reproTest", "reproductionTest", "testCode", "command"]) {
          if (!isOptionalString(c[k], 16384)) return null;
        }
        if (c.predictedProb !== undefined && (typeof c.predictedProb !== "number" || !Number.isFinite(c.predictedProb))) return null;
        if (c.baseBounty !== undefined && (typeof c.baseBounty !== "number" || !Number.isFinite(c.baseBounty))) return null;
        if (c.reproduced !== undefined && typeof c.reproduced !== "boolean") return null;
        if (c.simulatedResult !== undefined && typeof c.simulatedResult !== "boolean" && !isPlainObject(c.simulatedResult)) {
          return null;
        }
      }
      return {
        action: body.action,
        coderPatch: body.coderPatch ?? "",
        breakerCandidates: body.breakerCandidates,
      };
    }
    case "drift.canary": {
      if (!hasOnlyAllowedKeys(body, DRIFT_CANARY_KEYS)) return null;
      if (!Array.isArray(body.probes) || body.probes.length > 100) return null;
      for (const probe of body.probes) {
        if (!isPlainObject(probe) || !hasOnlyAllowedKeys(probe, DRIFT_PROBE_KEYS)) return null;
        if (!isNonEmptyString(probe.provider, 128) || !isNonEmptyString(probe.model, 256)) return null;
        if (probe.observedError !== undefined && typeof probe.observedError !== "string" && !isPlainObject(probe.observedError)) {
          return null;
        }
        if (probe.error !== undefined && typeof probe.error !== "string" && !isPlainObject(probe.error)) {
          return null;
        }
        if (probe.observedStatus !== undefined && probe.observedStatus !== null && !Number.isInteger(probe.observedStatus)) {
          return null;
        }
        if (probe.status !== undefined && probe.status !== null && !Number.isInteger(probe.status)) {
          return null;
        }
        if (probe.observedFeatures !== undefined && probe.observedFeatures !== null && !isPlainObject(probe.observedFeatures)) {
          return null;
        }
        if (probe.features !== undefined && probe.features !== null && !isPlainObject(probe.features)) {
          return null;
        }
        if (probe.storedCapabilities !== undefined && probe.storedCapabilities !== null && !isPlainObject(probe.storedCapabilities)) {
          return null;
        }
        if (probe.detected !== undefined && typeof probe.detected !== "boolean") return null;
        if (probe.override !== undefined && probe.override !== null && !isPlainObject(probe.override)) return null;
        if (probe.findings !== undefined && !Array.isArray(probe.findings)) return null;
      }
      if (body.persist !== undefined && typeof body.persist !== "boolean") return null;
      return {
        action: body.action,
        probes: body.probes,
        persist: body.persist !== undefined ? body.persist : true,
      };
    }
    case "drift.logit": {
      if (!hasOnlyAllowedKeys(body, DRIFT_LOGIT_KEYS)) return null;
      if (body.mode !== undefined && body.mode !== "record" && body.mode !== "verify") return null;
      if (!isNonEmptyString(body.provider, 128) || !isNonEmptyString(body.model, 256)) return null;
      if (body.promptSeed !== undefined && !isNonEmptyString(body.promptSeed, 256)) return null;
      if (body.topLogprobs !== undefined && !isValidTopLogprobs(body.topLogprobs)) return null;
      if (body.observedTopLogprobs !== undefined && !isValidTopLogprobs(body.observedTopLogprobs)) return null;
      if (
        body.klThreshold !== undefined &&
        (typeof body.klThreshold !== "number" || !Number.isFinite(body.klThreshold) || body.klThreshold <= 0 || body.klThreshold > 10)
      ) {
        return null;
      }
      const mode = body.mode || (body.observedTopLogprobs !== undefined ? "verify" : "record");
      if (mode === "record" && body.topLogprobs === undefined) return null;
      if (mode === "verify" && body.observedTopLogprobs === undefined) return null;
      return {
        action: body.action,
        mode,
        provider: body.provider.trim(),
        model: body.model.trim(),
        promptSeed: body.promptSeed ? body.promptSeed.trim() : "default",
        topLogprobs: body.topLogprobs,
        observedTopLogprobs: body.observedTopLogprobs,
        klThreshold: body.klThreshold,
      };
    }
    case "contract.check": {
      if (!hasOnlyAllowedKeys(body, CONTRACT_CHECK_KEYS)) return null;
      if (body.contract !== undefined && !isPlainObject(body.contract)) return null;
      if (body.contract === undefined && !isNonEmptyString(body.goal, 2000)) return null;
      if (body.id !== undefined && !isNonEmptyString(body.id, 128)) return null;
      if (body.goal !== undefined && !isNonEmptyString(body.goal, 2000)) return null;
      for (const listKey of ["inputs", "outputs", "invariants", "touchedPaths"]) {
        if (body[listKey] !== undefined && !isStringArray(body[listKey], 200, 1024)) return null;
      }
      if (body.negativeConstraints !== undefined && (!Array.isArray(body.negativeConstraints) || body.negativeConstraints.length > 200)) {
        return null;
      }
      if (body.operations !== undefined && (!Array.isArray(body.operations) || body.operations.length > 200)) {
        return null;
      }
      if (body.reversibility !== undefined && typeof body.reversibility !== "string") return null;
      for (const numKey of ["maxInterruptBudget", "uncertainty", "expectedLossUsd", "interruptCostUsd", "usedInterrupts"]) {
        if (body[numKey] !== undefined && (typeof body[numKey] !== "number" || !Number.isFinite(body[numKey]))) {
          return null;
        }
      }
      return {
        action: body.action,
        contract: body.contract,
        id: body.id,
        goal: body.goal,
        inputs: body.inputs,
        outputs: body.outputs,
        invariants: body.invariants,
        negativeConstraints: body.negativeConstraints,
        reversibility: body.reversibility,
        maxInterruptBudget: body.maxInterruptBudget,
        touchedPaths: body.touchedPaths ?? [],
        operations: body.operations ?? [],
        uncertainty: body.uncertainty,
        expectedLossUsd: body.expectedLossUsd,
        interruptCostUsd: body.interruptCostUsd,
        usedInterrupts: body.usedInterrupts,
      };
    }
    case "z3.verify": {
      if (!hasOnlyAllowedKeys(body, Z3_VERIFY_KEYS)) return null;
      if (body.mode !== undefined && body.mode !== "invariant" && body.mode !== "smt2" && body.mode !== "verilator") {
        return null;
      }
      if (body.probeVerilator !== undefined && typeof body.probeVerilator !== "boolean") return null;
      if (
        body.timeoutMs !== undefined &&
        (typeof body.timeoutMs !== "number" || !Number.isFinite(body.timeoutMs) || body.timeoutMs <= 0 || body.timeoutMs > 30_000)
      ) {
        return null;
      }
      if (body.smt2Script !== undefined && !isNonEmptyString(body.smt2Script, 65536)) return null;
      if (body.declarations !== undefined) {
        if (typeof body.declarations !== "string" && !Array.isArray(body.declarations)) return null;
        if (Array.isArray(body.declarations) && body.declarations.length > 200) return null;
      }
      if (body.assertions !== undefined) {
        if (typeof body.assertions === "string") {
          if (!isNonEmptyString(body.assertions, 16384)) return null;
        } else if (Array.isArray(body.assertions)) {
          if (body.assertions.length === 0 || body.assertions.length > 200 || !isStringArray(body.assertions, 200, 4096)) {
            return null;
          }
        } else {
          return null;
        }
      }
      const mode =
        body.mode ||
        (body.smt2Script !== undefined
          ? "smt2"
          : body.assertions !== undefined
            ? "invariant"
            : body.probeVerilator === true
              ? "verilator"
              : null);
      if (!mode) return null;
      if (mode === "smt2" && body.smt2Script === undefined) return null;
      if (mode === "invariant" && body.assertions === undefined) return null;
      return {
        action: body.action,
        mode,
        declarations: body.declarations ?? [],
        assertions: body.assertions,
        smt2Script: body.smt2Script,
        timeoutMs: body.timeoutMs ?? 5000,
        probeVerilator: body.probeVerilator === true,
      };
    }
    case "sleep.compute": {
      if (!hasOnlyAllowedKeys(body, SLEEP_COMPUTE_KEYS)) return null;
      if (body.traces !== undefined) {
        if (!Array.isArray(body.traces) || body.traces.length > 2000) return null;
        if (body.traces.some((t) => !isPlainObject(t))) return null;
      }
      if (body.runRegression !== undefined && typeof body.runRegression !== "boolean") return null;
      if (body.draftDir !== undefined && body.draftDir !== null) return null;
      return {
        action: body.action,
        traces: body.traces ?? [],
        runRegression: body.runRegression !== undefined ? body.runRegression : true,
      };
    }
    default:
      return null;
  }
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const { searchParams } = new URL(request.url, "http://127.0.0.1");
    const view = searchParams.get("view");
    if (view === "drift") {
      return jsonResponse({ drift: listDriftFindings() }, 200);
    }
    if (view === "logit-proofs") {
      const baselines = getLogitSpotProofs();
      const driftFindings = listDriftFindings().filter(
        (entry) =>
          entry.override?.logitDrift === true ||
          entry.findings?.some((f) => f?.type === "logit_spot_proof")
      );
      const driftByKey = new Map(driftFindings.map((entry) => [entry.key, entry]));
      const seenKeys = new Set();
      const logitProofs = baselines.map((proof) => {
        seenKeys.add(proof.key);
        const drift = driftByKey.get(proof.key);
        return drift
          ? { ...proof, override: drift.override, findings: drift.findings, hits: drift.hits }
          : proof;
      });
      for (const drift of driftFindings) {
        if (!seenKeys.has(drift.key)) {
          logitProofs.push(drift);
        }
      }
      return jsonResponse({ logitProofs, driftFindings, total: logitProofs.length }, 200);
    }
    const suite = searchParams.get("suite") || "all";
    const category = searchParams.get("category") || null;
    const report = await runChronosRegressionSuite({ suite, category });
    return jsonResponse(report, 200);
  } catch (err) {
    const status = Number.isInteger(err?.status)
      ? err.status
      : Number.isInteger(err?.statusCode)
        ? err.statusCode
        : 500;
    return jsonResponse(
      { error: status < 500 ? err.message : "Failed to run regression suite" },
      status
    );
  }
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  const mediaType = (request.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return jsonResponse({ error: "Unsupported Content-Type" }, 415);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  const parsed = parseRegressionPayload(body);
  if (!parsed) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  try {
    switch (parsed.action) {
      case "regression.run": {
        const report = await runChronosRegressionSuite({
          suite: parsed.suite,
          category: parsed.category,
        });
        return jsonResponse(report, 200);
      }
      case "skill.distill": {
        const draft = distillSessionToSkillDraft({
          sessionId: parsed.sessionId,
          title: parsed.title,
          goal: parsed.goal,
          steps: parsed.steps,
          commands: parsed.commands,
          filesTouched: parsed.filesTouched,
          checks: parsed.checks,
          draftDir: null,
        });
        return jsonResponse(draft, draft.blocked ? 422 : 200);
      }
      case "bounty.run": {
        const result = await runRedTeamBounty({
          coderPatch: parsed.coderPatch,
          breakerCandidates: parsed.breakerCandidates,
          runBreakerFn: ({ candidate }) => {
            if (candidate?.simulatedResult !== undefined) return candidate.simulatedResult;
            if (typeof candidate?.reproduced === "boolean") return { reproduced: candidate.reproduced };
            return { reproduced: false };
          },
        });
        return jsonResponse(
          {
            ok: true,
            coderPatch: result.coderPatch,
            confirmedBugs: result.confirmedBugs,
            results: result.results,
            totalBounty: result.totalBounty,
            hasConfirmedFailure: result.hasConfirmedFailure,
            calibration: Object.fromEntries(result.calibration),
          },
          200
        );
      }
      case "drift.canary": {
        const db = parsed.persist ? await getAdapter() : null;
        const result = await scheduleCanaryProbeCheck({
          probes: parsed.probes,
          probeRunner: async (probe) => probe,
          db,
        });
        return jsonResponse({ ok: true, ...result }, 200);
      }
      case "drift.logit": {
        let baseline = null;
        if (parsed.topLogprobs !== undefined) {
          baseline = recordLogitBaseline({
            provider: parsed.provider,
            model: parsed.model,
            promptSeed: parsed.promptSeed,
            topLogprobs: parsed.topLogprobs,
          });
          if (!baseline) {
            return jsonResponse({ error: "Invalid topLogprobs for logit baseline" }, 400);
          }
          if (parsed.mode === "record" && parsed.observedTopLogprobs === undefined) {
            return jsonResponse({ ok: true, mode: "record", baseline }, 200);
          }
        }
        const proof = verifyLogitSpotProof({
          provider: parsed.provider,
          model: parsed.model,
          promptSeed: parsed.promptSeed,
          observedTopLogprobs: parsed.observedTopLogprobs,
          klThreshold: parsed.klThreshold,
        });
        return jsonResponse(
          {
            ok: true,
            mode: "verify",
            ...(baseline ? { baseline } : {}),
            ...proof,
          },
          200
        );
      }
      case "contract.check": {
        const contract =
          parsed.contract ??
          createExecutableContract({
            id: parsed.id,
            goal: parsed.goal,
            inputs: parsed.inputs,
            outputs: parsed.outputs,
            invariants: parsed.invariants,
            negativeConstraints: parsed.negativeConstraints,
            reversibility: parsed.reversibility ?? "reversible",
            maxInterruptBudget: parsed.maxInterruptBudget ?? 2,
          });
        const compliance = validateContractCompliance({
          contract,
          touchedPaths: parsed.touchedPaths,
          operations: parsed.operations,
        });
        const evoi = computeEvoiInterruptDecision({
          uncertainty: parsed.uncertainty ?? 0.5,
          reversibility: parsed.reversibility ?? contract.reversibility ?? "reversible",
          expectedLossUsd: parsed.expectedLossUsd ?? 0,
          interruptCostUsd: parsed.interruptCostUsd ?? 0.5,
          usedInterrupts: parsed.usedInterrupts ?? 0,
          maxInterruptBudget: parsed.maxInterruptBudget ?? contract.maxInterruptBudget ?? 2,
        });
        return jsonResponse(
          {
            ok: true,
            compliant: compliance.compliant,
            allowed: compliance.allowed,
            contract,
            compliance,
            evoi,
          },
          200
        );
      }
      case "z3.verify": {
        const verilator = parsed.probeVerilator || parsed.mode === "verilator"
          ? probeVerilatorAvailability()
          : undefined;
        if (parsed.mode === "verilator") {
          return jsonResponse({ ok: true, verilator }, 200);
        }
        const result =
          parsed.mode === "smt2"
            ? await checkSmt2Formula(parsed.smt2Script, { timeoutMs: parsed.timeoutMs })
            : await verifyNumericInvariant(
                { declarations: parsed.declarations, assertions: parsed.assertions },
                { timeoutMs: parsed.timeoutMs }
              );
        return jsonResponse(
          {
            ok: true,
            ...result,
            ...(verilator !== undefined ? { verilator } : {}),
          },
          200
        );
      }
      case "sleep.compute": {
        const result = await runSleepTimeComputeCycle({
          traces: parsed.traces,
          runRegression: parsed.runRegression,
          draftDir: null,
        });
        return jsonResponse({ ok: true, ...result }, 200);
      }
      default:
        return jsonResponse({ error: "Unsupported action" }, 400);
    }
  } catch (err) {
    const status = Number.isInteger(err?.status)
      ? err.status
      : Number.isInteger(err?.statusCode)
        ? err.statusCode
        : 500;
    return jsonResponse(
      { error: status < 500 ? err.message : "Failed to execute regression action" },
      status
    );
  }
}
