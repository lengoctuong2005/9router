import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts/agent-board-install.py");

function runInstall(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-I", INSTALL_SCRIPT, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

describe("agent-board-install.py", () => {
  let tmpHome;
  let stubServer;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ab-install-test-"));
  });

  afterEach(async () => {
    if (stubServer) {
      await new Promise((r) => stubServer.close(() => r()));
      stubServer = null;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it("supports --dry-run without modifying files", async () => {
    const claudeDir = path.join(tmpHome, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const claudeSettings = path.join(claudeDir, "settings.json");
    const original = JSON.stringify({ theme: "dark" }, null, 2) + "\n";
    fs.writeFileSync(claudeSettings, original);

    const res = await runInstall(["--dry-run", "--harness", "claude", "--home", tmpHome]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("PreToolUse");
    expect(res.stdout).toContain("agent-board-hook.py");
    expect(fs.readFileSync(claudeSettings, "utf8")).toBe(original);
  });

  it("merges hooks idempotently with timestamped backup, preserves existing hooks, and uninstalls cleanly", async () => {
    const claudeDir = path.join(tmpHome, ".claude");
    const geminiDir = path.join(tmpHome, ".gemini");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(geminiDir, { recursive: true });

    const claudeSettings = path.join(claudeDir, "settings.json");
    const geminiSettings = path.join(geminiDir, "settings.json");

    fs.writeFileSync(
      claudeSettings,
      JSON.stringify({
        model: "sonnet",
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: "echo custom-pre-hook" }],
            },
          ],
        },
      })
    );
    fs.writeFileSync(geminiSettings, JSON.stringify({ selectedAuthType: "oauth" }));

    const first = await runInstall(["--harness", "claude,gemini", "--home", tmpHome, "--json"]);
    expect(first.code).toBe(0);
    const firstJson = JSON.parse(first.stdout);
    expect(firstJson.results.every((r) => r.changed === true)).toBe(true);
    expect(firstJson.results.every((r) => r.backup && fs.existsSync(r.backup))).toBe(true);

    const claudeAfter = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
    expect(claudeAfter.model).toBe("sonnet");
    expect(claudeAfter.hooks.PreToolUse).toHaveLength(2);
    expect(claudeAfter.hooks.PreToolUse[0].hooks[0].command).toBe("echo custom-pre-hook");
    expect(Object.keys(claudeAfter.hooks)).toEqual(
      expect.arrayContaining(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"])
    );

    const geminiAfter = JSON.parse(fs.readFileSync(geminiSettings, "utf8"));
    expect(geminiAfter.selectedAuthType).toBe("oauth");
    expect(Object.keys(geminiAfter.hooks)).toEqual(
      expect.arrayContaining(["SessionStart", "BeforeAgent", "BeforeTool", "AfterTool", "SessionEnd"])
    );
    expect(claudeAfter.hooks.PreToolUse[1].hooks[0].timeout).toBe(10);
    expect(geminiAfter.hooks.BeforeTool.at(-1).hooks[0].timeout).toBe(10000);

    const second = await runInstall(["--harness", "claude,gemini", "--home", tmpHome, "--json"]);
    expect(second.code).toBe(0);
    const secondJson = JSON.parse(second.stdout);
    expect(secondJson.results.every((r) => r.changed === false)).toBe(true);

    const uninstall = await runInstall(["--uninstall", "--harness", "claude,gemini", "--home", tmpHome, "--json"]);
    expect(uninstall.code).toBe(0);
    const claudeFinal = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
    expect(claudeFinal.hooks.PreToolUse).toHaveLength(1);
    expect(claudeFinal.hooks.PreToolUse[0].hooks[0].command).toBe("echo custom-pre-hook");
    expect(claudeFinal.hooks.SessionEnd).toBeUndefined();
  });

  it("runs doctor check against hooks, stub server, and SQLite DB", async () => {
    await runInstall(["--harness", "claude,gemini", "--home", tmpHome]);

    const dbDir = path.join(tmpHome, ".9router");
    fs.mkdirSync(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, "agent-board.db");
    const pyScript = `import sqlite3; c=sqlite3.connect(${JSON.stringify(dbPath)}); c.execute('CREATE TABLE IF NOT EXISTS t(x INT)'); c.commit(); c.close()`;
    await new Promise((resolve, reject) => {
      const p = spawn("python3", ["-I", "-c", pyScript]);
      p.on("error", reject);
      p.on("close", resolve);
    });

    stubServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => stubServer.listen(0, "127.0.0.1", r));
    const port = stubServer.address().port;

    const doc = await runInstall(
      ["doctor", "--harness", "claude,gemini", "--home", tmpHome, "--json"],
      { NINEROUTER_PORT: String(port), AGENT_BOARD_DB: dbPath }
    );
    expect(doc.code).toBe(0);
    const report = JSON.parse(doc.stdout);
    expect(report.hookScript.ok).toBe(true);
    expect(report.harnesses.claude.ok).toBe(true);
    expect(report.harnesses.gemini.ok).toBe(true);
    expect(report.server.ok).toBe(true);
    expect(report.database.ok).toBe(true);
  });

  it("generates Rust binary hook commands, matches both engines in is_our_hook, and switches engines idempotently", async () => {
    const pyCheck = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("inst", ${JSON.stringify(INSTALL_SCRIPT)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
assert mod.build_hook_command("/opt/9router-agent-hook", "pre_tool", "claude", engine="rust") == "/opt/9router-agent-hook pre_tool --harness claude"
assert mod.build_hook_command("/opt/9router-agent-hook", "post_tool", "gemini") == "/opt/9router-agent-hook post_tool --harness gemini"
assert mod.build_hook_command("/opt/agent-board-hook.py", "pre_tool", "claude") == "python3 -I /opt/agent-board-hook.py pre_tool --harness claude"
assert mod.is_our_hook({"command": "/opt/9router-agent-hook pre_tool --harness claude"}) is True
assert mod.is_our_hook({"command": "python3 -I /opt/agent-board-hook.py pre_tool --harness claude"}) is True
assert mod.is_our_hook({"command": "echo unrelated"}) is False
s1 = mod.merge_hooks({}, "claude", "/opt/agent-board-hook.py")
s2 = mod.merge_hooks(s1, "claude", "/opt/9router-agent-hook", engine="rust")
assert len(s2["hooks"]["PreToolUse"]) == 1
assert s2["hooks"]["PreToolUse"][0]["hooks"][0]["command"] == "/opt/9router-agent-hook pre_tool --harness claude"
s3 = mod.merge_hooks(s2, "claude", "/opt/agent-board-hook.py", engine="python")
assert len(s3["hooks"]["PreToolUse"]) == 1
assert s3["hooks"]["PreToolUse"][0]["hooks"][0]["command"] == "python3 -I /opt/agent-board-hook.py pre_tool --harness claude"
print("OK")
`;
    const pyRes = await new Promise((resolve, reject) => {
      const p = spawn("python3", ["-I", "-c", pyCheck], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      p.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      p.on("error", reject);
      p.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    expect(pyRes.stderr).toBe("");
    expect(pyRes.code).toBe(0);
    expect(pyRes.stdout.trim()).toBe("OK");

    const scriptDir = path.join(tmpHome, "bin");
    fs.mkdirSync(scriptDir, { recursive: true });
    const tempInstaller = path.join(scriptDir, "agent-board-install.py");
    const tempRustBin = path.join(scriptDir, "9router-agent-hook");
    fs.copyFileSync(INSTALL_SCRIPT, tempInstaller);
    fs.writeFileSync(tempRustBin, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(tempRustBin, 0o755);

    const runTempInstall = (args) =>
      new Promise((resolve, reject) => {
        const p = spawn("python3", ["-I", tempInstaller, ...args], { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        p.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
        p.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        p.on("error", reject);
        p.on("close", (code) => resolve({ code, stdout, stderr }));
      });

    const rustInstall = await runTempInstall(["--engine", "rust", "--harness", "claude", "--home", tmpHome, "--json"]);
    expect(rustInstall.code).toBe(0);
    const claudeSettings = path.join(tmpHome, ".claude", "settings.json");
    const afterRust = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
    expect(afterRust.hooks.PreToolUse[0].hooks[0].command).toBe(`${fs.realpathSync(tempRustBin)} pre_tool --harness claude`);

    const pySwitch = await runTempInstall(["--engine", "python", "--harness", "claude", "--home", tmpHome, "--json"]);
    expect(pySwitch.code).toBe(0);
    const afterPy = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
    expect(afterPy.hooks.PreToolUse).toHaveLength(1);
    expect(afterPy.hooks.PreToolUse[0].hooks[0].command).toContain("python3 -I");
    expect(afterPy.hooks.PreToolUse[0].hooks[0].command).toContain("agent-board-hook.py");

    const autoSwitch = await runTempInstall(["--engine", "auto", "--harness", "claude", "--home", tmpHome, "--json"]);
    expect(autoSwitch.code).toBe(0);
    const afterAuto = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
    expect(afterAuto.hooks.PreToolUse).toHaveLength(1);
    expect(afterAuto.hooks.PreToolUse[0].hooks[0].command).toBe(`${fs.realpathSync(tempRustBin)} pre_tool --harness claude`);
  });
});
