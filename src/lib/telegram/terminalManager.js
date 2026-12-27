import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";
import { childEnvironment } from "./security";

const MAX_BUFFER_CHARS = 12000;
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

const PYTHON_PTY_WRAPPER = [
  "import os, pty, select, sys, signal, time",
  "shell = sys.argv[1] if len(sys.argv) > 1 else '/bin/sh'",
  "shell_args = sys.argv[1:] if len(sys.argv) > 1 else [shell]",
  "pid, fd = pty.fork()",
  "if pid == 0:",
  "    os.execvp(shell, shell_args)",
  "def stop_shell(sig, _):",
  "    try: os.killpg(pid, signal.SIGHUP)",
  "    except ProcessLookupError: pass",
  "    try: os.close(fd)",
  "    except OSError: pass",
  "    deadline = time.monotonic() + 1",
  "    while time.monotonic() < deadline:",
  "        try:",
  "            if os.waitpid(pid, os.WNOHANG)[0]: sys.exit(0)",
  "        except ChildProcessError: sys.exit(0)",
  "        time.sleep(0.05)",
  "    try: os.killpg(pid, signal.SIGKILL)",
  "    except ProcessLookupError: pass",
  "    try: os.waitpid(pid, 0)",
  "    except ChildProcessError: pass",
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
  "        try: os.write(stdout_fd, data)",
  "        except OSError: stop_shell(signal.SIGTERM, None)",
  "    if stdin_fd in r:",
  "        try: data = os.read(stdin_fd, 4096)",
  "        except OSError: stop_shell(signal.SIGTERM, None)",
  "        if not data: stop_shell(signal.SIGTERM, None)",
  "        try: os.write(fd, data)",
  "        except OSError: break",
  "try:",
  "    _, status = os.waitpid(pid, 0)",
  "    sys.exit(os.waitstatus_to_exitcode(status))",
  "except ChildProcessError:",
  "    sys.exit(0)",
].join("\n");

export function stripAnsi(text) {
  return String(text ?? "")
    .replace(ANSI_REGEX, "")
    .replace(/\r\n/g, "\n")
    .replace(/[^\S\n]*\r/g, "");
}

function resolveZshArgs(shellBin) {
  if (path.basename(shellBin) !== "zsh") return [];
  const zdotdir = process.env.ZDOTDIR || process.env.HOME || "";
  if (!zdotdir) return ["-f"];
  const hasStartupFile = [".zshenv", ".zprofile", ".zshrc", ".zlogin"].some((f) =>
    fs.existsSync(path.join(zdotdir, f))
  );
  return hasStartupFile ? [] : ["-f"];
}

function resolveShellAndArgs() {
  if (process.platform === "win32") {
    return { cmd: process.env.ComSpec || "cmd.exe", args: [], mode: "pipe" };
  }
  const userShell = process.env.SHELL || "/bin/bash";
  const shellBin = fs.existsSync(userShell) ? userShell : "/bin/sh";
  const shellArgs = resolveZshArgs(shellBin);
  if (fs.existsSync("/usr/bin/python3") || fs.existsSync("/usr/local/bin/python3")) {
    return { cmd: "python3", args: ["-u", "-c", PYTHON_PTY_WRAPPER, shellBin, ...shellArgs], mode: "pty" };
  }
  return { cmd: shellBin, args: ["-i", ...shellArgs], mode: "pipe" };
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
    return !!(this.proc && this.proc.exitCode == null && this.proc.signalCode == null);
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
      detached: process.platform !== "win32",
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
      this.outputBuffer = redactSecretText((this.outputBuffer + clean).slice(-MAX_BUFFER_CHARS));
      for (const listener of this.listeners) {
        try { listener(clean, this.outputBuffer); } catch {}
      }
    };

    child.stdin?.on?.("error", () => {});
    child.stdout.on("data", handleChunk);
    child.stderr.on("data", handleChunk);
    child.on("close", (code) => {
      if (this.proc !== child) return;
      handleChunk(`\n[terminal exited with code ${code ?? 0}]\n`);
      this.proc = null;
    });
    child.on("error", (err) => {
      if (this.proc !== child) return;
      handleChunk(`\n[terminal error: ${err?.message || "spawn failed"}]\n`);
      this.proc = null;
    });
  }

  stop({ immediateKill = false } = {}) {
    if (!this.proc) return;
    const ref = this.proc;
    this.proc = null;
    try { ref.stdin?.end(); } catch {}
    const sig = immediateKill ? "SIGKILL" : "SIGTERM";
    let sentGroup = false;
    if (process.platform !== "win32" && ref.pid) {
      try {
        process.kill(-ref.pid, sig);
        sentGroup = true;
      } catch {}
    }
    if (!sentGroup) {
      try { ref.kill(sig); } catch {}
    }
    if (!immediateKill) {
      setTimeout(() => {
        try {
          if (ref.exitCode == null && ref.signalCode == null) {
            if (process.platform !== "win32" && ref.pid) {
              try { process.kill(-ref.pid, "SIGKILL"); return; } catch {}
            }
            ref.kill("SIGKILL");
          }
        } catch {}
      }, 1500).unref?.();
    }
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
    try {
      this.proc.stdin.write(`${String(text ?? "")}\n`);
    } catch (err) {
      throw new Error(err?.message || "Terminal write failed");
    }
  }

  writeRaw(bytes) {
    if (!this.isRunning()) this.start();
    if (!this.proc?.stdin?.writable) throw new Error("Terminal stdin unavailable");
    this.lastActivityAt = new Date().toISOString();
    try {
      this.proc.stdin.write(bytes);
    } catch (err) {
      throw new Error(err?.message || "Terminal write failed");
    }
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
