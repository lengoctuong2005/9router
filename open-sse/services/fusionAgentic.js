import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { extractTextContent } from "../translator/formats/gemini.js";

import { scrubChildEnv } from "../utils/secretRedactor.js";

const execFileAsync = promisify(execFile);

const GIT_LOCK_ERROR_RE = /index\.lock|packed-refs\.lock|Unable to create .*\.lock|Another git process seems to be running/i;
const GIT_LOCK_FILES = ["index.lock", "packed-refs.lock"];

const FUSION_AGENTIC_DEFAULTS = {
  minPanel: 2,
  stragglerGraceMs: 8000,
  panelHardTimeoutMs: 90000,
  maxDiffChars: 12000,
};

function defaultIsGitProcessRunning() {
  if (process.platform !== "linux") return null;
  try {
    const entries = fs.readdirSync("/proc", { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
      try {
        const comm = fs.readFileSync(`/proc/${entry.name}/comm`, "utf8").trim();
        if (comm === "git" || comm === "git-remote-https" || comm === "git-upload-pack") {
          return true;
        }
      } catch {}
    }
    return false;
  } catch {
    return null;
  }
}

function resolveGitDir(repoRoot) {
  if (typeof repoRoot !== "string" || !repoRoot.trim()) return null;
  const dotGit = path.join(repoRoot, ".git");
  try {
    const st = fs.lstatSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (st.isFile()) {
      const content = fs.readFileSync(dotGit, "utf8");
      const m = content.match(/^gitdir:\s*(.+)$/m);
      if (m && m[1]) return path.resolve(repoRoot, m[1].trim());
    }
  } catch {}
  return null;
}

export function cleanupStaleGitLock(repoRoot, options = {}) {
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : 30_000;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const isGitRunning = typeof options.isGitRunning === "function" ? options.isGitRunning : defaultIsGitProcessRunning;
  const gitDir = resolveGitDir(repoRoot);
  if (!gitDir) return { removed: [], gitDir: null };

  const removed = [];
  let gitActive = undefined;

  for (const lockName of GIT_LOCK_FILES) {
    const lockPath = path.join(gitDir, lockName);
    let st;
    try {
      st = fs.lstatSync(lockPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    if (now - st.mtimeMs <= staleMs) continue;
    if (gitActive === undefined) {
      gitActive = isGitRunning();
    }
    if (gitActive !== false) continue;
    try {
      fs.unlinkSync(lockPath);
      removed.push(lockPath);
    } catch {}
  }

  return { removed, gitDir };
}

export async function execGitWithLockRetry(args, cwd, options = {}) {
  const readOnly = Boolean(options.readOnly);
  const maxRetries = Number.isFinite(options.maxRetries) ? Math.max(0, options.maxRetries) : 3;
  const baseDelayMs = Number.isFinite(options.baseDelayMs) ? Math.max(1, options.baseDelayMs) : 50;
  const execFn = typeof options.execFn === "function" ? options.execFn : execFileAsync;
  const effectiveArgs = !readOnly && args[0] !== "-c" ? ["-c", "gc.auto=0", ...args] : args;
  const baseEnv = scrubChildEnv(options.env || process.env);
  const env = readOnly ? { ...baseEnv, GIT_OPTIONAL_LOCKS: "0" } : baseEnv;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await execFn("git", effectiveArgs, {
        cwd,
        env,
        timeout: 15000,
        maxBuffer: 2 * 1024 * 1024,
      });
      return typeof res === "string" ? res : res?.stdout || "";
    } catch (err) {
      const msg = `${err?.stderr || ""}\n${err?.message || ""}`;
      if (!GIT_LOCK_ERROR_RE.test(msg) || attempt >= maxRetries) {
        throw err;
      }
      cleanupStaleGitLock(cwd, options);
      const jitter = Math.floor(Math.random() * baseDelayMs);
      const delayMs = baseDelayMs * (attempt + 1) + jitter;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return "";
}

async function defaultGitExec(args, cwd, options = {}) {
  return execGitWithLockRetry(args, cwd, options);
}

function flattenToolHistory(messages) {
  return messages
    .filter((msg) => msg)
    .map((msg) => {
      if (msg.role === "tool" || msg.role === "function") {
        return { role: "assistant", content: `[Tool result: ${extractTextContent(msg.content) || String(msg.content ?? "")}]` };
      }
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        const { tool_calls, ...rest } = msg;
        const names = tool_calls.map((c) => c?.function?.name || c?.name || "tool").join(", ");
        const base = extractTextContent(rest.content) || (typeof rest.content === "string" ? rest.content : "");
        return { ...rest, content: `${base}${base ? "\n" : ""}[Called tools: ${names}]` };
      }
      if (Array.isArray(msg.content)) {
        const hasToolUse = msg.content.some((c) => c.type === "tool_use");
        const hasToolResult = msg.content.some((c) => c.type === "tool_result");
        if (hasToolUse || hasToolResult) {
          const textParts = [];
          const toolNames = [];
          const toolResults = [];
          for (const block of msg.content) {
            if (block.type === "text" && block.text) textParts.push(block.text);
            if (block.type === "tool_use") toolNames.push(block.name || "tool");
            if (block.type === "tool_result") toolResults.push(extractTextContent(block.content) || String(block.content ?? ""));
          }
          const { ...rest } = msg;
          const parts = [...textParts];
          if (toolNames.length) parts.push(`[Called tools: ${toolNames.join(", ")}]`);
          if (toolResults.length) parts.push(`[Tool result: ${toolResults.join("; ")}]`);
          return { ...rest, content: parts.join("\n") };
        }
      }
      return msg;
    });
}

function extractPanelText(json) {
  if (!json || typeof json !== "object") return "";
  const choice = json.choices?.[0];
  if (choice) {
    const msg = choice.message ?? choice.delta ?? {};
    const t = extractTextContent(msg.content);
    if (t.trim()) return t;
    if (typeof choice.text === "string" && choice.text.trim()) return choice.text;
  }
  const claudeText = extractTextContent(json.content);
  if (claudeText.trim()) return claudeText;
  const parts = json.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    const t = parts.map((p) => p?.text || "").join("");
    if (t.trim()) return t;
  }
  if (Array.isArray(json.output)) {
    const t = json.output
      .flatMap((o) => (Array.isArray(o.content) ? o.content.map((c) => c?.text || "") : []))
      .join("");
    if (t.trim()) return t;
  }
  return "";
}

function appendUserTurn(body, text) {
  const next = { ...body };
  if (Array.isArray(body.messages)) {
    next.messages = [...body.messages, { role: "user", content: text }];
  } else if (Array.isArray(body.input)) {
    next.input = [...body.input, { role: "user", content: text }];
  } else if (Array.isArray(body.contents)) {
    next.contents = [...body.contents, { role: "user", parts: [{ text }] }];
  } else {
    next.messages = [{ role: "user", content: text }];
  }
  return next;
}

function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ __timeout: true }), ms);
    Promise.resolve(promise)
      .then((v) => { clearTimeout(t); resolve(v); })
      .catch((e) => { clearTimeout(t); resolve({ __error: e }); });
  });
}

