import { spawn } from "node:child_process";
import fs from "node:fs";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";
import { childEnvironment } from "./security";

const MAX_BUFFER_CHARS = 12000;
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

const PYTHON_PTY_WRAPPER = [
  "import os, pty, select, sys, signal, time",
  "shell = sys.argv[1] if len(sys.argv) > 1 else '/bin/sh'",
  "pid, fd = pty.fork()",
  "if pid == 0:",
  "    os.execvp(shell, [shell])",
  "def stop_shell(sig, _):",
  "    try: os.killpg(pid, signal.SIGHUP)",
  "    except ProcessLookupError: pass",
  "    os.close(fd)",
  "    deadline = time.monotonic() + 1",
  "    while time.monotonic() < deadline:",
  "        if os.waitpid(pid, os.WNOHANG)[0]: sys.exit(0)",
  "        time.sleep(0.05)",
  "    try: os.killpg(pid, signal.SIGKILL)",
  "    except ProcessLookupError: pass",
  "    os.waitpid(pid, 0)",
  "    sys.exit(0)",
  "signal.signal(signal.SIGTERM, stop_shell)",
  "stdin_fd = sys.stdin.fileno()",
  "stdout_fd = sys.stdout.fileno()",
  "while True:",
  "    r, _, _ = select.select([fd, stdin_fd], [], [])",
  "    if fd in r:",
  "        try: data = os.read(fd, 4096)",
  "        except OSError: break",
  "        if not data: break",
  "        os.write(stdout_fd, data)",
  "    if stdin_fd in r:",
  "        data = os.read(stdin_fd, 4096)",
  "        if not data: break",
  "        os.write(fd, data)",
  "_, status = os.waitpid(pid, 0)",
  "sys.exit(os.waitstatus_to_exitcode(status))",
].join("\n");

export function stripAnsi(text) {
  return String(text ?? "")
    .replace(ANSI_REGEX, "")
    .replace(/\r\n/g, "\n")
    .replace(/[^\S\n]*\r/g, "");
}

function resolveShellAndArgs() {
  if (process.platform === "win32") {
    return { cmd: process.env.ComSpec || "cmd.exe", args: [], mode: "pipe" };
  }
  const userShell = process.env.SHELL || "/bin/bash";
  const shellBin = fs.existsSync(userShell) ? userShell : "/bin/sh";
  if (fs.existsSync("/usr/bin/python3") || fs.existsSync("/usr/local/bin/python3")) {
    return { cmd: "python3", args: ["-u", "-c", PYTHON_PTY_WRAPPER, shellBin], mode: "pty" };
  }
  return { cmd: shellBin, args: ["-i"], mode: "pipe" };
}

export class PersistentTerminalManager {
  constructor(options = {}) {
    this.workDir = options.workDir || process.cwd();
    this.proc = null;
    this.mode = "pipe";
    this.startedAt = null;
    this.lastActivityAt = null;
    this.outputBuffer = "";
    this.listeners = new Set();
  }

  configure(options = {}) {
    const nextWorkDir = options.workDir && fs.existsSync(options.workDir) ? options.workDir : process.cwd();
    if (nextWorkDir !== this.workDir) {
      this.workDir = nextWorkDir;
      if (this.isRunning()) this.restart();
    }
  }

  isRunning() {
    return !!(this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  getStatus() {
    return {
      running: this.isRunning(),
      pid: this.proc?.pid || null,
      mode: this.mode,
      workDir: this.workDir,
      startedAt: this.startedAt,
      lastActivityAt: this.lastActivityAt,
      bufferLength: this.outputBuffer.length,
    };
  }

  onOutput(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start() {
    if (this.isRunning()) return;
    const { cmd, args, mode } = resolveShellAndArgs();
    this.mode = mode;
    const cwd = fs.existsSync(this.workDir) ? this.workDir : process.cwd();
    const child = spawn(cmd, args, {
      cwd,
      env: {
        ...childEnvironment(),
        TERM: "xterm-256color",
        COLUMNS: "100",
        LINES: "30",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc = child;
    this.startedAt = new Date().toISOString();

    const handleChunk = (chunk) => {
      if (this.proc !== child) return;
      const clean = redactSecretText(stripAnsi(chunk.toString("utf8")));
      if (!clean) return;
      this.lastActivityAt = new Date().toISOString();
      this.outputBuffer = (this.outputBuffer + clean).slice(-MAX_BUFFER_CHARS);
      for (const listener of this.listeners) {
        try { listener(clean, this.outputBuffer); } catch {}
      }
    };

    child.stdout.on("data", handleChunk);
    child.stderr.on("data", handleChunk);
    child.on("close", (code) => {
      if (this.proc !== child) return;
      handleChunk(`\n[terminal exited with code ${code ?? 0}]\n`);
      this.proc = null;
    });
    child.on("error", (err) => {
      handleChunk(`\n[terminal error: ${err?.message || "spawn failed"}]\n`);
    });
  }

  stop() {
    if (!this.proc) return;
    try { this.proc.kill("SIGTERM"); } catch {}
    const ref = this.proc;
    setTimeout(() => {
      try { if (ref.exitCode === null) ref.kill("SIGKILL"); } catch {}
    }, 1500).unref?.();
    this.proc = null;
  }

  restart() {
    this.stop();
    this.outputBuffer = "";
    this.start();
  }

  writeLine(text) {
    if (!this.isRunning()) this.start();
    if (!this.proc?.stdin?.writable) throw new Error("Terminal stdin unavailable");
    this.lastActivityAt = new Date().toISOString();
    this.proc.stdin.write(`${String(text ?? "")}\n`);
  }

  writeRaw(bytes) {
    if (!this.isRunning()) this.start();
    if (!this.proc?.stdin?.writable) throw new Error("Terminal stdin unavailable");
    this.lastActivityAt = new Date().toISOString();
    this.proc.stdin.write(bytes);
  }

  sendCtrlC() {
    if (!this.isRunning()) return false;
    try {
      if (this.mode === "pty" && this.proc?.stdin?.writable) {
        this.proc.stdin.write("\x03");
      } else {
        this.proc.kill("SIGINT");
      }
      return true;
    } catch {
      return false;
    }
  }

  sendCtrlD() {
    if (!this.isRunning()) return false;
    try {
      if (this.proc?.stdin?.writable) {
        this.proc.stdin.write("\x04");
        return true;
      }
    } catch {}
    return false;
  }

  getTail(maxChars = 3400) {
    return this.outputBuffer.slice(-maxChars);
  }
}
