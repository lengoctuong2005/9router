import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_RERUNS = 3;
const MAX_RERUNS = 20;
const DEFAULT_TIMEOUT_MS = 60_000;

function assertSafeRef(ref) {
  if (typeof ref !== "string" || !ref.trim()) {
    throw new Error("baseRef must be a non-empty string");
  }
  const trimmed = ref.trim();
  if (
    trimmed.startsWith("-") ||
    trimmed.includes("\0") ||
    trimmed.includes("..") ||
    !/^[A-Za-z0-9._/~^-]{1,128}$/.test(trimmed)
  ) {
    throw new Error(`Invalid git ref: ${String(ref)}`);
  }
  return trimmed;
}

function normalizeRunArgs(args) {
  if (args === undefined || args === null) return [];
  if (!Array.isArray(args)) {
    throw new Error("args must be an array of strings");
  }
  return args.map((arg) => {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new Error(`Invalid command argument: ${String(arg)}`);
    }
    return arg;
  });
}

function normalizeRunOutcome(result) {
  if (typeof result === "boolean") {
    return { passed: result, exitCode: result ? 0 : 1, stdout: "", stderr: "" };
  }
  if (result && typeof result === "object") {
    let passed;
    if (typeof result.passed === "boolean") {
      passed = result.passed;
    } else if (typeof result.ok === "boolean") {
      passed = result.ok;
    } else if (typeof result.exitCode === "number") {
      passed = result.exitCode === 0;
    } else if (typeof result.status === "number") {
      passed = result.status === 0;
    } else {
      passed = Boolean(result);
    }
    const exitCode =
      typeof result.exitCode === "number"
        ? result.exitCode
        : typeof result.status === "number"
          ? result.status
          : passed
            ? 0
            : 1;
    return {
      passed,
      exitCode,
      stdout: typeof result.stdout === "string" ? result.stdout : "",
      stderr: typeof result.stderr === "string" ? result.stderr : "",
    };
  }
  const passed = Boolean(result);
  return { passed, exitCode: passed ? 0 : 1, stdout: "", stderr: "" };
}

function execTestProcess(cmd, args, cwd, timeoutMs) {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      shell: false,
    });
    return { passed: true, exitCode: 0, stdout: stdout || "", stderr: "" };
  } catch (err) {
    if (typeof err?.status === "number") {
      return {
        passed: false,
        exitCode: err.status,
        stdout: String(err.stdout || ""),
        stderr: String(err.stderr || err.message || ""),
      };
    }
    throw err;
  }
}