function collectPanel(calls, { minPanel, stragglerGraceMs, panelHardTimeoutMs }) {
  return new Promise((resolve) => {
    const out = new Array(calls.length);
    let settled = 0;
    let ok = 0;
    let finished = false;
    let graceTimer = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(hardTimer);
      if (graceTimer) clearTimeout(graceTimer);
      resolve(out);
    };
    const hardTimer = setTimeout(finish, panelHardTimeoutMs);
    calls.forEach((p, i) => {
      Promise.resolve(p)
        .then((v) => { out[i] = v; })
        .catch((e) => { out[i] = { __error: e }; })
        .finally(() => {
          settled++;
          if (out[i] && out[i].ok) ok++;
          if (settled === calls.length) return finish();
          if (ok >= minPanel && !graceTimer) graceTimer = setTimeout(finish, stragglerGraceMs);
        });
    });
  });
}

function buildAgenticJudgePrompt(answers, maxDiffChars) {
  const panel = answers
    .map((a, i) => {
      const blocks = [`[Source ${i + 1}]`, a.text];
      if (a.diff) {
        const trimmedDiff = a.diff.length > maxDiffChars
          ? `${a.diff.slice(0, maxDiffChars)}\n...[diff truncated]`
          : a.diff;
        blocks.push(`[Source ${i + 1} Diff]\n\`\`\`diff\n${trimmedDiff}\n\`\`\``);
      }
      return blocks.join("\n\n");
    })
    .join("\n\n");

  return [
    `You are the JUDGE in an agentic model-fusion panel. ${answers.length} expert models independently worked on the user's request. Their responses and isolated workspace diffs are below, anonymized by source.`,
    "",
    "Do NOT mention that multiple models were used, and do NOT refer to the sources. Produce ONE authoritative final answer addressed directly to the user.",
    "",
    "Analyze consensus, contradictions, partial coverage, unique insights, blind spots, and concrete diff evidence. Synthesize the best possible final answer grounded in that analysis.",
    "",
    "=== PANEL RESPONSES ===",
    panel,
    "=== END PANEL RESPONSES ===",
    "",
    "Now write the final answer to the user's original request.",
  ].join("\n");
}

