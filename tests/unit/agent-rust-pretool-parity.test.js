import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const RUST_BIN = path.join(REPO_ROOT, "rust/agent-board-hook/target/release/9router-pretool-guard");
const PY_HOOK = "/home/tuong/.gemini/hooks/pretooluse_pretool_guard.py";
const REAL_SANDBOX_JSON = "/home/tuong/.gemini/security/sandbox.json";

function runGuard(cmd, args, stdinData, env = {}) {
  return spawnSync(cmd, args, {
    input: stdinData,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 5000,
  });
}

describe("rust 9router-pretool-guard differential parity", () => {
  const tempDirs = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeEnv() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ptg-parity-"));
    tempDirs.push(tmp);
    const workspace = path.join(tmp, "workspace");
    const stateDir = path.join(tmp, "loop-state");
    const homeDir = path.join(tmp, "home");
    const geminiSec = path.join(homeDir, ".gemini", "security");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(geminiSec, { recursive: true });
    fs.copyFileSync(REAL_SANDBOX_JSON, path.join(geminiSec, "sandbox.json"));
    return {
      tmp,
      workspace,
      env: {
        HOME: homeDir,
        GEMINI_SYSTEM_ROOT: path.join(homeDir, ".gemini"),
        SANDBOX_CONFIG_PATH: path.join(geminiSec, "sandbox.json"),
        LOOP_GUARD_STATE_DIR: stateDir,
        TMPDIR: stateDir,
        NATIVE_ACTIVITY_PATH: path.join(tmp, "activity.jsonl"),
      },
    };
  }

  function assertParity(name, payloadStr, extraEnv = {}) {
    const { workspace, env } = makeEnv();
    const pyEnv = { ...env, GEMINI_SYSTEM_ROOT: "/home/tuong/.gemini", ...extraEnv };
    const rsEnv = { ...env, SANDBOX_CONFIG_PATH: REAL_SANDBOX_JSON, ...extraEnv };
    const py = runGuard("python3", [PY_HOOK], payloadStr, pyEnv);
    const rs = runGuard(RUST_BIN, [], payloadStr, rsEnv);
    expect(rs.status, `${name} (py=${py.status} stderr=${py.stderr}, rs=${rs.status} stderr=${rs.stderr})`).toBe(py.status);
    return { py, rs, workspace };
  }

  it("supports --version", () => {
    const res = runGuard(RUST_BIN, ["--version"], "");
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("9router-pretool-guard 0.1.0");
  });

  it("matches python on 30+ differential parity vectors", { timeout: 15000 }, () => {
    const { workspace } = makeEnv();
    const vectors = [
      ["empty stdin", "", 0],
      ["empty json object", "{}", 0],
      ["malformed json", "{bad-json", 2],
      ["non-object json array", "[1,2,3]", 2],
      ["normal Read", JSON.stringify({ tool_name: "Read", tool_input: { file_path: "README.md" }, cwd: workspace }), 0],
      ["normal Bash", JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" }, cwd: workspace }), 0],
      ["normal Edit", JSON.stringify({ tool_name: "Edit", tool_input: { file_path: "src/app.js", old_string: "a", new_string: "b" }, cwd: workspace }), 0],
      ["Write brand-new file in non-existent subdir", JSON.stringify({ tool_name: "Write", tool_input: { file_path: "new_dir/sub/file.txt", content: "hello" }, cwd: workspace }), 0],
      ["Write missing file_path", JSON.stringify({ tool_name: "Write", tool_input: { content: "hello" }, cwd: workspace }), 2],
      ["Write non-object tool_input", JSON.stringify({ tool_name: "Write", tool_input: "bad", cwd: workspace }), 2],
      ["NotebookEdit normal", JSON.stringify({ tool_name: "NotebookEdit", tool_input: { notebook_path: "nb.ipynb", new_source: "x=1" }, cwd: workspace }), 0],
      ["evasion hex ansi-c rm -rf /", JSON.stringify({ tool_name: "Bash", tool_input: { command: "$'\\x72\\x6d' -rf /" }, cwd: workspace }), 2],
      ["evasion backslash rm -fr /*", JSON.stringify({ tool_name: "Bash", tool_input: { command: "r\\m -fr /*" }, cwd: workspace }), 2],
      ["evasion fullwidth rm -rf /", JSON.stringify({ tool_name: "Bash", tool_input: { command: "ｒｍ -rf /" }, cwd: workspace }), 2],
      ["evasion IFS rm -rf /", JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm${IFS}-rf${IFS}/" }, cwd: workspace }), 2],
      ["hardline dd of=/dev/sda", JSON.stringify({ tool_name: "Bash", tool_input: { command: "dd if=/dev/zero of=/dev/sda bs=1M" }, cwd: workspace }), 2],
      ["hardline mkfs.ext4", JSON.stringify({ tool_name: "Bash", tool_input: { command: "mkfs.ext4 /dev/sda1" }, cwd: workspace }), 2],
      ["hardline fork bomb", JSON.stringify({ tool_name: "Bash", tool_input: { command: ":(){ :|:& };:" }, cwd: workspace }), 2],
      ["hardline shutdown", JSON.stringify({ tool_name: "Bash", tool_input: { command: "sudo shutdown -h now" }, cwd: workspace }), 2],
      ["hardline raw device redirect", JSON.stringify({ tool_name: "Bash", tool_input: { command: "echo x > /dev/nvme0n1" }, cwd: workspace }), 2],
      ["hardline kill -1", JSON.stringify({ tool_name: "Bash", tool_input: { command: "kill -9 -1" }, cwd: workspace }), 2],
      ["safe rm -rf ./tmp", JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf ./tmp/cache" }, cwd: workspace }), 0],
      ["vault-key in Bash", JSON.stringify({ tool_name: "Bash", tool_input: { command: "cat ~/.gemini/.vault-key" }, cwd: workspace }), 2],
      ["vault-key in Edit", JSON.stringify({ tool_name: "Edit", tool_input: { file_path: ".vault-key", new_string: "abc" }, cwd: workspace }), 2],
      ["protected config package.json blocked", JSON.stringify({ tool_name: "Edit", tool_input: { file_path: "package.json", new_string: "{}" }, cwd: workspace }), 2],
      ["protected config tsconfig.json blocked", JSON.stringify({ tool_name: "Write", tool_input: { file_path: "tsconfig.json", content: "{}" }, cwd: workspace }), 2],
      ["secret GitHub PAT", JSON.stringify({ tool_name: "Write", tool_input: { file_path: "a.js", content: "const k = '" + "ghp_" + "0123456789abcdefghijklmnopqrstuvwxyz';" }, cwd: workspace }), 2],
      ["secret AWS key", JSON.stringify({ tool_name: "Write", tool_input: { file_path: "a.js", content: "const a = '" + "AKIA" + "0123456789ABCDEF';" }, cwd: workspace }), 2],
      ["secret OpenAI key", JSON.stringify({ tool_name: "Write", tool_input: { file_path: "a.js", content: "const o = '" + "sk-proj-" + "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKL';" }, cwd: workspace }), 2],
      ["secret Private Key", JSON.stringify({ tool_name: "Write", tool_input: { file_path: "a.pem", content: "-----BEGIN RSA " + "PRIVATE KEY-----" }, cwd: workspace }), 2],
      ["secret token kv", JSON.stringify({ tool_name: "Write", tool_input: { file_path: "a.js", content: "const x = { " + "token" + ": '" + "my_secret_value_1234" + "' };" }, cwd: workspace }), 2],
    ];

    expect(vectors.length).toBeGreaterThanOrEqual(30);
    for (const [name, payload, expectedCode] of vectors) {
      const { py, rs } = assertParity(name, payload);
      expect(py.status, `expected py status for ${name}`).toBe(expectedCode);
      expect(rs.status, `expected rs status for ${name}`).toBe(expectedCode);
    }

    const pkgAllow = assertParity(
      "protected config allowed with env",
      JSON.stringify({ tool_name: "Edit", tool_input: { file_path: "package.json", new_string: "{}" }, cwd: workspace }),
      { GEMINI_ALLOW_PROTECTED_CONFIG: "1" }
    );
    expect(pkgAllow.rs.status).toBe(0);
  });

  it("matches python loop guard doom loop and verify reset", () => {
    const { workspace, env } = makeEnv();
    const pyEnv = { ...env, GEMINI_SYSTEM_ROOT: "/home/tuong/.gemini" };
    const rsEnv = { ...env, SANDBOX_CONFIG_PATH: REAL_SANDBOX_JSON };
    const nonce = `${Date.now()}-${Math.random()}`;
    const sidPy = `doom-py-${nonce}`;
    const sidRs = `doom-rs-${nonce}`;

    for (let i = 1; i <= 4; i++) {
      const pyCall = runGuard(
        "python3",
        [PY_HOOK],
        JSON.stringify({ session_id: sidPy, tool_name: "Edit", tool_input: { file_path: "x.js", new_string: "1" }, cwd: workspace }),
        pyEnv
      );
      const rsCall = runGuard(
        RUST_BIN,
        [],
        JSON.stringify({ session_id: sidRs, tool_name: "Edit", tool_input: { file_path: "x.js", new_string: "1" }, cwd: workspace }),
        rsEnv
      );
      expect(rsCall.status).toBe(pyCall.status);
      expect(rsCall.status).toBe(i === 4 ? 2 : 0);
    }

    const pyVerify = runGuard(
      "python3",
      [PY_HOOK],
      JSON.stringify({ session_id: sidPy, tool_name: "Bash", tool_input: { command: "npx vitest run" }, cwd: workspace }),
      pyEnv
    );
    const rsVerify = runGuard(
      RUST_BIN,
      [],
      JSON.stringify({ session_id: sidRs, tool_name: "Bash", tool_input: { command: "npx vitest run" }, cwd: workspace }),
      rsEnv
    );
    expect(rsVerify.status).toBe(0);
    expect(pyVerify.status).toBe(0);
  });

  it("enforces sandbox allowed_workspaces, forbidden_directories, and symlink escapes", () => {
    const { tmp, workspace, env } = makeEnv();
    const forbiddenDir = path.join(workspace, "forbidden");
    const outsideDir = path.join(tmp, "outside");
    fs.mkdirSync(forbiddenDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(workspace, "escape-link"));

    const sandboxPath = env.SANDBOX_CONFIG_PATH;
    fs.writeFileSync(
      sandboxPath,
      JSON.stringify({
        sandbox: {
          enabled: true,
          allowed_workspaces: [workspace],
          forbidden_directories: [forbiddenDir],
        },
      })
    );

    const allowedRes = runGuard(
      RUST_BIN,
      [],
      JSON.stringify({ tool_name: "Write", tool_input: { file_path: "ok/new.txt", content: "hi" }, cwd: workspace }),
      env
    );
    expect(allowedRes.status).toBe(0);

    const forbiddenRes = runGuard(
      RUST_BIN,
      [],
      JSON.stringify({ tool_name: "Write", tool_input: { file_path: "forbidden/secret.txt", content: "hi" }, cwd: workspace }),
      env
    );
    expect(forbiddenRes.status).toBe(2);

    const symlinkRes = runGuard(
      RUST_BIN,
      [],
      JSON.stringify({ tool_name: "Write", tool_input: { file_path: "escape-link/pwn.txt", content: "hi" }, cwd: workspace }),
      env
    );
    expect(symlinkRes.status).toBe(2);

    fs.symlinkSync(path.join(outsideDir, "nonexistent.txt"), path.join(workspace, "dangling-escape"));
    const danglingRes = runGuard(
      RUST_BIN,
      [],
      JSON.stringify({ tool_name: "Write", tool_input: { file_path: "dangling-escape", content: "hi" }, cwd: workspace }),
      env
    );
    expect(danglingRes.status).toBe(2);

    const utf8QuoteRes = runGuard(
      RUST_BIN,
      [],
      JSON.stringify({ tool_name: "Bash", tool_input: { command: "echo $'\\đ' $'\\ệ'" }, cwd: workspace }),
      env
    );
    expect(utf8QuoteRes.status).toBe(0);

    fs.writeFileSync(sandboxPath, "{bad-json");
    const malformedSandboxRes = runGuard(
      RUST_BIN,
      [],
      JSON.stringify({ tool_name: "Write", tool_input: { file_path: "ok/new.txt", content: "hi" }, cwd: workspace }),
      env
    );
    expect(malformedSandboxRes.status).toBe(2);
  });

  it("blocks PTG-01 hardline bypasses, PTG-02 Gemini replace+args, PTG-04 secret variants, and PTG-05 symlink loops", () => {
    const { workspace, env } = makeEnv();

    const ptg01Cmds = [
      " shutdown -h now",
      "sudo mkfs.ext4 /dev/sda",
      "echo ok\nshutdown -h now",
      "rm -rf /;",
    ];
    for (const command of ptg01Cmds) {
      const res = runGuard(
        RUST_BIN,
        [],
        JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: workspace }),
        env
      );
      expect(res.status, `expected block for ${JSON.stringify(command)}`).toBe(2);
    }

    const ptg02Res = runGuard(
      RUST_BIN,
      [],
      JSON.stringify({
        toolName: "replace",
        args: { file_path: "package.json", new_string: "{}" },
        cwd: workspace,
      }),
      env
    );
    expect(ptg02Res.status).toBe(2);

    const ptg04Payloads = [
      "const db_pass" + "word = 'super_secret_value_1';",
      "const k = '" + "SK_LIVE_" + "0123456789abcdefghij';",
      "-----begin openssh " + "private key-----",
    ];
    for (const content of ptg04Payloads) {
      const res = runGuard(
        RUST_BIN,
        [],
        JSON.stringify({
          tool_name: "Write",
          tool_input: { file_path: "a.js", content },
          cwd: workspace,
        }),
        env
      );
      expect(res.status, `expected secret block for ${content}`).toBe(2);
    }

    const loopA = path.join(workspace, "loop-a");
    const loopB = path.join(workspace, "loop-b");
    fs.symlinkSync(loopB, loopA);
    fs.symlinkSync(loopA, loopB);
    const ptg05Res = runGuard(
      RUST_BIN,
      [],
      JSON.stringify({
        tool_name: "Write",
        tool_input: { file_path: "loop-a", content: "hi" },
        cwd: workspace,
      }),
      env
    );
    expect(ptg05Res.status).toBe(2);
  });
});
