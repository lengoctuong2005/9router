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
          answers.push({ model, text: text || "(changes produced in workspace)", diff });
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

    if (answers.length === 1 && !answers[0].diff) {
      return handleSingleModel(body, answers[0].model);
    }

    const judgeBody = appendUserTurn(body || {}, buildAgenticJudgePrompt(answers, cfg.maxDiffChars));
    log?.info?.("FUSION_AGENTIC", `Judging ${answers.length} answers with ${judge}`);
    return await handleSingleModel(judgeBody, judge);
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