const FAMILY_PATTERNS = [
  [/claude|anthropic/, "claude"],
  [/gpt|openai|(?:^|[/:_.\s-])(?:o1|o3|o4|cx)(?:$|[/:_.\s-])/, "openai"],
  [/gemini|google|(?:^|[/:_.\s-])agy(?:$|[/:_.\s-])/, "gemini"],
  [/deepseek/, "deepseek"],
  [/qwen/, "qwen"],
  [/llama|(?:^|[/:_.\s-])meta(?:$|[/:_.\s-])/, "llama"],
  [/mistral/, "mistral"],
  [/grok|(?:^|[/:_.\s-])xai(?:$|[/:_.\s-])/, "xai"],
  [/minimax/, "minimax"],
  [/kimi|moonshot/, "kimi"],
];

export function extractModelFamily(modelId) {
  const raw = String(modelId ?? "").trim().toLowerCase();
  if (!raw) return "";
  const slashIdx = raw.indexOf("/");
  const modelPart = slashIdx >= 0 ? raw.slice(slashIdx + 1) : "";
  for (const [pattern, family] of FAMILY_PATTERNS) {
    if (modelPart && pattern.test(modelPart)) return family;
  }
  for (const [pattern, family] of FAMILY_PATTERNS) {
    if (pattern.test(raw)) return family;
  }
  return raw.split(/[/:_.-]/)[0] || raw;
}

export function selectCrossFamilyReviewer(candidates, authorModels = []) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const authorFamilies = new Set(
    (Array.isArray(authorModels) ? authorModels : [])
      .map(extractModelFamily)
      .filter(Boolean)
  );
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const family = extractModelFamily(candidate);
    if (family && !authorFamilies.has(family)) return candidate;
  }
  return null;
}

function stripAuthorReasoning(text) {
  return String(text ?? "")
    .replace(/<(thinking|thought|reasoning|reflection)>[\s\S]*?<\/\1>/gi, "")
    .trim();
}

export function buildCrossFamilyReviewPrompt(diff, context = "") {
  const cleanDiff = stripAuthorReasoning(diff);
  const cleanContext = stripAuthorReasoning(context);
  const parts = [
    "You are an independent cross-family code reviewer. Inspect ONLY the git diff below for correctness, regressions, edge cases, and security issues.",
  ];
  if (cleanContext) {
    parts.push("", `Task context: ${cleanContext}`);
  }
  parts.push("", "```diff", cleanDiff || "(empty diff)", "```");
  return parts.join("\n");
}