async function withDetachedWorktree(cwd, ref, fn) {
  const safeCwd = path.resolve(cwd || process.cwd());
  const safeRef = assertSafeRef(ref);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "9router-bisect-"));
  const worktreeDir = path.join(tmpRoot, "wt");
  try {
    execFileSync("git", ["-C", safeCwd, "worktree", "add", "--detach", worktreeDir, safeRef], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      shell: false,
    });
    return await fn(worktreeDir);
  } finally {
    try {
      execFileSync("git", ["-C", safeCwd, "worktree", "remove", "--force", worktreeDir], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 15_000,
        shell: false,
      });
    } catch {
      try {
        execFileSync("git", ["-C", safeCwd, "worktree", "prune"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 15_000,
          shell: false,
        });
      } catch {}
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export function defaultRunCommand({
  cmd,
  args = [],
  cwd = process.cwd(),
  ref = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (typeof cmd !== "string" || !cmd.trim() || cmd.includes("\0")) {
    throw new Error("testCmd must be a non-empty string");
  }
  const safeArgs = normalizeRunArgs(args);
  const safeCwd = path.resolve(cwd || process.cwd());
  const boundedTimeout = Math.max(1000, Math.min(600_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));

  if (!ref) {
    return execTestProcess(cmd.trim(), safeArgs, safeCwd, boundedTimeout);
  }

  const safeRef = assertSafeRef(ref);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "9router-bisect-"));
  const worktreeDir = path.join(tmpRoot, "wt");
  try {
    execFileSync("git", ["-C", safeCwd, "worktree", "add", "--detach", worktreeDir, safeRef], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      shell: false,
    });
    return execTestProcess(cmd.trim(), safeArgs, worktreeDir, boundedTimeout);
  } finally {
    try {
      execFileSync("git", ["-C", safeCwd, "worktree", "remove", "--force", worktreeDir], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 15_000,
        shell: false,
      });
    } catch {
      try {
        execFileSync("git", ["-C", safeCwd, "worktree", "prune"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 15_000,
          shell: false,
        });
      } catch {}
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function runAttemptBatch({ testCmd, args, cwd, ref, attempts, timeoutMs, runCommand, phase }) {
  const results = [];
  let passes = 0;
  let failures = 0;

  for (let i = 0; i < attempts; i += 1) {
    let outcome;
    try {
      const raw = await runCommand({
        cmd: testCmd,
        args,
        cwd,
        ref,
        attempt: i + 1,
        phase,
        timeoutMs,
      });
      outcome = normalizeRunOutcome(raw);
    } catch (err) {
      if (typeof err?.status === "number") {
        outcome = {
          passed: false,
          exitCode: err.status,
          stdout: String(err.stdout || ""),
          stderr: String(err.stderr || err.message || ""),
        };
      } else {
        throw err;
      }
    }
    results.push(outcome);
    if (outcome.passed) {
      passes += 1;
    } else {
      failures += 1;
    }
  }

  return { attempts, passes, failures, results };
}

export async function classifyFailureOrigin({
  testCmd,
  args = [],
  cwd = process.cwd(),
  baseRef = "HEAD",
  reruns = DEFAULT_RERUNS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  runCommand = defaultRunCommand,
} = {}) {
  if (typeof testCmd !== "string" || !testCmd.trim() || testCmd.includes("\0")) {
    throw new Error("testCmd must be a non-empty string");
  }
  if (typeof runCommand !== "function") {
    throw new Error("runCommand must be a function");
  }
  const safeArgs = normalizeRunArgs(args);
  const attempts = Math.max(1, Math.min(MAX_RERUNS, Math.floor(Number(reruns) || DEFAULT_RERUNS)));

  const current = await runAttemptBatch({
    testCmd: testCmd.trim(),
    args: safeArgs,
    cwd,
    ref: null,
    attempts,
    timeoutMs,
    runCommand,
    phase: "current",
  });

  if (current.passes === attempts) {
    return {
      classification: "CLEAN",
      current,
      base: null,
      isClean: true,
      isFlaky: false,
      isRegression: false,
      isPreExisting: false,
    };
  }

  if (current.passes > 0 && current.failures > 0) {
    return {
      classification: "FLAKY",
      current,
      base: null,
      isClean: false,
      isFlaky: true,
      isRegression: false,
      isPreExisting: false,
    };
  }

  if (baseRef === null || baseRef === "") {
    return {
      classification: "REGRESSION",
      current,
      base: null,
      isClean: false,
      isFlaky: false,
      isRegression: true,
      isPreExisting: false,
    };
  }

  const safeBaseRef = assertSafeRef(baseRef);
  const baseBatch =
    runCommand === defaultRunCommand
      ? await withDetachedWorktree(cwd, safeBaseRef, (worktreeDir) =>
          runAttemptBatch({
            testCmd: testCmd.trim(),
            args: safeArgs,
            cwd: worktreeDir,
            ref: null,
            attempts,
            timeoutMs,
            runCommand,
            phase: "base",
          })
        )
      : await runAttemptBatch({
          testCmd: testCmd.trim(),
          args: safeArgs,
          cwd,
          ref: safeBaseRef,
          attempts,
          timeoutMs,
          runCommand,
          phase: "base",
        });

  let classification;
  if (baseBatch.passes > 0 && baseBatch.failures > 0) {
    classification = "FLAKY";
  } else if (baseBatch.failures === attempts) {
    classification = "PRE_EXISTING_ON_BASE";
  } else {
    classification = "REGRESSION";
  }

  return {
    classification,
    current,
    base: { ref: safeBaseRef, ...baseBatch },
    isClean: false,
    isFlaky: classification === "FLAKY",
    isRegression: classification === "REGRESSION",
    isPreExisting: classification === "PRE_EXISTING_ON_BASE",
  };
}

export async function bisectAgentAttribution({ candidates = [], runTestForSet } = {}) {
  if (!Array.isArray(candidates)) {
    throw new Error("candidates must be an array");
  }
  if (typeof runTestForSet !== "function") {
    throw new Error("runTestForSet must be a function");
  }

  if (candidates.length === 0) {
    return {
      found: false,
      culprit: null,
      index: -1,
      steps: 0,
      history: [],
      reason: "NO_CANDIDATES",
    };
  }

  const tested = new Map();
  const history = [];

  const evaluatePrefixEnd = async (endIndex) => {
    if (tested.has(endIndex)) {
      return tested.get(endIndex);
    }
    const subset = candidates.slice(0, endIndex + 1);
    const raw = await runTestForSet(subset, { endIndex, total: candidates.length });
    const outcome = normalizeRunOutcome(raw);
    tested.set(endIndex, outcome.passed);
    history.push({
      step: history.length + 1,
      endIndex,
      subsetSize: subset.length,
      passed: outcome.passed,
    });
    return outcome.passed;
  };

  let lo = 0;
  let hi = candidates.length - 1;

  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const passed = await evaluatePrefixEnd(mid);
    if (passed) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  const finalPassed = await evaluatePrefixEnd(lo);
  if (finalPassed) {
    return {
      found: false,
      culprit: null,
      index: -1,
      steps: history.length,
      history,
      reason: "ALL_PASS",
    };
  }

  return {
    found: true,
    culprit: candidates[lo],
    index: lo,
    steps: history.length,
    history,
    reason: "CULPRIT_IDENTIFIED",
  };
}
