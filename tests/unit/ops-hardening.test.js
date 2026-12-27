import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

const tempDirs = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("ops hardening", () => {
  it("builds bridge child env using an allowlist without MCP_BRIDGE_TOKEN and preserves XAUTHORITY/SSH_AUTH_SOCK", async () => {
    vi.stubEnv("MCP_BRIDGE_NO_LISTEN", "1");
    vi.stubEnv("API_KEY_SECRET", ["parent", "secret", "val"].join("-"));
    vi.stubEnv("JWT_SECRET", ["jwt", "secret", "val"].join("-"));
    vi.stubEnv("LANG", "C.UTF-8");
    vi.stubEnv("XAUTHORITY", "/run/user/1000/.mutter-Xwaylandauth.test");
    vi.stubEnv("SSH_AUTH_SOCK", "/run/user/1000/ssh-agent.sock");

    const { buildSafeChildEnv } = await import("../../ops/companions/bridge.mjs");
    const env = buildSafeChildEnv({ CUSTOM_MCP_VAR: "allowed" });

    expect(env.API_KEY_SECRET).toBeUndefined();
    expect(env.JWT_SECRET).toBeUndefined();
    expect(env.MCP_BRIDGE_TOKEN).toBeUndefined();
    expect(env.LANG).toBe("C.UTF-8");
    expect(env.XAUTHORITY).toBe("/run/user/1000/.mutter-Xwaylandauth.test");
    expect(env.SSH_AUTH_SOCK).toBe("/run/user/1000/ssh-agent.sock");
    expect(env.CUSTOM_MCP_VAR).toBe("allowed");
    expect(env.PATH).toContain(path.dirname(process.execPath));
  });

  it("resolves live root dynamically, excludes SQLite sidecars from prune-backups ranking, and handles missing docker", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "9r-ops-test-"));
    tempDirs.push(tmpRoot);

    const backupDir = path.join(tmpRoot, ".gemini", "work", "9router-backups");
    const realTarget = path.join(tmpRoot, "real-target");
    const symlinkBackup = path.join(backupDir, "app-pre-link");
    const oldBackup = path.join(backupDir, "app-pre-01");
    const newBackup = path.join(backupDir, "app-pre-02");
    fs.mkdirSync(backupDir, { recursive: true });
    fs.mkdirSync(realTarget, { recursive: true });
    fs.writeFileSync(path.join(realTarget, "keep.txt"), "keep");
    fs.mkdirSync(oldBackup, { recursive: true });
    fs.mkdirSync(newBackup, { recursive: true });
    fs.symlinkSync(realTarget, symlinkBackup);

    const dbDir = path.join(tmpRoot, ".9router", "db");
    fs.mkdirSync(dbDir, { recursive: true });
    const dbOld = path.join(dbDir, "data.sqlite.bak_1");
    const dbOldShm = `${dbOld}-shm`;
    const dbMid = path.join(dbDir, "data.sqlite.bak_2");
    const dbNew = path.join(dbDir, "data.sqlite.bak_3");
    const dbNewShm = `${dbNew}-shm`;
    fs.writeFileSync(dbOld, "old");
    fs.writeFileSync(dbOldShm, "old-shm");
    fs.writeFileSync(dbMid, "mid");
    fs.writeFileSync(dbNew, "new");
    fs.writeFileSync(dbNewShm, "new-shm");

    const t1 = new Date(Date.now() - 120_000);
    const t2 = new Date(Date.now() - 60_000);
    const t3 = new Date(Date.now() - 10_000);
    const t4 = new Date(Date.now() - 1_000);
    fs.utimesSync(oldBackup, t2, t2);
    fs.utimesSync(newBackup, t3, t3);
    fs.utimesSync(dbOld, t1, t1);
    fs.utimesSync(dbMid, t2, t2);
    fs.utimesSync(dbNew, t3, t3);
    fs.utimesSync(dbOldShm, t4, t4);
    fs.utimesSync(dbNewShm, t4, t4);

    const nvmDir = path.join(tmpRoot, ".nvm", "versions", "node", "v99.1.0", "lib", "node_modules", "9router");
    fs.mkdirSync(nvmDir, { recursive: true });

    const opsPath = path.resolve(import.meta.dirname, "../../ops/bin/9router-ops");
    const pyScript = [
      "import argparse, importlib.machinery, importlib.util, json, os, shutil, subprocess, sys",
      "loader = importlib.machinery.SourceFileLoader('router_ops', sys.argv[1])",
      "spec = importlib.util.spec_from_loader(loader.name, loader)",
      "mod = importlib.util.module_from_spec(spec)",
      "loader.exec_module(mod)",
      "resolved = mod.resolve_live_root()",
      "rc = mod.cmd_clean_backups(argparse.Namespace(keep=1))",
      "prune_rc = mod.cmd_prune_backups(argparse.Namespace(keep=2, dry_run=False, json=False))",
      "calls = []",
      "mod.http_healthy = lambda *a, **kw: False",
      "mod.systemd_is_active = lambda *a, **kw: True",
      "mod.http_json = lambda *a, **kw: (200, {}, 1)",
      "mod.cmd_doctor = lambda *a, **kw: 0",
      "mod.HOOKS_CLI = '/nonexistent/hooks'",
      "orig_which = shutil.which",
      "mod.shutil.which = lambda cmd: None if cmd == 'docker' else orig_which(cmd)",
      "mod.subprocess.run = lambda cmd, **kw: (calls.append(cmd), subprocess.CompletedProcess(cmd, 0, '', ''))[1]",
      "heal_rc = mod.cmd_heal(argparse.Namespace(quiet=True))",
      "print(json.dumps({'resolved': resolved, 'rc': rc, 'prune_rc': prune_rc, 'heal_rc': heal_rc, 'calls': calls}))",
    ].join("\n");

    const res = spawnSync("python3", ["-B", "-c", pyScript, opsPath], {
      env: {
        HOME: tmpRoot,
        PATH: "/usr/bin:/bin",
      },
      encoding: "utf8",
    });

    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout.trim().split("\n").pop());
    expect(parsed.resolved).toBe(nvmDir);
    expect(parsed.rc).toBe(0);
    expect(parsed.prune_rc).toBe(0);
    expect(parsed.heal_rc).toBe(0);
    expect(parsed.calls.some((cmd) => cmd[0] === "docker")).toBe(false);
    expect(fs.existsSync(oldBackup)).toBe(false);
    expect(fs.existsSync(newBackup)).toBe(true);
    expect(fs.existsSync(dbOld)).toBe(false);
    expect(fs.existsSync(dbOldShm)).toBe(false);
    expect(fs.existsSync(dbMid)).toBe(true);
    expect(fs.existsSync(dbNew)).toBe(true);
    expect(fs.existsSync(dbNewShm)).toBe(true);
    expect(fs.lstatSync(symlinkBackup).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(realTarget, "keep.txt"))).toBe(true);
  });
});
