import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";
import { childEnvironment } from "./security";

const VALID_PERMISSION_MODES = new Set(["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk"]);

function resolveClaudeBin() {
  const localBin = path.join(os.homedir(), ".local", "bin", "claude");
  if (fs.existsSync(localBin)) return localBin;
  return process.platform === "win32" ? "claude.cmd" : "claude";
}

function extractTextFromMessageContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "tool_use") {
      parts.push(`[tool: ${block.name || "unknown"}]`);
    }
  }
  return parts.join("\n");
}

export class PersistentClaudeBridge {
  constructor(options = {}) {
    this.workDir = options.workDir || process.cwd();
    this.model = options.model || "";
    this.permissionMode = VALID_PERMISSION_MODES.has(options.permissionMode) ? options.permissionMode : "acceptEdits";
    this.spawnFn = options.spawnFn || spawn;
    this.proc = null;
    this.sessionId = null;
    this.startedAt = null;
    this.lastActivityAt = null;
    this.lastError = null;
    this.stdoutBuffer = "";
    this.stderrBuffer = "";
    this.activeTurn = null;
    this.queue = [];
    this.stopping = false;
    this.turnCount = 0;
  }

  configure(options = {}) {
    const nextWorkDir = options.workDir && fs.existsSync(options.workDir) ? options.workDir : process.cwd();
    const nextModel = String(options.model || "").trim();
    const nextPerm = VALID_PERMISSION_MODES.has(options.permissionMode) ? options.permissionMode : "acceptEdits";
    const changed = nextWorkDir !== this.workDir || nextModel !== this.model || nextPerm !== this.permissionMode;
    this.workDir = nextWorkDir;
    this.model = nextModel;
    this.permissionMode = nextPerm;
    if (changed && this.isRunning()) {
      this.restart({ resume: false });
    }
  }

  isRunning() {
    return !!(this.proc && this.proc.exitCode == null && this.proc.signalCode == null);
  }

  getStatus() {
    return {
      running: this.isRunning(),
      pid: this.proc?.pid || null,
      sessionId: this.sessionId,
      workDir: this.workDir,
      model: this.model || "default",
      permissionMode: this.permissionMode,
      busy: !!this.activeTurn,
      queued: this.queue.length,
      turnCount: this.turnCount,
      startedAt: this.startedAt,
      lastActivityAt: this.lastActivityAt,
      lastError: this.lastError,
    };
  }

  start({ resume = false } = {}) {
    if (this.isRunning()) return;
    this.stopping = false;
    this.lastError = null;
    this.stdoutBuffer = "";
    this.stderrBuffer = "";

    const args = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", this.permissionMode,
    ];
    if (this.model) args.push("--model", this.model);
    if (resume && this.sessionId) args.push("--resume", this.sessionId);

