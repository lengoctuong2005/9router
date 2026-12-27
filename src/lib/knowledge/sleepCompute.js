import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecretText, redactSecretsInValue } from "open-sse/utils/secretRedactor.js";
import { runChronosRegressionSuite } from "@/lib/chronos/regressionLab.js";
import { distillSessionToSkillDraft } from "@/lib/knowledge/skillDistiller.js";

const FAIL_STATUS_RE = /^(fail|failed|error|errored|crash|crashed|timeout|blocked|false)$/i;
const PASS_STATUS_RE = /^(pass|passed|ok|success|succeeded|verified|true)$/i;
const STRICT_PASS_VERDICT_RE = /^(pass|passed|verified)$/i;
const VERIFY_MARKER_RE = /\b(verify|verification|test|tests|vitest|pytest|jest|lint|check|checks|oracle|build|tsc|assert|audit|regression)\b/i;

function isProtectedHarnessPath(targetPath) {
  if (typeof targetPath !== "string" || !targetPath.trim()) return false;
  const home = os.homedir();
  const protectedDirs = [path.join(home, ".claude"), path.join(home, ".gemini")];
  const resolved = path.resolve(targetPath.trim());
  let realCandidate = resolved;
  try {
    let cur = resolved;
    const tail = [];
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
    const base = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
    realCandidate = tail.length > 0 ? path.join(base, ...tail) : base;
  } catch {}

  for (const dir of protectedDirs) {
    let realProtected = path.resolve(dir);
    try {
      if (fs.existsSync(dir)) realProtected = fs.realpathSync(dir);
    } catch {}
    for (const candidate of [resolved, realCandidate]) {
      if (candidate === realProtected || candidate.startsWith(realProtected + path.sep)) {
        return true;
      }
    }
  }
  return false;
}

function getField(ev, ...keys) {
  for (const k of keys) {
    if (ev?.[k] !== undefined && ev[k] !== null) return ev[k];
    if (ev?.detail?.[k] !== undefined && ev.detail[k] !== null) return ev.detail[k];
  }
  return null;
}

function isFailedStep(ev) {
  if (ev?.is_error === true || ev?.detail?.is_error === true) return true;
  if (ev?.ok === false || ev?.passed === false) return true;
  const status = getField(ev, "oracleVerdict", "verdict", "status", "outcome");
  if (typeof status === "number" && status >= 400) return true;
  if (status !== null && FAIL_STATUS_RE.test(String(status).trim())) return true;
  const err = getField(ev, "error");
  return typeof err === "string" && err.trim().length > 0;
}

function isPassingVerificationStep(ev) {
  if (isFailedStep(ev)) return false;
  if (ev?.isVerification === false) return false;
  const verdict = getField(ev, "oracleVerdict", "verdict");
  const status = getField(ev, "status", "outcome");
  const passedFlag = ev?.verified === true || ev?.passed === true || ev?.ok === true;
  const verdictStr = verdict !== null ? String(verdict).trim() : "";
  const statusStr = status !== null ? String(status).trim() : "";
  const isPass =
    passedFlag ||
    (verdictStr && PASS_STATUS_RE.test(verdictStr)) ||
    (statusStr && PASS_STATUS_RE.test(statusStr));
  if (!isPass) return false;

  if (ev?.isVerification === true || ev?.verified === true) return true;
  if (verdictStr && STRICT_PASS_VERDICT_RE.test(verdictStr)) return true;
  if (statusStr && STRICT_PASS_VERDICT_RE.test(statusStr)) return true;

  const markerFields = [
    ev?.kind,
    ev?.type,
    ev?.stage,
    ev?.action,
    ev?.tool,
    ev?.command,
    ev?.check,
    ev?.step,
    ev?.summary,
    ev?.detail?.kind,
    ev?.detail?.action,
    ev?.detail?.tool,
    ev?.detail?.command,
    ev?.detail?.check,
  ];
  return markerFields.some((val) => typeof val === "string" && VERIFY_MARKER_RE.test(val));
}

function eventOrderValue(ev, idx) {
  const ts = ev?.timestamp ? Date.parse(String(ev.timestamp)) : NaN;
  const seq = getField(ev, "stepIndex", "turn_seq", "seq");
  return {
    ts: Number.isFinite(ts) && ts > 0 ? ts : 0,
    seq: Number.isInteger(seq) ? seq : idx,
    idx,
  };
}

function formatStepText(ev, idx) {
  const raw =
    getField(ev, "step", "summary", "action", "command", "tool", "kind") || `step-${idx + 1}`;
  const status = getField(ev, "oracleVerdict", "verdict", "status", "outcome");
  const line = status ? `${raw} (${status})` : String(raw);
  return redactSecretText(String(line).trim());
}

function slugifySession(value) {
  const slug = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "trajectory";
}