export function scoreTournamentCandidate({
  testPassed = false,
  lintPassed = true,
  diffLines = 0,
  diffFiles = 0,
  ok = true,
} = {}) {
  const lines = Math.max(0, Number(diffLines) || 0);
  const files = Math.max(0, Number(diffFiles) || 0);
  const score =
    (testPassed ? 10000 : 0) +
    (lintPassed ? 1000 : 0) +
    (ok ? 100 : 0) -
    lines * 0.1 -
    files * 2;
  return Number(score.toFixed(6));
}

function parseDiffStats(diff) {
  if (!diff || !String(diff).trim()) return { diffLines: 0, diffFiles: 0 };
  const lines = String(diff).split("\n");
  let diffFiles = 0;
  let diffLines = 0;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) diffFiles++;
    else if (
      (line.startsWith("+") && !line.startsWith("+++")) ||
      (line.startsWith("-") && !line.startsWith("---"))
    ) {
      diffLines++;
    }
  }
  if (diffFiles === 0 && diffLines > 0) diffFiles = 1;
  return { diffLines, diffFiles };
}

function splitCommand(command) {
  if (Array.isArray(command)) {
    const parts = command.map((v) => String(v)).filter(Boolean);
    return parts.length > 0 ? { file: parts[0], args: parts.slice(1) } : null;
  }
  const str = String(command ?? "").trim();
  if (!str) return null;
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens.length > 0 ? { file: tokens[0], args: tokens.slice(1) } : null;
}

