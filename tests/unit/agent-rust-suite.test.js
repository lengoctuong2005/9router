import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const RELEASE_DIR = path.join(REPO_ROOT, "rust/agent-board-hook/target/release");
const GUIDE_BIN = path.join(RELEASE_DIR, "9router-guide-hook");
const AUTO_MODE_BIN = path.join(RELEASE_DIR, "9router-auto-mode");
const VERIFIER_BIN = path.join(RELEASE_DIR, "9router-post-verifier");
const AGENTS_BIN = path.join(RELEASE_DIR, "9router-agents");
const AGENT_MCP_BIN = path.join(RELEASE_DIR, "9router-agent-mcp");

function startMockServer(handler) {
  return new Promise((resolve) => {
    const requests = [];
    let socketCount = 0;
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        const parsed = body ? JSON.parse(body) : null;
        requests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: parsed,
        });
        handler(req, res, parsed, requests);
      });
    });
    server.on("connection", () => {
      socketCount += 1;
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        requests,
        getSocketCount: () => socketCount,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function getUnusedPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function runBin(binPath, args, stdinData, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binPath, args, {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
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
    child.stdin.on("error", () => {});
    if (stdinData) {
      child.stdin.write(stdinData);
    }
    child.stdin.end();
  });
}

describe("rust suite binaries", () => {
  let server;
  let tempDirs = [];

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("9router-guide-hook handles short prompt no-op, user_prompt JSON, pre_compact raw text, and fail-open", async () => {
    const ver = await runBin(GUIDE_BIN, ["--version"], "");
    expect(ver.code).toBe(0);
    expect(ver.stdout.trim()).toBe("9router-guide-hook 0.1.0");

    server = await startMockServer((req, res, body) => {
      if (req.url === "/api/native-guide") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            injected: `guide:${body.action}:${body.sessionKey || ""}`,
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const env = { NINEROUTER_PORT: String(server.port) };

    const shortRes = await runBin(
      GUIDE_BIN,
      ["user_prompt"],
      JSON.stringify({ prompt: "too short", cwd: "/tmp/proj" }),
      env
    );
    expect(shortRes.code).toBe(0);
    expect(shortRes.stdout).toBe("");
    expect(server.requests).toHaveLength(0);

    const promptRes = await runBin(
      GUIDE_BIN,
      ["user_prompt"],
      JSON.stringify({
        prompt: "explain how routing works across providers",
        cwd: "/tmp/proj",
        session_id: "sess-1",
      }),
      env
    );
    expect(promptRes.code).toBe(0);
    const parsedOut = JSON.parse(promptRes.stdout.trim());
    expect(parsedOut.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(parsedOut.hookSpecificOutput.additionalContext).toBe("guide:route:sess-1");
    expect(server.requests[0].method).toBe("POST");
    expect(server.requests[0].url).toBe("/api/native-guide");
    expect(server.requests[0].body.action).toBe("route");

    const compactRes = await runBin(
      GUIDE_BIN,
      ["pre_compact"],
      JSON.stringify({
        cwd: "/tmp/proj",
        summary: "compacted context summary",
        session_id: "sess-2",
      }),
      env
    );
    expect(compactRes.code).toBe(0);
    expect(compactRes.stdout.trim()).toBe("guide:checkpoint.save:sess-2");
    expect(server.requests[1].body.action).toBe("checkpoint.save");

    const deadPort = await getUnusedPort();
    const deadRes = await runBin(
      GUIDE_BIN,
      ["user_prompt"],
      JSON.stringify({
        prompt: "explain how routing works across providers",
        cwd: "/tmp/proj",
      }),
      { NINEROUTER_PORT: String(deadPort) }
    );
    expect(deadRes.code).toBe(0);
    expect(deadRes.stdout).toBe("");
  });

  it("9router-auto-mode detects workspace/Vietnamese prompts, respects cooldown and modeLocked, prints banner, and fails open", async () => {
    const tmpHome = makeTempDir("9router-auto-home-");
    const stateDir = path.join(tmpHome, ".9router");
    fs.mkdirSync(stateDir, { recursive: true });
    const statePath = path.join(stateDir, "control-state.json");

    const wsDir = makeTempDir("9router-auto-ws-");
    fs.writeFileSync(path.join(wsDir, "Cargo.toml"), "[package]\nname = \"demo\"\n");

    server = await startMockServer((req, res, body) => {
      if (req.url === "/api/native-control" && body?.action === "auto.detect") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            activeMode: "code",
            actionResult: {
              applied: true,
              detection: {
                recommendedMode: "code",
                reason: "detected workspace/prompt",
              },
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const baseEnv = {
      HOME: tmpHome,
      NINEROUTER_PORT: String(server.port),
    };

    fs.writeFileSync(statePath, JSON.stringify({ activeMode: "eco" }));
    const wsRes = await runBin(
      AUTO_MODE_BIN,
      ["session"],
      JSON.stringify({ cwd: wsDir, prompt: "hello" }),
      baseEnv
    );
    expect(wsRes.code).toBe(0);
    expect(wsRes.stdout.trim()).toBe(
      "[9ROUTER AUTO-MODE] Switched to code: detected workspace/prompt"
    );
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].url).toBe("/api/native-control");
    expect(server.requests[0].body.trigger).toBe("session");

    const vnRes = await runBin(
      AUTO_MODE_BIN,
      ["prompt"],
      JSON.stringify({ cwd: tmpHome, prompt: "hãy sửa lỗi endpoint này" }),
      baseEnv
    );
    expect(vnRes.code).toBe(0);
    expect(vnRes.stdout.trim()).toContain("[9ROUTER AUTO-MODE] Switched to code:");
    expect(server.requests).toHaveLength(2);

    fs.writeFileSync(
      statePath,
      JSON.stringify({
        activeMode: "eco",
        updatedAt: new Date().toISOString(),
        minSwitchIntervalSec: 60,
      })
    );
    const coolRes = await runBin(
      AUTO_MODE_BIN,
      ["prompt"],
      JSON.stringify({ cwd: wsDir, prompt: "fix rust bug" }),
      baseEnv
    );
    expect(coolRes.code).toBe(0);
    expect(coolRes.stdout).toBe("");
    expect(server.requests).toHaveLength(2);

    fs.writeFileSync(
      statePath,
      JSON.stringify({ activeMode: "eco", modeLocked: true })
    );
    const lockedRes = await runBin(
      AUTO_MODE_BIN,
      ["prompt"],
      JSON.stringify({ cwd: wsDir, prompt: "fix rust bug" }),
      baseEnv
    );
    expect(lockedRes.code).toBe(0);
    expect(lockedRes.stdout).toBe("");
    expect(server.requests).toHaveLength(2);

    fs.writeFileSync(statePath, JSON.stringify({ activeMode: "eco" }));
    const deadPort = await getUnusedPort();
    const deadRes = await runBin(
      AUTO_MODE_BIN,
      ["prompt"],
      JSON.stringify({ cwd: wsDir, prompt: "fix rust bug" }),
      { HOME: tmpHome, NINEROUTER_PORT: String(deadPort) }
    );
    expect(deadRes.code).toBe(0);
    expect(deadRes.stdout).toBe("");
  });

  it("9router-post-verifier validates JSON, detects split-fixture secrets, ignores missing files, and delegates .py errors", async () => {
    const tmpDir = makeTempDir("9router-ver-");
    const tmpHome = makeTempDir("9router-ver-home-");
    const scriptsDir = path.join(tmpHome, ".gemini", "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.writeFileSync(
      path.join(scriptsDir, "hook_post_tool_verifier.py"),
      [
        "import json, py_compile, sys",
        "data = json.loads(sys.stdin.read() or '{}')",
        "p = (data.get('tool_input') or {}).get('file_path') or ''",
        "try:",
        "    py_compile.compile(p, doraise=True)",
        "except Exception as exc:",
        "    sys.stderr.write(f'[PYTHON SYNTAX ERROR]: {exc}\\n')",
      ].join("\n")
    );

    const validJson = path.join(tmpDir, "ok.json");
    fs.writeFileSync(validJson, JSON.stringify({ ok: true }));
    const okRes = await runBin(
      VERIFIER_BIN,
      [],
      JSON.stringify({ tool_input: { file_path: validJson } }),
      { HOME: tmpHome }
    );
    expect(okRes.code).toBe(0);
    expect(okRes.stderr).toBe("");

    const badJson = path.join(tmpDir, "bad.json");
    fs.writeFileSync(badJson, "{invalid");
    const badRes = await runBin(
      VERIFIER_BIN,
      [],
      JSON.stringify({ tool_input: { file_path: badJson } }),
      { HOME: tmpHome }
    );
    expect(badRes.code).toBe(0);
    expect(badRes.stderr).toContain("[JSON FORMAT ERROR]");

    const secretFile = path.join(tmpDir, "cfg.txt");
    const ghPrefix = ["gh", "p_"].join("");
    const ghTail = ["1234", "5678", "90ab", "cdef", "1234", "5678", "90ab", "cdef", "1234"].join("");
    fs.writeFileSync(secretFile, `token=${ghPrefix}${ghTail}\n`);
    const secRes = await runBin(
      VERIFIER_BIN,
      [],
      JSON.stringify({ tool_input: { file_path: secretFile } }),
      { HOME: tmpHome }
    );
    expect(secRes.code).toBe(0);
    expect(secRes.stderr).toContain("[SECURITY ALERT]");
    expect(secRes.stderr).toContain("GitHub Personal Access Token");

    const missingRes = await runBin(
      VERIFIER_BIN,
      [],
      JSON.stringify({ tool_input: { file_path: path.join(tmpDir, "missing.json") } }),
      { HOME: tmpHome }
    );
    expect(missingRes.code).toBe(0);
    expect(missingRes.stderr).toBe("");

    const badPy = path.join(tmpDir, "broken.py");
    fs.writeFileSync(badPy, "def broken(:\n    pass\n");
    const pyRes = await runBin(
      VERIFIER_BIN,
      [],
      JSON.stringify({ tool_input: { file_path: badPy } }),
      { HOME: tmpHome }
    );
    expect(pyRes.code).toBe(0);
    expect(pyRes.stderr).toContain("[PYTHON SYNTAX ERROR]");

    server = await startMockServer((req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, alertsCreated: 0, file: body?.filePath }));
    });
    const jsOk = path.join(tmpDir, "api.js");
    fs.writeFileSync(jsOk, "export function greet(name) { return name; }\n");
    const driftRes = await runBin(
      VERIFIER_BIN,
      [],
      JSON.stringify({ cwd: tmpDir, session_id: "sess-1", tool_input: { file_path: jsOk } }),
      { HOME: tmpHome, NINEROUTER_PORT: String(server.port) }
    );
    expect(driftRes.code).toBe(0);
    expect(driftRes.stderr).toBe("");
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].url).toBe("/api/native-agents/contract-drift");
    expect(server.requests[0].body).toMatchObject({
      repoRoot: tmpDir,
      filePath: jsOk,
      sessionId: "sess-1",
    });

    const pyOk = path.join(tmpDir, "mod.py");
    fs.writeFileSync(pyOk, "def py_export(a, b):\n    return a + b\n");
    const pyDriftRes = await runBin(
      VERIFIER_BIN,
      [],
      JSON.stringify({ cwd: tmpDir, session_id: "sess-1", tool_input: { file_path: pyOk } }),
      { HOME: tmpHome, NINEROUTER_PORT: String(server.port) }
    );
    expect(pyDriftRes.code).toBe(0);
    expect(pyDriftRes.stderr).toBe("");
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1].body).toMatchObject({
      repoRoot: tmpDir,
      filePath: pyOk,
      sessionId: "sess-1",
    });
  });

  it("9router-agents executes --version, status --json, who, claim, release, and room open/post/read", async () => {
    const ver = await runBin(AGENTS_BIN, ["--version"], "");
    expect(ver.code).toBe(0);
    expect(ver.stdout.trim()).toBe("9router-agents 0.1.0");

    server = await startMockServer((req, res, body) => {
      if (req.method === "GET" && req.url.startsWith("/api/native-agents")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            agents: [{ sessionId: "s-1", status: "active" }],
            claims: [],
            rooms: [],
          })
        );
        return;
      }
      if (req.method === "POST" && req.url === "/api/native-agents") {
        const action = body?.action;
        if (action === "conflict.check") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conflict: false, owners: [] }));
          return;
        }
        if (action === "claim.add") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, claimed: body.paths }));
          return;
        }
        if (action === "claim.release") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, released: body.paths }));
          return;
        }
        if (action === "room.create") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, room: { id: "room-1", topic: body.topic } }));
          return;
        }
        if (action === "room.post") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, message: { id: 1, body: body.body } }));
          return;
        }
        if (action === "room.read") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              room: { id: body.roomId || "room-1", topic: "sync" },
              messages: [{ id: 1, from: "s-1", kind: "note", body: "hi" }],
            })
          );
          return;
        }
      }
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unexpected" }));
    });

    const env = { NINEROUTER_PORT: String(server.port) };

    const statusRes = await runBin(AGENTS_BIN, ["status", "--json"], "", env);
    expect(statusRes.code).toBe(0);
    expect(JSON.parse(statusRes.stdout).agents[0].sessionId).toBe("s-1");

    const whoRes = await runBin(AGENTS_BIN, ["--json", "who", "src/app.js"], "", env);
    expect(whoRes.code).toBe(0);
    expect(JSON.parse(whoRes.stdout).conflict).toBe(false);

    const claimRes = await runBin(
      AGENTS_BIN,
      ["--json", "claim", "src/app.js", "--intent", "edit app", "--session", "s-1"],
      "",
      env
    );
    expect(claimRes.code).toBe(0);
    expect(JSON.parse(claimRes.stdout).ok).toBe(true);

    const releaseRes = await runBin(
      AGENTS_BIN,
      ["--json", "release", "src/app.js", "--session", "s-1"],
      "",
      env
    );
    expect(releaseRes.code).toBe(0);
    expect(JSON.parse(releaseRes.stdout).ok).toBe(true);

    const openRes = await runBin(
      AGENTS_BIN,
      ["--json", "room", "open", "--topic", "sync", "--session", "s-1"],
      "",
      env
    );
    expect(openRes.code).toBe(0);
    expect(JSON.parse(openRes.stdout).room.id).toBe("room-1");

    const postRes = await runBin(
      AGENTS_BIN,
      ["--json", "room", "post", "room-1", "hello room", "--session", "s-1"],
      "",
      env
    );
    expect(postRes.code).toBe(0);
    expect(JSON.parse(postRes.stdout).message.body).toBe("hello room");

    const readRes = await runBin(
      AGENTS_BIN,
      ["--json", "room", "read", "room-1", "--session", "s-1"],
      "",
      env
    );
    expect(readRes.code).toBe(0);
    expect(JSON.parse(readRes.stdout).messages).toHaveLength(1);

    const actions = server.requests.slice(1).map((r) => r.body.action);
    expect(actions).toEqual([
      "conflict.check",
      "claim.add",
      "claim.release",
      "room.create",
      "room.post",
      "room.read",
    ]);
  });

  it("9router-agent-mcp reuses HTTP keep-alive TCP connection across multiple requests", async () => {
    server = await startMockServer((req, res, body) => {
      if (req.method === "GET" && req.url.startsWith("/api/native-agents")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ agents: [] }));
        return;
      }
      if (req.method === "POST" && body?.action === "room.post") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(400);
      res.end();
    });

    const msgs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "board_status", arguments: {} },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "room_post",
          arguments: { roomId: "r1", sessionId: "s1", body: "m1" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "room_post",
          arguments: { roomId: "r1", sessionId: "s1", body: "m2" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "board_status", arguments: {} },
      },
    ];

    const res = await runBin(
      AGENT_MCP_BIN,
      [],
      `${msgs.map((m) => JSON.stringify(m)).join("\n")}\n`,
      { NINEROUTER_PORT: String(server.port) }
    );
    expect(res.code).toBe(0);
    expect(server.requests).toHaveLength(4);
    expect(server.getSocketCount()).toBe(1);
  });
});
