import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const BWRAP_BIN = "/usr/bin/bwrap";
const SYSTEM_RO_PATHS = ["/usr", "/lib", "/lib64", "/bin", "/etc/alternatives"];
const USERNS_PERMISSION_RE = /(?:setting up uid map|No permissions to create (?:a )?new namespace|unprivileged_userns_clone|Operation not permitted|EPERM|Permission denied)/i;

export function isBwrapAvailable() {
  try {
    fs.accessSync(BWRAP_BIN, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveContainedReadOnlyPaths(resolvedWorktree, readOnlyPaths) {
  if (!Array.isArray(readOnlyPaths)) return [];
  let canonicalWorktree = resolvedWorktree;
  try {
    canonicalWorktree = fs.realpathSync(resolvedWorktree);
  } catch {}
  const out = [];
  for (const item of readOnlyPaths) {
    if (typeof item !== "string" || !item.trim()) continue;
    const resolved = path.isAbsolute(item) ? path.resolve(item) : path.resolve(resolvedWorktree, item);
    let canonical = resolved;
    try {
      canonical = fs.realpathSync(resolved);
    } catch {}
    const rel = path.relative(canonicalWorktree, canonical);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      if (canonical !== canonicalWorktree) continue;
    }
    out.push(canonical);
  }
  return out;
}

export function buildBwrapArgs({
  worktreeDir,
  readOnlyPaths = [],
  allowNet = false,
  command = [],
  extraRoSystem = [],
} = {}) {
  if (typeof worktreeDir !== "string" || !worktreeDir.trim()) {
    throw new Error("worktreeDir is required");
  }
  const resolvedWorktree = path.resolve(worktreeDir);
  const args = ["--die-with-parent", "--new-session", "--clearenv"];

  for (const sysPath of SYSTEM_RO_PATHS) {
    if (fs.existsSync(sysPath)) {
      args.push("--ro-bind", sysPath, sysPath);
    }
  }
  if (Array.isArray(extraRoSystem)) {
    for (const extra of extraRoSystem) {
      if (typeof extra !== "string" || !extra.trim()) continue;
      const resolvedExtra = path.resolve(extra.trim());
      args.push("--ro-bind", resolvedExtra, resolvedExtra);
    }
  }

  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
  args.push("--bind", resolvedWorktree, resolvedWorktree);

  for (const roPath of resolveContainedReadOnlyPaths(resolvedWorktree, readOnlyPaths)) {
    args.push("--ro-bind", roPath, roPath);
  }

  args.push("--chdir", resolvedWorktree);
  if (!allowNet) {
    args.push("--unshare-net");
  }

  if (Array.isArray(command) && command.length > 0) {
    args.push("--", ...command.map((part) => String(part)));
  } else if (typeof command === "string" && command.trim()) {
    args.push("--", "/bin/sh", "-c", command);
  }

  return args;
}

export function runInBwrapSandbox({
  worktreeDir,
  readOnlyPaths = [],
  allowNet = false,
  command,
  timeoutMs = 30000,
  env = {},
  extraRoSystem = [],
} = {}) {
  if (typeof worktreeDir !== "string" || !worktreeDir.trim()) {
    throw new Error("worktreeDir is required");
  }
  const hasArrayCmd = Array.isArray(command) && command.length > 0;
  const hasStringCmd = typeof command === "string" && command.trim().length > 0;
  if (!hasArrayCmd && !hasStringCmd) {
    throw new Error("command is required");
  }

  const resolvedWorktree = path.resolve(worktreeDir);
  const existingRoPaths = resolveContainedReadOnlyPaths(resolvedWorktree, readOnlyPaths).filter((p) =>
    fs.existsSync(p)
  );
  const args = buildBwrapArgs({
    worktreeDir: resolvedWorktree,
    readOnlyPaths: existingRoPaths,
    allowNet,
    command: [],
    extraRoSystem,
  });

  if (env && typeof env === "object") {
    for (const [key, val] of Object.entries(env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || val === undefined || val === null) continue;
      args.push("--setenv", key, String(val));
    }
  }

  if (hasArrayCmd) {
    args.push("--", ...command.map((part) => String(part)));
  } else {
    args.push("--", "/bin/sh", "-c", command);
  }

  if (!isBwrapAvailable()) {
    return Promise.resolve({
      ok: false,
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: `bwrap binary not available at ${BWRAP_BIN}`,
      timedOut: false,
      usernsDenied: false,
      error: "bwrap_unavailable",
      args,
    });
  }

  const effectiveTimeout =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30000;

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    const child = spawn(BWRAP_BIN, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {}
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {}
      finish({
        ok: false,
        exitCode: null,
        signal: "SIGKILL",
        stdout,
        stderr,
        timedOut: true,
        usernsDenied: false,
        args,
      });
    }, effectiveTimeout);

    child.on("error", (err) => {
      finish({
        ok: false,
        exitCode: null,
        signal: null,
        stdout,
        stderr: stderr || err.message,
        timedOut,
        usernsDenied: USERNS_PERMISSION_RE.test(stderr || err.message),
        error: err.message,
        args,
      });
    });

    child.on("close", (code, signal) => {
      const usernsDenied = code !== 0 && !timedOut && USERNS_PERMISSION_RE.test(stderr);
      finish({
        ok: code === 0 && !timedOut,
        exitCode: code,
        signal: signal || null,
        stdout,
        stderr,
        timedOut,
        usernsDenied,
        args,
      });
    });
  });
}