async function defaultCommandRunner(command, { cwd }) {
  const parsed = splitCommand(command);
  if (!parsed) return { passed: false, error: "empty_command" };
  try {
    const { stdout, stderr } = await execFileAsync(parsed.file, parsed.args, {
      cwd,
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { passed: true, stdout, stderr };
  } catch (err) {
    return {
      passed: false,
      stdout: err?.stdout || "",
      stderr: err?.stderr || "",
      error: err?.message || String(err),
    };
  }
}

async function runCheck(command, ctx, runner) {
  if (!command) return null;
  try {
    const res = runner
      ? await runner(command, ctx)
      : await defaultCommandRunner(command, ctx);
    if (typeof res === "boolean") return res;
    if (res && typeof res === "object") {
      if (typeof res.passed === "boolean") return res.passed;
      if (typeof res.ok === "boolean") return res.ok;
      if (typeof res.exitCode === "number") return res.exitCode === 0;
      if (typeof res.code === "number") return res.code === 0;
      if (typeof res.status === "number") return res.status === 0;
      return true;
    }
    return Boolean(res);
  } catch {
    return false;
  }
}

export async function runTournamentArbiter({
  candidates,
  verifyCommand,
  lintCommand,
  runner,
  repoRoot,
  applyWinner = false,
  gitExec = defaultGitExec,
  redTeamBounty = null,
} = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length === 0) {
    return { winner: null, ranked: [], applied: false, reason: "no_candidates" };
  }

  const evaluated = [];
  for (const candidate of list) {
    const worktreePath = candidate?.worktreePath || candidate?.worktree || null;
    const cwd = worktreePath || repoRoot || process.cwd();
    let diff = typeof candidate?.diff === "string" ? candidate.diff : "";
    if (candidate?.diff === undefined && worktreePath && gitExec) {
      try {
        diff = String((await gitExec(["diff"], worktreePath)) || "");
      } catch {
        diff = "";
      }
    }
    const stats = parseDiffStats(diff);
    const diffLines = typeof candidate?.diffLines === "number" ? candidate.diffLines : stats.diffLines;
    const diffFiles = typeof candidate?.diffFiles === "number" ? candidate.diffFiles : stats.diffFiles;
    const ok = candidate?.ok !== false;
    const testPassed = verifyCommand
      ? await runCheck(verifyCommand, { cwd, candidate, kind: "verify" }, runner)
      : Boolean(candidate?.testPassed);
    const lintPassed = lintCommand
      ? await runCheck(lintCommand, { cwd, candidate, kind: "lint" }, runner)
      : typeof candidate?.lintPassed === "boolean"
        ? candidate.lintPassed
        : true;
    const score = scoreTournamentCandidate({ testPassed, lintPassed, diffLines, diffFiles, ok });
    evaluated.push({
      ...candidate,
      diff,
      diffLines,
      diffFiles,
      testPassed,
      lintPassed,
      ok,
      score,
    });
  }

  const ranked = [...evaluated].sort((a, b) => b.score - a.score);
  const winner = ranked[0] || null;

  let bountyResult = null;
  let blockedByRedTeam = false;
  let bountyError;
  if (winner && redTeamBounty && redTeamBounty.enabled !== false) {
    const breakerCwd = winner.worktreePath || winner.worktree || repoRoot || process.cwd();
    const effectiveRunBreakerFn =
      typeof redTeamBounty?.runBreakerFn === "function"
        ? redTeamBounty.runBreakerFn
        : typeof runner === "function"
          ? async ({ candidate, test }) => {
              const res = await runner(test, { cwd: breakerCwd, candidate, kind: "red-team-breaker" });
              return {
                reproduced:
                  res === false ||
                  res?.passed === false ||
                  res?.ok === false ||
                  (typeof res?.exitCode === "number" && res.exitCode !== 0),
                exitCode: res?.exitCode,
                output: res?.output || res?.stderr || res?.stdout || "",
              };
            }
          : undefined;
    try {
      bountyResult = await runRedTeamBounty({
        coderPatch: winner.diff || "",
        breakerCandidates: Array.isArray(redTeamBounty?.breakerCandidates)
          ? redTeamBounty.breakerCandidates
          : [],
        runBreakerFn: effectiveRunBreakerFn,
        calibrationMap: redTeamBounty?.calibrationMap,
      });
      blockedByRedTeam = Boolean(bountyResult.hasConfirmedFailure);
    } catch (err) {
      blockedByRedTeam = true;
      bountyError = err?.message || String(err);
    }
  }

  let applied = false;
  let reason = "apply_disabled";
  let applyError;

  if (applyWinner) {
    if (!winner) {
      reason = "no_winner";
    } else if (blockedByRedTeam) {
      applied = false;
      reason = "blocked_by_red_team";
    } else if (!winner.testPassed) {
      reason = "tests_failed";
    } else if (!winner.diff || !winner.diff.trim()) {
      reason = "empty_diff";
    } else if (!repoRoot) {
      reason = "missing_repo_root";
    } else {
      const patchPath = path.join(os.tmpdir(), `9r-arbiter-${crypto.randomUUID().slice(0, 8)}.patch`);
      const patchContent = winner.diff.endsWith("\n") ? winner.diff : `${winner.diff}\n`;
      try {
        fs.writeFileSync(patchPath, patchContent, "utf8");
        await gitExec(["apply", "--check", patchPath], repoRoot);
        await gitExec(["apply", patchPath], repoRoot);
        applied = true;
        reason = "applied";
      } catch (err) {
        applied = false;
        reason = "apply_failed";
        applyError = err?.message || String(err);
      } finally {
        try {
          fs.rmSync(patchPath, { force: true });
        } catch {}
      }
    }
  }

  return {
    winner,
    ranked,
    applied,
    reason,
    ...(bountyResult || bountyError ? { blockedByRedTeam } : {}),
    ...(bountyResult ? { bountyResult } : {}),
    ...(bountyError ? { bountyError } : {}),
    ...(applyError ? { error: applyError } : {}),
  };
}

async function isValidGitRepo(repoRoot, gitExec) {
  if (typeof repoRoot !== "string" || !repoRoot.trim()) return false;
  try {
    const out = await gitExec(["rev-parse", "--is-inside-work-tree"], repoRoot, { readOnly: true });
    return String(out).trim() === "true";
  } catch {
    return false;
  }
}

export async function handleFusionAgenticChat({
  body,
  models,
  handleSingleModel,
  log,
  comboName,
  judgeModel,
  repoRoot,
  worktreeBaseDir,
  gitExec = defaultGitExec,
  tuning,
}) {
  const panel = Array.isArray(models) ? models.filter(Boolean) : [];
  if (panel.length === 0) {
    return new Response(
      JSON.stringify({ error: { message: "Fusion combo has no models" } }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  if (panel.length === 1) {
    return handleSingleModel(body, panel[0]);
  }

  const cfg = { ...FUSION_AGENTIC_DEFAULTS, ...(tuning || {}) };
  const minPanel = Math.min(Math.max(2, cfg.minPanel), panel.length);
  const judge = judgeModel && judgeModel.trim() ? judgeModel.trim() : panel[0];
  log?.info?.("FUSION_AGENTIC", `Combo "${comboName}" | panel=${panel.length} [${panel.join(", ")}] | judge=${judge}`);

  const { tools: _tools, tool_choice: _toolChoice, stream_options: _streamOptions, ...rest } = body || {};
  const panelBody = { ...rest, stream: false };
  if (Array.isArray(panelBody.messages)) {
    panelBody.messages = flattenToolHistory(panelBody.messages);
  } else if (Array.isArray(panelBody.input)) {
    panelBody.input = flattenToolHistory(panelBody.input);
  }

  const canUseWorktrees = await isValidGitRepo(repoRoot, gitExec);
  const resolvedBase = path.resolve(worktreeBaseDir || os.tmpdir());
  const runId = crypto.randomUUID().slice(0, 8);
  const worktrees = new Array(panel.length).fill(null);

  const createdWorktrees = new Set();

  try {
    if (canUseWorktrees) {
      fs.mkdirSync(resolvedBase, { recursive: true });
      for (let i = 0; i < panel.length; i++) {
        const wtDir = path.resolve(resolvedBase, `9r-wt-${runId}-${i}`);
        if (!wtDir.startsWith(resolvedBase + path.sep)) {
          throw new Error(`Invalid worktree path: ${wtDir}`);
        }
        createdWorktrees.add(wtDir);
        try {
          await gitExec(["worktree", "add", "--detach", wtDir, "HEAD"], repoRoot);
          worktrees[i] = wtDir;
        } catch (err) {
          log?.warn?.("FUSION_AGENTIC", `Worktree creation failed for ${panel[i]}`, { error: err?.message || String(err) });
          worktrees[i] = null;
        }
      }
    } else if (repoRoot) {
      log?.warn?.("FUSION_AGENTIC", `repoRoot "${repoRoot}" is not a valid git repo; running panel without worktrees`);
    }

    const calls = panel.map((m, i) => {
      const worktreePath = worktrees[i];
      const meta = worktreePath ? { worktreePath } : undefined;
      return withTimeout(handleSingleModel(panelBody, m, true, meta), cfg.panelHardTimeoutMs);
    });
    const settled = await collectPanel(calls, { ...cfg, minPanel });

    const answers = [];
    for (let i = 0; i < settled.length; i++) {
      const res = settled[i];
      const model = panel[i];
      if (!res || res.__timeout || res.__error) continue;
      if (!res.ok) {
        try { await res.body?.cancel?.(); } catch {}
        continue;
      }
      try {
        const json = await res.clone().json();
        const text = extractPanelText(json);
        let diff = "";
        if (worktrees[i]) {
          try {
            diff = String(await gitExec(["diff"], worktrees[i], { readOnly: true }) || "").trim();
          } catch {
            diff = "";
          }
        }
        if (text || diff) {
          answers.push({
            model,
            text: text || "(changes produced in workspace)",
            diff,
            worktreePath: worktrees[i],
          });
        }
      } catch (err) {
        log?.warn?.("FUSION_AGENTIC", `Panel ${model} unparseable`, { error: err?.message || String(err) });
      } finally {
        try { await res.body?.cancel?.(); } catch {}
      }
    }

    await Promise.allSettled(
      calls.map(async (p) => {
        const r = await p;
        if (r && !r.__timeout && !r.__error && typeof r?.body?.cancel === "function") {
          try { await r.body.cancel(); } catch {}
        }
      })
    );

    if (answers.length === 0) {
      log?.warn?.("FUSION_AGENTIC", "All panel models failed");
      return new Response(
        JSON.stringify({ error: { message: "All fusion panel models failed" } }),
        { status: 503, headers: { "Content-Type": "application/json" } }
      );
    }

    const arbiterCfg =
      cfg.arbiter === true
        ? {}
        : cfg.arbiter && typeof cfg.arbiter === "object" && cfg.arbiter.enabled !== false
          ? cfg.arbiter
          : null;

    let finalAnswers = answers;
    let selectedJudge = judge;
    let crossFamilyDiffPrompt = null;

    if (arbiterCfg) {
      const arbiterResult = await runTournamentArbiter({
        candidates: answers,
        verifyCommand: arbiterCfg.verifyCommand,
        lintCommand: arbiterCfg.lintCommand,
        runner: arbiterCfg.runner,
        repoRoot,
        applyWinner: Boolean(arbiterCfg.applyWinner),
        gitExec,
        redTeamBounty: arbiterCfg.redTeamBounty,
      });
      log?.info?.(
        "FUSION_AGENTIC",
        `Arbiter winner=${arbiterResult.winner?.model || "none"} score=${arbiterResult.winner?.score ?? "n/a"} applied=${arbiterResult.applied} (${arbiterResult.reason})`
      );
      if (arbiterResult.bountyResult) {
        log?.info?.(
          "FUSION_AGENTIC",
          `Red-team bounty confirmed=${arbiterResult.bountyResult.confirmedBugs.length}/${arbiterResult.bountyResult.results.length} totalBounty=${arbiterResult.bountyResult.totalBounty} hasConfirmedFailure=${arbiterResult.bountyResult.hasConfirmedFailure} blockedByRedTeam=${Boolean(arbiterResult.blockedByRedTeam)}`
        );
      }
      if (arbiterResult.ranked.length > 0) {
        finalAnswers = arbiterResult.ranked;
      }
      if (arbiterCfg.crossFamilyReview && arbiterResult.winner?.diff) {
        if (!judgeModel || !judgeModel.trim()) {
          const picked = selectCrossFamilyReviewer(
            arbiterCfg.reviewerCandidates || panel,
            [arbiterResult.winner.model]
          );
          if (picked) selectedJudge = picked;
        }
        crossFamilyDiffPrompt = buildCrossFamilyReviewPrompt(
          arbiterResult.winner.diff,
          arbiterCfg.context || ""
        );
      }
    }

    if (!crossFamilyDiffPrompt && answers.length === 1 && !answers[0].diff) {
      return handleSingleModel(body, answers[0].model);
    }

    const promptText = crossFamilyDiffPrompt || buildAgenticJudgePrompt(finalAnswers, cfg.maxDiffChars);
    const judgeBody = appendUserTurn(body || {}, promptText);
    log?.info?.("FUSION_AGENTIC", `Judging ${finalAnswers.length} answers with ${selectedJudge}`);
    return await handleSingleModel(judgeBody, selectedJudge);
  } finally {
    let needsPrune = false;
    for (const wtDir of createdWorktrees) {
      try {
        await gitExec(["worktree", "remove", "--force", wtDir], repoRoot);
      } catch {
        needsPrune = true;
      }
      try {
        fs.rmSync(wtDir, { recursive: true, force: true });
      } catch {
      }
    }
    if (needsPrune && repoRoot) {
      try {
        await gitExec(["worktree", "prune"], repoRoot);
      } catch {}
    }
  }
}

export function computeBrierPenalty(predictedProb, outcome) {
  const raw = Number(predictedProb);
  const p = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
  const y = outcome ? 1 : 0;
  return Number(((p - y) * (p - y)).toFixed(8));
}

export function updateBrierCalibration(calibrationMap, model, predictedProb, outcome) {
  const store = calibrationMap instanceof Map ? calibrationMap : new Map();
  const key = String(model ?? "").trim() || "unknown";
  const raw = Number(predictedProb);
  const p = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
  const y = outcome ? 1 : 0;
  const penalty = computeBrierPenalty(p, y);
  const prev = store.get(key) || {
    model: key,
    count: 0,
    brierSum: 0,
    brierScore: 0,
    successes: 0,
  };
  const count = prev.count + 1;
  const brierSum = Number((prev.brierSum + penalty).toFixed(8));
  const brierScore = Number((brierSum / count).toFixed(8));
  const entry = {
    model: key,
    count,
    brierSum,
    brierScore,
    successes: prev.successes + y,
    lastPenalty: penalty,
    lastPredictedProb: p,
    lastOutcome: Boolean(y),
    calibrationWeight: Number(Math.max(0, 1 - brierScore).toFixed(8)),
  };
  store.set(key, entry);
  return entry;
}

function interpretBreakerResult(res) {
  if (typeof res === "boolean") return res;
  if (res && typeof res === "object") {
    if (typeof res.reproduced === "boolean") return res.reproduced;
    if (typeof res.confirmed === "boolean") return res.confirmed;
    if (typeof res.failed === "boolean") return res.failed;
    if (typeof res.passed === "boolean") return !res.passed;
    if (typeof res.exitCode === "number") return res.exitCode !== 0;
    if (typeof res.code === "number") return res.code !== 0;
    if (typeof res.status === "number") return res.status !== 0;
  }
  return Boolean(res);
}

export async function runRedTeamBounty({
  coderPatch,
  breakerCandidates = [],
  runBreakerFn,
  calibrationMap = new Map(),
} = {}) {
  const map = calibrationMap instanceof Map ? calibrationMap : new Map();
  const list = Array.isArray(breakerCandidates) ? breakerCandidates : [];
  const results = [];
  let totalBounty = 0;

  for (const candidate of list) {
    const model = String(candidate?.model ?? "").trim() || "unknown";
    const test =
      candidate?.test ??
      candidate?.reproTest ??
      candidate?.reproductionTest ??
      candidate?.testCode ??
      candidate?.command ??
      null;
    const rawProb = Number(candidate?.predictedProb);
    const predictedProb = Number.isFinite(rawProb) ? Math.min(1, Math.max(0, rawProb)) : 0.5;
    const rawBase = Number(candidate?.baseBounty);
    const baseBounty = Number.isFinite(rawBase) && rawBase > 0 ? rawBase : 100;
    const hasTest = typeof test === "string" ? test.trim().length > 0 : Boolean(test);

    let reproduced = false;
    let error;
    if (hasTest && typeof runBreakerFn === "function") {
      try {
        const res = await runBreakerFn({ coderPatch, candidate, test, model });
        reproduced = interpretBreakerResult(res);
      } catch (err) {
        reproduced = false;
        error = err?.message || String(err);
      }
    }

    const calibration = updateBrierCalibration(map, model, predictedProb, reproduced);
    const brierPenalty = calibration.lastPenalty;
    const bounty = reproduced
      ? Number((baseBounty * (1 - 0.5 * brierPenalty)).toFixed(6))
      : 0;
    totalBounty = Number((totalBounty + bounty).toFixed(6));

    results.push({
      model,
      test,
      predictedProb,
      reproduced,
      outcome: reproduced ? 1 : 0,
      brierPenalty,
      bounty,
      calibration,
      ...(error ? { error } : {}),
    });
  }

  const confirmedBugs = results.filter((r) => r.reproduced);
  return {
    coderPatch,
    confirmedBugs,
    results,
    totalBounty,
    hasConfirmedFailure: confirmedBugs.length > 0,
    calibration: map,
  };
}
