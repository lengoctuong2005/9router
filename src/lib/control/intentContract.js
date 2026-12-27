import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";

const VALID_REVERSIBILITY = new Set(["reversible", "partially_reversible", "irreversible"]);

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function normalizeStringList(items) {
  if (!Array.isArray(items)) return [];
  return items
    .filter((item) => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
}

function normalizeConstraint(item) {
  if (typeof item === "string") {
    const trimmed = item.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const rawPattern = item.pattern ?? item.value ?? item.path ?? item.operation;
    if (typeof rawPattern !== "string" || rawPattern.trim().length === 0) return null;
    const kind =
      item.kind === "path" || item.type === "path"
        ? "path"
        : item.kind === "operation" || item.type === "operation"
          ? "operation"
          : item.kind === "regex" || item.type === "regex"
            ? "regex"
            : "both";
    return {
      kind,
      pattern: rawPattern.trim(),
      reason: typeof item.reason === "string" && item.reason.trim() ? item.reason.trim() : null,
    };
  }
  return null;
}

function normalizePosixPath(rawPath) {
  if (typeof rawPath !== "string") return "";
  const home = os.homedir().replace(/\\/g, "/").replace(/\/+$/, "");
  let p = rawPath.trim().replace(/\\/g, "/");
  if (p === "~") p = home;
  else if (p.startsWith("~/")) p = `${home}/${p.slice(2)}`;
  const normalized = path.posix.normalize(p);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function globToRegex(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`(?:^|/)${escaped}$`);
}

function matchesPathConstraint(targetPath, constraintPattern) {
  if (targetPath.includes("\0")) return true;
  const normTarget = normalizePosixPath(targetPath);
  const raw = constraintPattern.trim();
  if (raw.startsWith("regex:")) {
    try {
      return new RegExp(raw.slice(6), "i").test(normTarget);
    } catch {
      return false;
    }
  }
  if (raw.includes("*") || raw.includes("?")) {
    const normGlob = normalizePosixPath(raw);
    return globToRegex(normGlob).test(normTarget) || globToRegex(raw).test(normTarget);
  }
  const normPat = normalizePosixPath(raw);
  if (!normPat) return false;
  if (normTarget === normPat) return true;
  if (normTarget.startsWith(`${normPat}/`)) return true;
  const segments = normTarget.split("/").filter(Boolean);
  const base = segments[segments.length - 1] || "";
  if (segments.includes(normPat)) return true;
  if (base === normPat || base.startsWith(`${normPat}.`)) return true;
  return false;
}

function operationToText(op) {
  if (typeof op === "string") return op.trim();
  if (op && typeof op === "object" && !Array.isArray(op)) {
    return [op.type, op.name, op.command, op.action, op.target]
      .filter((v) => typeof v === "string" && v.trim().length > 0)
      .join(" ");
  }
  return "";
}

function matchesOperationConstraint(opText, constraintPattern) {
  if (!opText) return false;
  const raw = constraintPattern.trim();
  if (raw.startsWith("regex:")) {
    try {
      return new RegExp(raw.slice(6), "i").test(opText);
    } catch {
      return false;
    }
  }
  if (raw.includes("*") || raw.includes("?")) {
    const escaped = raw.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    return new RegExp(escaped, "i").test(opText);
  }
  return opText.toLowerCase().includes(raw.toLowerCase());
}

function parseConstraintSpec(entry) {
  if (typeof entry === "string") {
    if (entry.startsWith("path:")) {
      return { kind: "path", pattern: entry.slice(5).trim(), reason: null, raw: entry };
    }
    if (entry.startsWith("op:")) {
      return { kind: "operation", pattern: entry.slice(3).trim(), reason: null, raw: entry };
    }
    return { kind: "both", pattern: entry, reason: null, raw: entry };
  }
  return {
    kind: entry.kind,
    pattern: entry.kind === "regex" ? `regex:${entry.pattern}` : entry.pattern,
    reason: entry.reason,
    raw: entry.pattern,
  };
}

export function createExecutableContract({
  id,
  goal,
  inputs = [],
  outputs = [],
  invariants = [],
  negativeConstraints = [],
  reversibility = "reversible",
  maxInterruptBudget = 2,
} = {}) {
  if (typeof goal !== "string" || goal.trim().length === 0) {
    throw badRequest("Contract goal must be a non-empty string");
  }
  if (!VALID_REVERSIBILITY.has(reversibility)) {
    throw badRequest(`Invalid reversibility: ${reversibility}`);
  }
  if (
    typeof maxInterruptBudget !== "number" ||
    !Number.isFinite(maxInterruptBudget) ||
    maxInterruptBudget < 0
  ) {
    throw badRequest("maxInterruptBudget must be a finite non-negative number");
  }

  const normalizedId =
    typeof id === "string" && id.trim().length > 0
      ? id.trim()
      : `contract-${crypto.randomUUID().slice(0, 8)}`;

  const normalizedNegatives = Array.isArray(negativeConstraints)
    ? negativeConstraints.map(normalizeConstraint).filter(Boolean)
    : [];

  return {
    id: normalizedId,
    goal: goal.trim(),
    inputs: normalizeStringList(inputs),
    outputs: normalizeStringList(outputs),
    invariants: normalizeStringList(invariants),
    negativeConstraints: normalizedNegatives,
    reversibility,
    maxInterruptBudget,
    createdAt: new Date().toISOString(),
  };
}

export function validateContractCompliance({
  contract,
  touchedPaths = [],
  operations = [],
} = {}) {
  if (!contract || typeof contract !== "object" || Array.isArray(contract)) {
    throw badRequest("Invalid contract object");
  }

  const paths = Array.isArray(touchedPaths)
    ? touchedPaths.filter((p) => typeof p === "string" && p.trim().length > 0)
    : [];
  const ops = Array.isArray(operations) ? operations : [];
  const constraints = Array.isArray(contract.negativeConstraints)
    ? contract.negativeConstraints.map(normalizeConstraint).filter(Boolean)
    : [];

  const violations = [];

  for (const p of paths) {
    if (p.includes("\0")) {
      violations.push({
        kind: "path",
        target: p,
        constraint: "null_byte_path",
        reason: "Path contains null byte",
      });
    }
  }

  for (const rawEntry of constraints) {
    const spec = parseConstraintSpec(rawEntry);
    if (!spec.pattern) continue;

    if (spec.kind === "path" || spec.kind === "both") {
      for (const targetPath of paths) {
        if (matchesPathConstraint(targetPath, spec.pattern)) {
          violations.push({
            kind: "path",
            target: targetPath,
            constraint: spec.raw,
            reason: spec.reason || `Path violates negativeConstraint: ${spec.raw}`,
          });
        }
      }
    }

    if (spec.kind === "operation" || spec.kind === "both") {
      for (const op of ops) {
        const opText = operationToText(op);
        if (matchesOperationConstraint(opText, spec.pattern)) {
          violations.push({
            kind: "operation",
            target: opText,
            constraint: spec.raw,
            reason: spec.reason || `Operation violates negativeConstraint: ${spec.raw}`,
          });
        }
      }
    }
  }

  return {
    compliant: violations.length === 0,
    allowed: violations.length === 0,
    contractId: contract.id ?? null,
    checkedPaths: paths.length,
    checkedOperations: ops.length,
    violations,
  };
}

export function computeEvoiInterruptDecision({
  uncertainty = 0.5,
  reversibility = "reversible",
  expectedLossUsd = 0,
  interruptCostUsd = 0.5,
  usedInterrupts = 0,
  maxInterruptBudget = 2,
} = {}) {
  if (!VALID_REVERSIBILITY.has(reversibility)) {
    throw badRequest(`Invalid reversibility: ${reversibility}`);
  }
  const numericFields = [
    ["uncertainty", uncertainty],
    ["expectedLossUsd", expectedLossUsd],
    ["interruptCostUsd", interruptCostUsd],
    ["usedInterrupts", usedInterrupts],
    ["maxInterruptBudget", maxInterruptBudget],
  ];
  for (const [field, val] of numericFields) {
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
      throw badRequest(`${field} must be a finite non-negative number`);
    }
  }

  const clampedUncertainty = Math.min(1, Math.max(0, uncertainty));
  const evoi = clampedUncertainty * expectedLossUsd;
  const remainingInterruptBudget = Math.max(0, maxInterruptBudget - usedInterrupts);
  const hasBudget = usedInterrupts < maxInterruptBudget;
  const isIrreversible = reversibility === "irreversible";
  const interrupt = isIrreversible || (evoi > interruptCostUsd && hasBudget);

  let reason;
  if (isIrreversible) {
    reason = "irreversible";
  } else if (evoi > interruptCostUsd && hasBudget) {
    reason = "evoi_exceeds_cost";
  } else if (evoi > interruptCostUsd && !hasBudget) {
    reason = "interrupt_budget_exhausted";
  } else {
    reason = "evoi_below_or_equal_cost";
  }

  const action = interrupt ? "interrupt" : "auto_proceed";
  const digest = interrupt
    ? null
    : {
        mode: "digest",
        reason,
        uncertainty: clampedUncertainty,
        reversibility,
        expectedLossUsd,
        evoi,
        interruptCostUsd,
        usedInterrupts,
        maxInterruptBudget,
        remainingInterruptBudget,
      };

  return {
    interrupt,
    action,
    reason,
    uncertainty: clampedUncertainty,
    reversibility,
    expectedLossUsd,
    evoi,
    netEvoi: evoi - interruptCostUsd,
    interruptCostUsd,
    usedInterrupts,
    maxInterruptBudget,
    remainingInterruptBudget,
    digest,
  };
}