export function mineFailureToPassTrajectories(traces = []) {
  const rawList = Array.isArray(traces)
    ? traces
    : Array.isArray(traces?.events)
      ? traces.events
      : [];
  const redacted = rawList.map((ev) => redactSecretsInValue(ev));
  const bySession = new Map();

  for (let i = 0; i < redacted.length; i += 1) {
    const ev = redacted[i];
    if (!ev || typeof ev !== "object") continue;
    const sessionId = String(ev.session_id || ev.sessionId || "").trim();
    if (!sessionId) continue;
    let list = bySession.get(sessionId);
    if (!list) {
      list = [];
      bySession.set(sessionId, list);
    }
    list.push({ ev, order: eventOrderValue(ev, i) });
  }

  const trajectories = [];
  for (const [sessionId, entries] of bySession.entries()) {
    entries.sort((a, b) => {
      if (a.order.ts !== b.order.ts) return a.order.ts - b.order.ts;
      if (a.order.seq !== b.order.seq) return a.order.seq - b.order.seq;
      return a.order.idx - b.order.idx;
    });

    const events = entries.map((e) => e.ev);
    let firstFailureIndex = -1;
    let failureCount = 0;
    let passingVerificationIndex = -1;

    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      if (isFailedStep(ev)) {
        failureCount += 1;
        if (firstFailureIndex === -1) firstFailureIndex = i;
      } else if (firstFailureIndex !== -1 && isPassingVerificationStep(ev)) {
        passingVerificationIndex = i;
      }
    }

    if (firstFailureIndex === -1 || passingVerificationIndex === -1) continue;

    const steps = events.map((ev, idx) => formatStepText(ev, idx)).filter(Boolean);
    const commands = [];
    const filesTouched = [];
    const checks = [];
    let title = null;
    let goal = null;

    for (const ev of events) {
      if (!title && typeof ev.title === "string" && ev.title.trim()) title = ev.title.trim();
      if (!goal && typeof ev.goal === "string" && ev.goal.trim()) goal = ev.goal.trim();
      const cmd = getField(ev, "command");
      if (typeof cmd === "string" && cmd.trim()) commands.push(cmd.trim());
      const filePath = getField(ev, "path", "filePath");
      if (typeof filePath === "string" && filePath.trim()) filesTouched.push(filePath.trim());
      if (isPassingVerificationStep(ev)) {
        const chk = getField(ev, "check", "command", "summary", "step", "kind");
        if (typeof chk === "string" && chk.trim()) checks.push(chk.trim());
      }
    }

    trajectories.push({
      sessionId,
      failureCount,
      firstFailureIndex,
      passingVerificationIndex,
      title: redactSecretText(title || `Recovered ${sessionId}`),
      goal: redactSecretText(goal || `Resolve failure and pass verification for ${sessionId}`),
      steps,
      commands: Array.from(new Set(commands)),
      filesTouched: Array.from(new Set(filesTouched)),
      checks: Array.from(new Set(checks)),
      events,
    });
  }

  return trajectories;
}

export async function runSleepTimeComputeCycle({
  traces = [],
  runRegression = true,
  draftDir = null,
} = {}) {
  const normDraftDir = typeof draftDir === "string" && draftDir.trim() ? draftDir.trim() : null;
  if (normDraftDir && isProtectedHarnessPath(normDraftDir)) {
    return {
      trajectories: [],
      drafts: [
        {
          eligible: false,
          blocked: true,
          findings: [{ ruleId: "protected-harness-dir", line: 1, snippet: normDraftDir }],
          reason: "Refusing to write inside protected harness directory",
        },
      ],
      distilledCount: 0,
      blockedCount: 1,
      regression: null,
      ok: false,
    };
  }

  const trajectories = mineFailureToPassTrajectories(traces);
  const drafts = [];

  for (let i = 0; i < trajectories.length; i += 1) {
    const traj = trajectories[i];
    const targetDir =
      normDraftDir === null
        ? null
        : trajectories.length === 1
          ? normDraftDir
          : path.join(normDraftDir, `${i + 1}-${slugifySession(traj.sessionId)}`);

    const draft = distillSessionToSkillDraft({
      sessionId: traj.sessionId,
      title: traj.title,
      goal: traj.goal,
      steps: traj.steps,
      commands: traj.commands,
      filesTouched: traj.filesTouched,
      checks: traj.checks,
      draftDir: targetDir,
    });
    drafts.push({ sessionId: traj.sessionId, ...draft });
  }

  const regression = runRegression ? await runChronosRegressionSuite() : null;
  const distilledCount = drafts.filter((d) => d.eligible && !d.blocked).length;
  const blockedCount = drafts.filter((d) => d.blocked).length;

  return {
    trajectories,
    drafts,
    distilledCount,
    blockedCount,
    regression,
    ok: regression ? regression.status === "PASS" : true,
  };
}
