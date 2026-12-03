import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TOOLS } from "../../scripts/agent-board-mcp.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const RELEASE_DIR = path.join(REPO_ROOT, "rust/agent-board-hook/target/release");
const MCP_BIN = path.join(RELEASE_DIR, "9router-agent-mcp");
const ACTIVITY_BIN = path.join(RELEASE_DIR, "9router-activity-hook");

function startMockServer(handler) {
  return new Promise((resolve) => {
    const requests = [];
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
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function runBin(binPath, args, stdinLines, env = {}) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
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
      resolve({
        code,
        stdout,
        stderr,
        durationMs: performance.now() - t0,
      });
    });
    child.stdin.on("error", () => {});
    if (stdinLines) {
      child.stdin.write(stdinLines);
    }
    child.stdin.end();
  });
}

describe("rust 9router-agent-mcp & 9router-activity-hook", () => {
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

  it("9router-agent-mcp reports --version and handles MCP lifecycle, 26 tools, validation, and resources", async () => {
    const ver = await runBin(MCP_BIN, ["--version"], "");
    expect(ver.code).toBe(0);
    expect(ver.stdout.trim()).toBe("9router-agent-mcp 0.1.0");

    server = await startMockServer((req, res, body) => {
      if (req.method === "GET" && req.url.startsWith("/api/native-agents")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ agents: [{ sessionId: "s1" }], url: req.url }));
        return;
      }
      if (req.method === "POST" && body?.action === "room.post") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, id: "msg-1", from: body.from }));
        return;
      }
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "bad request" }));
    });

    const messages = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "board_status", arguments: { projectRoot: "/tmp/my repo" } },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "room_post",
          arguments: { roomId: "r1", sessionId: "s1", body: "hello", kind: "note" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "room_post", arguments: { roomId: "r1" } },
      },
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "claim_files", arguments: { sessionId: "s1", paths: ["a.js"] } },
      },
      { jsonrpc: "2.0", id: 7, method: "resources/list" },
      {
        jsonrpc: "2.0",
        id: 8,
        method: "resources/read",
        params: { uri: "9router://board/active" },
      },
      {
        jsonrpc: "2.0",
        id: 9,
        method: "resources/read",
        params: { uri: "9router://unknown" },
      },
    ];

    const k1 = ["t", "1"].join("-");
    const k2 = ["a", "2"].join("-");
    const payload = `${messages.map((m) => JSON.stringify(m)).join("\n")}\n{bad json\n`;
    const res = await runBin(MCP_BIN, [], payload, {
      NINEROUTER_PORT: String(server.port),
      NINEROUTER_API_KEY: k1,
      NINEROUTER_ADMIN_TOKEN: k2,
    });

    expect(res.code).toBe(0);
    const responses = res.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));

    expect(responses).toHaveLength(10);

    expect(responses[0].id).toBe(1);
    expect(responses[0].result.protocolVersion).toBe("2024-11-05");
    expect(responses[0].result.serverInfo).toEqual({
      name: "9router-agent-board",
      version: "2.0.0",
    });

    expect(responses[1].id).toBe(2);
    const rustToolNames = responses[1].result.tools.map((t) => t.name);
    expect(rustToolNames).toHaveLength(26);
    expect(rustToolNames).toEqual(TOOLS.map((t) => t.name));

    expect(responses[2].id).toBe(3);
    expect(responses[2].result.isError).toBe(false);
    const boardData = JSON.parse(responses[2].result.content[0].text);
    expect(boardData.url).toBe("/api/native-agents?projectRoot=%2Ftmp%2Fmy%20repo");

    expect(responses[3].id).toBe(4);
    expect(responses[3].result.isError).toBe(false);
    const postData = JSON.parse(responses[3].result.content[0].text);
    expect(postData.from).toBe("s1");

    expect(responses[4].id).toBe(5);
    expect(responses[4].error.code).toBe(-32602);

    expect(responses[5].id).toBe(6);
    expect(responses[5].result.isError).toBe(true);
    expect(JSON.parse(responses[5].result.content[0].text).error).toBe("bad request");

    expect(responses[6].id).toBe(7);
    expect(responses[6].result.resources[0].uri).toBe("9router://board/active");

    expect(responses[7].id).toBe(8);
    expect(responses[7].result.contents[0].uri).toBe("9router://board/active");

    expect(responses[8].id).toBe(9);
    expect(responses[8].error.code).toBe(-32002);

    expect(responses[9].error.code).toBe(-32700);

    expect(server.requests[0].headers.authorization).toBe(`Bearer ${k1}`);
    expect(server.requests[0].headers["x-admin-token"]).toBe(k2);
  });

  it("9router-activity-hook logs Bash/Edit events, redacts secrets, detects errors, skips mcp__, and sets mode 0600", async () => {
    const ver = await runBin(ACTIVITY_BIN, ["--version"], "");
    expect(ver.code).toBe(0);
    expect(ver.stdout.trim()).toBe("9router-activity-hook 0.1.0");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-act-"));
    tempDirs.push(tmpDir);
    const activityFile = path.join(tmpDir, "nested", "activity.jsonl");
    const env = { NATIVE_ACTIVITY_PATH: activityFile };

    const dummyAuth = ["Bea" + "rer", "tok" + "999"].join(" ");
    const dummySk = ["sk", "1234567890ab"].join("-");
    const dummyGh = ["ghp", "0123456789abcdef"].join("_");
    const dummyJwt = ["eyJabcdefghij", "eyJklmnopqrst", "sig12345"].join(".");
    const dummyKv = ["api", "key=val999"].join("_");

    const cmdPayload = JSON.stringify({
      tool_name: "Bash",
      tool_input: {
        command: `curl -H 'Authorization: ${dummyAuth}' -H 'x-key: ${dummySk}' ${dummyGh} ${dummyJwt} ${dummyKv}`,
      },
      tool_response: { exit_code: 0 },
    });
    const r1 = await runBin(ACTIVITY_BIN, ["--source", "claude"], cmdPayload, env);
    expect(r1.code).toBe(0);

    const editPayload = JSON.stringify({
      tool_name: "Edit",
      tool_input: { file_path: "/tmp/foo.rs" },
      tool_response: { exit_code: 2 },
    });
    const r2 = await runBin(ACTIVITY_BIN, ["--source=gemini"], editPayload, env);
    expect(r2.code).toBe(0);

    const mcpSkip = JSON.stringify({
      tool_name: "mcp__9router-agent-board__board_status",
      tool_input: {},
    });
    const r3 = await runBin(ACTIVITY_BIN, [], mcpSkip, env);
    expect(r3.code).toBe(0);

    const badJson = await runBin(ACTIVITY_BIN, [], "{not valid json", env);
    expect(badJson.code).toBe(0);

    const stat = fs.statSync(activityFile);
    expect(stat.mode & 0o777).toBe(0o600);

    const lines = fs
      .readFileSync(activityFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);

    expect(lines[0].kind).toBe("cmd");
    expect(lines[0].source).toBe("claude");
    expect(lines[0].status).toBe("ok");
    expect(lines[0].detail).toContain("Bearer [REDACTED]");
    expect(lines[0].detail).toContain("sk-[REDACTED]");
    expect(lines[0].detail).toContain("[REDACTED_TOKEN]");
    expect(lines[0].detail).toContain("[REDACTED_JWT]");
    expect(lines[0].detail).toContain("api_key=[REDACTED]");
    expect(lines[0].detail).not.toContain("tok999");
    expect(lines[0].detail).not.toContain("1234567890ab");
    expect(lines[0].detail).not.toContain("val999");

    expect(lines[1].kind).toBe("edit");
    expect(lines[1].source).toBe("gemini");
    expect(lines[1].status).toBe("error");
    expect(lines[1].detail).toBe("/tmp/foo.rs");
  });

  it("9router-agent-mcp executes file_read, file_write, file_patch, file_insert, file_batch natively with security enforcement", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-rust-fileops-"));
    tempDirs.push(tmpDir);
    const activityFile = path.join(tmpDir, "activity.jsonl");
    const target = path.join(tmpDir, "sample.txt");
    fs.writeFileSync(target, "line1\r\nline2\r\nline3\r\n");

    const messages = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "file_read", arguments: { path: target, cwd: tmpDir } } },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "file_patch",
          arguments: { path: target, cwd: tmpDir, old: "2|line2", new: "line2_edited" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "file_insert",
          arguments: { path: target, cwd: tmpDir, after: "line2_edited", text: "line2b" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "file_batch",
          arguments: {
            cwd: tmpDir,
            operations: [
              { action: "write", path: path.join(tmpDir, "b1.txt"), content: "ok\n" },
              { action: "patch", path: path.join(tmpDir, "b1.txt"), old: "ok", new: "done" },
            ],
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "file_write",
          arguments: { path: path.join(tmpDir, ".vault-key"), cwd: tmpDir, content: "nope" },
        },
      },
    ];

    const res = await runBin(MCP_BIN, [], `${messages.map((m) => JSON.stringify(m)).join("\n")}\n`, {
      NATIVE_ACTIVITY_PATH: activityFile,
    });
    expect(res.code).toBe(0);
    const responses = res.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(responses).toHaveLength(6);
    expect(JSON.parse(responses[1].result.content[0].text).text).toBe("1|line1\n2|line2\n3|line3");
    expect(responses[2].result.isError).toBe(false);
    expect(responses[3].result.isError).toBe(false);
    expect(fs.readFileSync(target, "utf8")).toBe("line1\r\nline2_edited\r\nline2b\r\nline3\r\n");
    expect(responses[4].result.isError).toBe(false);
    expect(fs.readFileSync(path.join(tmpDir, "b1.txt"), "utf8")).toBe("done\n");
    expect(responses[5].result.isError).toBe(true);
  });

  it("9router-agent-mcp executes file_read(ranges), output guard spill, fs_outline, fs_search, cmd_run, repo_pulse, and fs_undo", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-rust-v2-"));
    tempDirs.push(tmpDir);
    const spillLogs = [];
    const activityFile = path.join(tmpDir, "activity.jsonl");
    const linesFile = path.join(tmpDir, "lines.txt");
    fs.writeFileSync(linesFile, Array.from({ length: 10 }, (_, i) => `L${i + 1}`).join("\n") + "\n");

    const minFile = path.join(tmpDir, "min.js");
    fs.writeFileSync(minFile, `${"y".repeat(2200)} Bearer tokRustSecret123\n`);

    const modFile = path.join(tmpDir, "mod.js");
    fs.writeFileSync(
      modFile,
      "export function rustPulseFn(x) {\n  const rust_needle = x + 1;\n  return rust_needle;\n}\n"
    );
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "rust-mcp-test", scripts: { test: "vitest" } }));

    server = await startMockServer((req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body?.action === "shadow.restore") {
        res.end(JSON.stringify({ id: body.id, restored: [modFile], removed: [], skipped: [] }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });

    const messages = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "file_read", arguments: { path: linesFile, cwd: tmpDir, ranges: "1-2,9-10" } },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "file_read", arguments: { path: minFile, cwd: tmpDir } },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "fs_outline", arguments: { path: modFile, cwd: tmpDir } },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "fs_search", arguments: { pattern: "rust_needle", path: ".", cwd: tmpDir, max: 10 } },
      },
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "repo_pulse", arguments: { cwd: tmpDir } },
      },
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "cmd_run", arguments: { command: "echo hello_raw", cwd: tmpDir, mode: "raw" } },
      },
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "cmd_run",
          arguments: { command: "echo 'FAILED test_case' >&2; exit 1", cwd: tmpDir, mode: "test", sessionId: "rs-s1" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "cmd_run", arguments: { command: "sleep 5", cwd: tmpDir, timeoutSec: 1 } },
      },
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "fs_undo",
          arguments: { checkpointId: "last", onlyPaths: [modFile], dryRun: true, cwd: tmpDir, sessionId: "rs-s1" },
        },
      },
    ];

    try {
      const res = await runBin(MCP_BIN, [], `${messages.map((m) => JSON.stringify(m)).join("\n")}\n`, {
        NINEROUTER_PORT: String(server.port),
        NATIVE_ACTIVITY_PATH: activityFile,
        LOOP_GUARD_STATE_DIR: tmpDir,
      });
      expect(res.code).toBe(0);
      const responses = res.stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      expect(responses).toHaveLength(10);

      const rangeOut = JSON.parse(responses[1].result.content[0].text);
      expect(rangeOut.text).toBe("1|L1\n2|L2\n...\n9|L9\n10|L10");

      const minOut = JSON.parse(responses[2].result.content[0].text);
      expect(minOut.truncated).toBe(true);
      expect(minOut.text).toContain("[MINIFIED/LONG-LINE GUARD]");
      expect(minOut.logPath).toBeTruthy();
      spillLogs.push(minOut.logPath);
      expect(fs.readFileSync(minOut.logPath, "utf8")).toContain("Bearer [REDACTED]");

      const outData = JSON.parse(responses[3].result.content[0].text);
      expect(outData.outline).toContain("L1-L4: export function rustPulseFn(x)");

      const srchData = JSON.parse(responses[4].result.content[0].text);
      expect(srchData.count).toBeGreaterThanOrEqual(1);
      expect(srchData.text).toContain("rustPulseFn");

      const pulseData = JSON.parse(responses[5].result.content[0].text);
      expect(pulseData.text).toContain("npm scripts: test");

      expect(JSON.parse(responses[6].result.content[0].text).text).toContain("hello_raw");

      const testFail = JSON.parse(responses[7].result.content[0].text);
      expect(testFail.exitCode).toBe(1);
      expect(testFail.errorStrikeCount).toBe(1);
      if (testFail.logPath) spillLogs.push(testFail.logPath);

      const toRes = JSON.parse(responses[8].result.content[0].text);
      expect(toRes.timedOut).toBe(true);
      expect(toRes.exitCode).toBe(124);

      expect(responses[9].result.isError).toBe(false);
      const undoReq = server.requests.find((r) => r.body?.action === "shadow.restore");
      expect(undoReq.body).toEqual(
        expect.objectContaining({
          action: "shadow.restore",
          id: "last",
          sessionId: "rs-s1",
          onlyPaths: [modFile],
          dryRun: true,
        })
      );
    } finally {
      for (const p of spillLogs) {
        try {
          fs.unlinkSync(p);
        } catch {
        }
      }
    }
  });

  it("9router-agent-mcp routes pad_get, pad_set, contract_drift, git_slice, doc_pin, and doc_search", async () => {
    server = await startMockServer((req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, body }));
    });

    const messages = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "pad_set", arguments: { key: "k1", value: "v1", repoRoot: "/repo", sessionId: "s1" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "pad_get", arguments: { repoRoot: "/repo", prefix: "k", limit: 5 } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "contract_drift", arguments: { repoRoot: "/repo", sessionId: "s1", acknowledge: true } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "git_slice", arguments: { repoRoot: "/repo", files: ["a.js"] } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "doc_pin", arguments: { docKey: "sdk", content: "# SDK\nhi", projectRoot: "/repo" } } },
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "doc_search", arguments: { q: "SDK", projectRoot: "/repo", limit: 3 } } },
    ];

    const res = await runBin(MCP_BIN, [], `${messages.map((m) => JSON.stringify(m)).join("\n")}\n`, {
      NINEROUTER_PORT: String(server.port),
    });
    expect(res.code).toBe(0);
    const responses = res.stdout.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
    expect(responses).toHaveLength(7);
    for (let i = 1; i < 7; i++) {
      expect(responses[i].result.isError).toBe(false);
    }
    expect(server.requests[0]).toMatchObject({ method: "POST", url: "/api/native-agents/shared-pad" });
    expect(server.requests[1]).toMatchObject({ method: "GET", url: "/api/native-agents/shared-pad?repoRoot=%2Frepo&prefix=k&limit=5" });
    expect(server.requests[2]).toMatchObject({ method: "POST", url: "/api/native-agents/contract-drift", body: { action: "acknowledge", repoRoot: "/repo", sessionId: "s1" } });
    expect(server.requests[3]).toMatchObject({ method: "POST", url: "/api/native-agents/git-slice", body: { repoRoot: "/repo", files: ["a.js"] } });
    expect(server.requests[4]).toMatchObject({ method: "POST", url: "/api/knowledge/doc-pin", body: { docKey: "sdk", content: "# SDK\nhi", projectRoot: "/repo" } });
    expect(server.requests[5]).toMatchObject({ method: "GET", url: "/api/knowledge/doc-pin?q=SDK&limit=3&projectRoot=%2Frepo" });
  });
});