    const cwd = fs.existsSync(this.workDir) ? this.workDir : process.cwd();
    const child = this.spawnFn(resolveClaudeBin(), args, {
      cwd,
      env: childEnvironment(),
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc = child;
    this.startedAt = new Date().toISOString();
    this.lastActivityAt = this.startedAt;

    child.stdin?.on?.("error", () => {});
    child.stdout.on("data", (chunk) => { if (this.proc === child) this.#onStdout(chunk); });
    child.stderr.on("data", (chunk) => {
      if (this.proc !== child) return;
      const text = redactSecretText(chunk.toString("utf8"));
      this.stderrBuffer = (this.stderrBuffer + text).slice(-4000);
    });

    child.on("error", (err) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.lastError = redactSecretText(err?.message || "Failed to spawn claude");
      this.#failActiveTurn(new Error(this.lastError));
    });

    child.on("close", (code, signal) => {
      if (this.proc !== child) return;
      this.proc = null;
      if (!this.stopping && this.activeTurn) {
        const tail = this.stderrBuffer.trim().split("\n").slice(-3).join(" ");
        const msg = tail || `Claude exited (${code ?? signal ?? "unknown"})`;
        this.lastError = redactSecretText(msg);
        this.#failActiveTurn(new Error(this.lastError));
      }
    });
  }

  stop({ immediateKill = false } = {}) {
    this.stopping = true;
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      item.reject(new Error("Claude session stopped"));
    }
    this.#failActiveTurn(new Error("Claude session stopped"));
    if (this.proc) {
      const ref = this.proc;
      this.proc = null;
      try { ref.stdin?.end(); } catch {}
      try { ref.kill(immediateKill ? "SIGKILL" : "SIGTERM"); } catch {}
      if (!immediateKill) {
        setTimeout(() => {
          try { if (ref.exitCode == null && ref.signalCode == null) ref.kill("SIGKILL"); } catch {}
        }, 2000).unref?.();
      }
    }
  }

  restart({ resume = false } = {}) {
    const prevSession = resume ? this.sessionId : null;
    this.stop();
    if (!resume) this.sessionId = null;
    else this.sessionId = prevSession;
    this.start({ resume });
  }

  interrupt() {
    if (!this.activeTurn) return false;
    if (this.isRunning()) {
      try {
        this.proc.kill("SIGINT");
        return true;
      } catch {}
    }
    return false;
  }

  sendPrompt(prompt, onProgress) {
    const text = String(prompt ?? "").trim();
    if (!text) return Promise.reject(new Error("Empty prompt"));

    return new Promise((resolve, reject) => {
      this.queue.push({ text, onProgress, resolve, reject });
      this.#pumpQueue();
    });
  }

  #pumpQueue() {
    if (this.activeTurn || this.queue.length === 0) return;
    if (!this.isRunning()) {
      this.start({ resume: !!this.sessionId });
    }
    if (!this.proc?.stdin?.writable) {
      const err = new Error(this.lastError || "Claude stdin is not writable");
      while (this.queue.length > 0) {
        const item = this.queue.shift();
        item.reject(err);
      }
      return;
    }

    const next = this.queue.shift();
    this.turnCount += 1;
    this.lastActivityAt = new Date().toISOString();
    this.activeTurn = {
      ...next,
      chunks: [],
      tools: [],
      resultText: "",
      costUsd: null,
      durationMs: null,
    };

    const payload = JSON.stringify({
      type: "user",
      message: { role: "user", content: next.text },
    });

    try {
      this.proc.stdin.write(`${payload}\n`);
    } catch (err) {
      this.#failActiveTurn(err);
    }
  }

  #onStdout(chunk) {
    this.stdoutBuffer += chunk.toString("utf8");
    let nlIdx = this.stdoutBuffer.indexOf("\n");
    while (nlIdx !== -1) {
      const line = this.stdoutBuffer.slice(0, nlIdx).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(nlIdx + 1);
      if (line) this.#handleJsonLine(line);
      nlIdx = this.stdoutBuffer.indexOf("\n");
    }
  }

  #handleJsonLine(line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }

    if (event.session_id && typeof event.session_id === "string") {
      this.sessionId = event.session_id;
    }

    const turn = this.activeTurn;
    if (!turn) return;

    if (event.type === "assistant") {
      this.lastActivityAt = new Date().toISOString();
      const raw = extractTextFromMessageContent(event.message?.content);
      if (raw) {
        const cleaned = redactSecretText(raw);
        turn.chunks.push(cleaned);
        if (typeof turn.onProgress === "function") {
          try { turn.onProgress(turn.chunks.join("\n")); } catch {}
        }
      }
      return;
    }

    if (event.type === "result") {
      const finalRaw = typeof event.result === "string" && event.result.trim()
        ? event.result
        : turn.chunks.join("\n");
      const text = redactSecretText(finalRaw || "(no output)");
      const meta = {
        sessionId: this.sessionId,
        costUsd: typeof event.total_cost_usd === "number" ? event.total_cost_usd : null,
        durationMs: typeof event.duration_ms === "number" ? event.duration_ms : null,
        isError: !!event.is_error,
      };
      this.activeTurn = null;
      this.lastActivityAt = new Date().toISOString();
      if (event.is_error) {
        turn.reject(new Error(text));
      } else {
        turn.resolve({ text, ...meta });
      }
      this.#pumpQueue();
    }
  }

  #failActiveTurn(err) {
    const turn = this.activeTurn;
    if (!turn) return;
    this.activeTurn = null;
    turn.reject(err);
    this.#pumpQueue();
  }
}
