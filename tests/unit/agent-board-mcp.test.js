import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RESOURCES,
  TOOLS,
  handleJsonRpcMessage,
  validateToolArgs,
} from "../../scripts/agent-board-mcp.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const MCP_SCRIPT = path.join(REPO_ROOT, "scripts/agent-board-mcp.mjs");

function startStubServer(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c.toString("utf8");
      });
      req.on("end", () => {
        const parsed = body ? JSON.parse(body) : null;
        requests.push({
          method: req.method,
          url: req.url,
          origin: req.headers.origin || "",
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

function runMcpStdio(messages, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [MCP_SCRIPT], {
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
      const lines = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      resolve({ code, responses: lines, stderr });
    });
    for (const msg of messages) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    }
    child.stdin.end();
  });
}

describe("agent-board-mcp.mjs", () => {
  let stub;

  afterEach(async () => {
    if (stub) {
      await stub.close();
      stub = null;
    }
  });

  it("handles initialize, tools/list, resources/list, and unknown methods", async () => {
    const initRes = await handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    expect(initRes.result.protocolVersion).toBe("2024-11-05");
    expect(initRes.result.serverInfo.name).toBe("9router-agent-board");

    const notif = await handleJsonRpcMessage({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notif).toBeNull();

    const toolsRes = await handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    expect(toolsRes.result.tools).toHaveLength(TOOLS.length);
    expect(toolsRes.result.tools).toHaveLength(26);
    expect(toolsRes.result.tools.map((t) => t.name)).toEqual([
      "board_status",
      "claim_files",
      "release_files",
      "check_conflicts",
      "who_edits",
      "room_inbox",
      "room_post",
      "room_vote",
      "handoff_create",
      "handoff_accept",
      "file_read",
      "file_write",
      "file_patch",
      "file_insert",
      "file_batch",
      "fs_outline",
      "fs_search",
      "cmd_run",
      "repo_pulse",
      "fs_undo",
      "pad_get",
      "pad_set",
      "contract_drift",
      "git_slice",
      "doc_pin",
      "doc_search",
    ]);

    const resList = await handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "resources/list",
    });
    expect(resList.result.resources).toEqual(RESOURCES);

    const unknown = await handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "nonexistent/method",
    });
    expect(unknown.error.code).toBe(-32601);
  });

  it("enforces strict tool input schemas", async () => {
    expect(validateToolArgs("claim_files", { sessionId: "s1" })).toContain("required");
    expect(
      validateToolArgs("claim_files", { sessionId: "s1", paths: ["a.js"], extraField: 1 })
    ).toContain("Unknown property");
    expect(
      validateToolArgs("room_vote", {
        roomId: "r1",
        sessionId: "s1",
        vote: "maybe",
        rationale: "because",
      })
    ).toContain("must be one of");

    const badCall = await handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "claim_files", arguments: { sessionId: "s1", paths: [], bad: true } },
    });
    expect(badCall.error.code).toBe(-32602);

    const tooManyMentions = Array.from({ length: 26 }, (_, i) => `m-${i}`);
    expect(
      validateToolArgs("room_post", {
        roomId: "r1",
        sessionId: "s1",
        body: "hello",
        mentions: tooManyMentions,
      })
    ).toContain("at most 25");
  });

  it("executes stdio JSON-RPC tools/call and resources/read with Origin header", async () => {
    stub = await startStubServer((req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.method === "GET") {
        res.end(JSON.stringify({ agents: [{ session_id: "a1" }], rooms: [] }));
        return;
      }
      res.end(JSON.stringify({ ok: true, echoedAction: body?.action }));
    });

    const { code, responses } = await runMcpStdio(
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "claim_files",
            arguments: {
              sessionId: "mcp-1",
              paths: ["/tmp/a.js"],
              scope: "file",
              mode: "exclusive",
            },
          },
        },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "handoff_create",
            arguments: {
              roomId: "r1",
              sessionId: "mcp-1",
              to: "mcp-2",
              ticket: {
                completed: "step 1",
                remaining: "step 2",
                dead_ends: "none",
                verify_cmd: "npm test",
                next_action: "accept",
              },
            },
          },
        },
        {
          jsonrpc: "2.0",
          id: 4,
          method: "resources/read",
          params: { uri: "9router://board/active" },
        },
      ],
      { NINEROUTER_PORT: String(stub.port) }
    );

    expect(code).toBe(0);
    expect(responses).toHaveLength(4);
    expect(responses[1].result.isError).toBe(false);
    expect(JSON.parse(responses[1].result.content[0].text).echoedAction).toBe("claim.add");
    expect(JSON.parse(responses[2].result.content[0].text).echoedAction).toBe("handoff.create");
    expect(JSON.parse(responses[3].result.contents[0].text).agents).toHaveLength(1);
    for (const r of stub.requests) {
      expect(r.origin).toBe(`http://127.0.0.1:${stub.port}`);
    }
  });

  it("executes file_read, file_write, file_patch, file_insert, file_batch with security and CAS guards", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-mcp-fileops-"));
    try {
      const target = path.join(tmpDir, "demo.js");
      fs.writeFileSync(target, "function hi() {\r\n  return 1;\r\n}\r\n");

      const readRes = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "file_read", arguments: { path: target, cwd: tmpDir } },
        },
        { env: { ...process.env, NATIVE_ACTIVITY_PATH: path.join(tmpDir, "act.jsonl") } }
      );
      expect(readRes.result.isError).toBe(false);
      const readData = JSON.parse(readRes.result.content[0].text);
      expect(readData.text).toBe("1|function hi() {\n2|  return 1;\n3|}");
      const sha1 = readData.sha256;

      const patchRes = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "file_patch",
            arguments: {
              path: target,
              cwd: tmpDir,
              old: "2|    return 1;",
              new: "return 99;",
              expectSha256: sha1,
            },
          },
        },
        { env: { ...process.env, NATIVE_ACTIVITY_PATH: path.join(tmpDir, "act.jsonl") } }
      );
      expect(patchRes.result.isError).toBe(false);
      const patchData = JSON.parse(patchRes.result.content[0].text);
      expect(patchData.strategy).toContain("gutter+");
      expect(fs.readFileSync(target, "utf8")).toBe("function hi() {\r\n  return 99;\r\n}\r\n");

      const staleWrite = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "file_write",
            arguments: { path: target, cwd: tmpDir, content: "x", expectSha256: sha1 },
          },
        },
        { env: { ...process.env, NATIVE_ACTIVITY_PATH: path.join(tmpDir, "act.jsonl") } }
      );
      expect(staleWrite.result.isError).toBe(true);
      expect(JSON.parse(staleWrite.result.content[0].text).error).toContain("Stale write");

      const insRes = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "file_insert",
            arguments: {
              path: target,
              cwd: tmpDir,
              after: "function hi() {",
              text: "  const x = 2;",
              expectSha256: patchData.sha256,
            },
          },
        },
        { env: { ...process.env, NATIVE_ACTIVITY_PATH: path.join(tmpDir, "act.jsonl") } }
      );
      expect(insRes.result.isError).toBe(false);
      expect(fs.readFileSync(target, "utf8")).toBe("function hi() {\r\n  const x = 2;\r\n  return 99;\r\n}\r\n");

      const vaultFile = path.join(tmpDir, ".vault-key");
      fs.writeFileSync(vaultFile, "secret");
      const vaultBlock = await handleJsonRpcMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "file_read", arguments: { path: vaultFile, cwd: tmpDir } },
      });
      expect(vaultBlock.result.isError).toBe(true);

      const pkgBlock = await handleJsonRpcMessage({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "file_write", arguments: { path: path.join(tmpDir, "package.json"), cwd: tmpDir, content: "{}" } },
      });
      expect(pkgBlock.result.isError).toBe(true);

      const fA = path.join(tmpDir, "a.txt");
      const fB = path.join(tmpDir, "b.txt");
      fs.writeFileSync(fA, "origA\n");
      const badBatch = await handleJsonRpcMessage({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "file_batch",
          arguments: {
            cwd: tmpDir,
            operations: [
              { action: "write", path: fA, content: "newA\n" },
              { action: "patch", path: fB, old: "nope", new: "y" },
            ],
          },
        },
      });
      expect(badBatch.result.isError).toBe(true);
      expect(fs.readFileSync(fA, "utf8")).toBe("origA\n");

      const badSurrogate = await handleJsonRpcMessage({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "file_write",
          arguments: { path: path.join(tmpDir, "sur.txt"), cwd: tmpDir, content: String.fromCharCode(0xd800) },
        },
      });
      expect(badSurrogate.result.isError).toBe(true);
      expect(JSON.parse(badSurrogate.result.content[0].text).error).toContain("surrogate");

      const etcEscape = await handleJsonRpcMessage({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "file_read", arguments: { path: "passwd", cwd: "/etc" } },
      });
      expect(etcEscape.result.isError).toBe(true);
      expect(JSON.parse(etcEscape.result.content[0].text).error).toContain("protected system directory");

      const badSandboxFile = path.join(tmpDir, "bad-sandbox.json");
      fs.writeFileSync(badSandboxFile, JSON.stringify({ sandbox: { enabled: 0 } }));
      const badSandboxCall = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "file_read", arguments: { path: target, cwd: tmpDir } },
        },
        { env: { ...process.env, SANDBOX_CONFIG_PATH: badSandboxFile } }
      );
      expect(badSandboxCall.result.isError).toBe(true);
      expect(JSON.parse(badSandboxCall.result.content[0].text).error).toContain("Invalid sandbox");

      const bareJwt = `${"eyJabcdefgh"}.${"eyJklmnopqr"}.${"sig123456"}`;
      const jwtBlock = await handleJsonRpcMessage({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "file_write",
          arguments: { path: path.join(tmpDir, "jwt.txt"), cwd: tmpDir, content: bareJwt },
        },
      });
      expect(jwtBlock.result.isError).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports file_read ranges, output guard spill, fs_outline, fs_search, cmd_run, repo_pulse, fs_undo, and shadow.seal wiring", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-mcp-v2-"));
    const spillLogs = [];
    try {
      const env = {
        ...process.env,
        NATIVE_ACTIVITY_PATH: path.join(tmpDir, "act.jsonl"),
        LOOP_GUARD_STATE_DIR: tmpDir,
      };
      const linesFile = path.join(tmpDir, "lines.txt");
      fs.writeFileSync(linesFile, Array.from({ length: 12 }, (_, i) => `L${i + 1}`).join("\n") + "\n");

      const ranged = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "file_read", arguments: { path: linesFile, cwd: tmpDir, ranges: ["1-2", "10-11"] } },
        },
        { env }
      );
      expect(ranged.result.isError).toBe(false);
      const rangedData = JSON.parse(ranged.result.content[0].text);
      expect(rangedData.rangesCount).toBe(2);
      expect(rangedData.text).toBe("1|L1\n2|L2\n...\n10|L10\n11|L11");

      const minifiedFile = path.join(tmpDir, "bundle.min.js");
      const tok = ["Bearer ", "tok", "Secret123456"].join("");
      fs.writeFileSync(minifiedFile, `${"x".repeat(2200)} ${tok}\n`);
      const minRead = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "file_read", arguments: { path: minifiedFile, cwd: tmpDir } },
        },
        { env }
      );
      expect(minRead.result.isError).toBe(false);
      const minData = JSON.parse(minRead.result.content[0].text);
      expect(minData.truncated).toBe(true);
      expect(minData.truncatedLines).toBe(true);
      expect(minData.text).toContain("[MINIFIED/LONG-LINE GUARD]");
      expect(minData.logPath).toBeTruthy();
      spillLogs.push(minData.logPath);
      expect(fs.statSync(minData.logPath).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(minData.logPath, "utf8")).toContain("Bearer [REDACTED]");

      const jsFile = path.join(tmpDir, "mod.mjs");
      fs.writeFileSync(
        jsFile,
        "export function computeSum(a, b) {\n  const needle_target = a + b;\n  return needle_target;\n}\n"
      );
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "demo", scripts: { test: "vitest run", lint: "eslint ." } }, null, 2)
      );

      const outlineRes = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "fs_outline", arguments: { path: jsFile, cwd: tmpDir } },
        },
        { env }
      );
      expect(outlineRes.result.isError).toBe(false);
      const outlineData = JSON.parse(outlineRes.result.content[0].text);
      expect(outlineData.outline).toContain("L1-L4: export function computeSum(a, b)");

      const searchRes = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "fs_search", arguments: { pattern: "needle_target", path: ".", cwd: tmpDir, max: 10 } },
        },
        { env }
      );
      expect(searchRes.result.isError).toBe(false);
      const searchData = JSON.parse(searchRes.result.content[0].text);
      expect(searchData.count).toBeGreaterThanOrEqual(1);
      expect(searchData.text).toContain("computeSum");

      const pulseRes = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "repo_pulse", arguments: { cwd: tmpDir } },
        },
        { env }
      );
      expect(pulseRes.result.isError).toBe(false);
      const pulseData = JSON.parse(pulseRes.result.content[0].text);
      expect(pulseData.text).toContain("npm scripts: test, lint");
      expect(pulseData.text).toContain("mod.mjs");

      const cmdRaw = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "cmd_run",
            arguments: { command: "printf '%s:%s' \"$CI\" \"$GIT_TERMINAL_PROMPT\"", cwd: tmpDir, mode: "raw" },
          },
        },
        { env }
      );
      expect(cmdRaw.result.isError).toBe(false);
      expect(JSON.parse(cmdRaw.result.content[0].text).text).toBe("true:0");

      const cmdTestFail = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: {
            name: "cmd_run",
            arguments: {
              command: "echo 'ERROR: boom assertion failed' >&2; exit 2",
              cwd: tmpDir,
              mode: "test",
              sessionId: "sess-strike",
            },
          },
        },
        { env }
      );
      const failData = JSON.parse(cmdTestFail.result.content[0].text);
      expect(failData.exitCode).toBe(2);
      expect(failData.errorStrikeCount).toBe(1);
      expect(failData.text).toContain("ERROR: boom assertion failed");
      if (failData.logPath) spillLogs.push(failData.logPath);

      const cmdTimeout = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "cmd_run", arguments: { command: "sleep 5", cwd: tmpDir, timeoutSec: 1 } },
        },
        { env }
      );
      const toData = JSON.parse(cmdTimeout.result.content[0].text);
      expect(toData.timedOut).toBe(true);
      expect(toData.exitCode).toBe(124);

      const badJsPatch = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: {
            name: "file_patch",
            arguments: { path: jsFile, cwd: tmpDir, old: "return needle_target;", new: "return (((" },
          },
        },
        { env }
      );
      expect(badJsPatch.result.isError).toBe(true);
      expect(JSON.parse(badJsPatch.result.content[0].text).error).toContain("JS syntax error");

      stub = await startStubServer((req, res, body) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        if (body?.action === "conflict.check") {
          res.end(JSON.stringify({ conflicts: [], policy: "warn" }));
        } else if (body?.action === "shadow.backup") {
          res.end(JSON.stringify({ id: "cp-101", checkpointId: "cp-101" }));
        } else if (body?.action === "shadow.seal") {
          res.end(JSON.stringify({ id: "cp-101", sealedCount: Object.keys(body.hashes || {}).length }));
        } else if (body?.action === "shadow.restore") {
          res.end(JSON.stringify({ id: "cp-101", restored: [jsFile], removed: [], skipped: [] }));
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
      });

      const serverEnv = { ...env, NINEROUTER_PORT: String(stub.port) };
      const newFile = path.join(tmpDir, "created.js");
      const createRes = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "file_write",
            arguments: { path: newFile, cwd: tmpDir, content: "export const a = 1;\n", sessionId: "s-seal" },
          },
        },
        { env: serverEnv }
      );
      expect(createRes.result.isError).toBe(false);
      const createData = JSON.parse(createRes.result.content[0].text);
      expect(createData.checkpointId).toBe("cp-101");

      const backupReq = stub.requests.find((r) => r.body?.action === "shadow.backup");
      expect(backupReq.body.createdPaths).toEqual([newFile]);
      const sealReq = stub.requests.find((r) => r.body?.action === "shadow.seal");
      expect(sealReq.body.id).toBe("cp-101");
      expect(sealReq.body.hashes[newFile]).toBe(createData.sha256);

      const undoRes = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "fs_undo",
            arguments: { checkpointId: "last", onlyPaths: [jsFile], dryRun: true, cwd: tmpDir, sessionId: "s-seal" },
          },
        },
        { env: serverEnv }
      );
      expect(undoRes.result.isError).toBe(false);
      const undoReq = stub.requests.find((r) => r.body?.action === "shadow.restore");
      expect(undoReq.body).toEqual(
        expect.objectContaining({
          action: "shadow.restore",
          id: "last",
          sessionId: "s-seal",
          onlyPaths: [jsFile],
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
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("routes pad_get, pad_set, contract_drift, git_slice, doc_pin, and doc_search to REST endpoints", async () => {
    const calls = [];
    const restCaller = async (method, url, body) => {
      calls.push({ method, url, body });
      return { ok: true, method, url };
    };

    await handleJsonRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pad_set", arguments: { key: "k1", value: "v1", repoRoot: "/repo", sessionId: "s1" } } },
      { restCaller }
    );
    await handleJsonRpcMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "pad_get", arguments: { repoRoot: "/repo", prefix: "k", limit: 10 } } },
      { restCaller }
    );
    await handleJsonRpcMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "contract_drift", arguments: { repoRoot: "/repo", sessionId: "s1", acknowledge: true } } },
      { restCaller }
    );
    await handleJsonRpcMessage(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "git_slice", arguments: { repoRoot: "/repo", files: ["a.js"] } } },
      { restCaller }
    );
    await handleJsonRpcMessage(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "doc_pin", arguments: { docKey: "sdk", content: "# SDK\nhi", projectRoot: "/repo" } } },
      { restCaller }
    );
    await handleJsonRpcMessage(
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "doc_search", arguments: { q: "SDK", projectRoot: "/repo", limit: 3 } } },
      { restCaller }
    );

    expect(calls[0]).toEqual({ method: "POST", url: "/api/native-agents/shared-pad", body: { key: "k1", value: "v1", repoRoot: "/repo", sessionId: "s1" } });
    expect(calls[1]).toEqual({ method: "GET", url: "/api/native-agents/shared-pad?repoRoot=%2Frepo&prefix=k&limit=10", body: null });
    expect(calls[2]).toEqual({ method: "POST", url: "/api/native-agents/contract-drift", body: { action: "acknowledge", repoRoot: "/repo", sessionId: "s1", limit: undefined } });
    expect(calls[3]).toEqual({ method: "POST", url: "/api/native-agents/git-slice", body: { repoRoot: "/repo", files: ["a.js"] } });
    expect(calls[4]).toEqual({ method: "POST", url: "/api/knowledge/doc-pin", body: { docKey: "sdk", content: "# SDK\nhi", projectRoot: "/repo" } });
    expect(calls[5]).toEqual({ method: "GET", url: "/api/knowledge/doc-pin?q=SDK&limit=3&projectRoot=%2Frepo", body: null });
  });

  it("callRestApi forwards NINEROUTER_DASHBOARD_COOKIE as Cookie header", async () => {
    let seenHeaders = null;
    stub = await startStubServer((req, res) => {
      seenHeaders = req.headers;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const { callRestApi } = await import("../../scripts/agent-board-mcp.mjs");
    const sampleCookieVal = ["auth_token=", "sample", "value123"].join("");
    await callRestApi("GET", "/api/native-agents/shared-pad", null, {
      NINEROUTER_PORT: String(stub.port),
      NINEROUTER_DASHBOARD_COOKIE: sampleCookieVal,
    });
    expect(seenHeaders.cookie).toBe(sampleCookieVal);
  });

  it("handles JSX/top-level-await JS checks, Rust lifetimes, post-function enclosing symbols, and HTTP 500 preflight fail-closed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-mcp-hardening-"));
    const env = { ...process.env, NINEROUTER_DISABLE_BOARD: "1" };
    try {
      const jsxPath = path.join(tmpDir, "Component.js");
      const jsxRes = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "file_write",
            arguments: {
              path: jsxPath,
              cwd: tmpDir,
              content: `"use client";\nexport default function Page() {\n  return (<div>ok</div>);\n}\n`,
            },
          },
        },
        { env }
      );
      expect(jsxRes.result.isError).toBe(false);

      const tlaPath = path.join(tmpDir, "tla.js");
      const tlaRes = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "file_write",
            arguments: {
              path: tlaPath,
              cwd: tmpDir,
              content: `const x = await Promise.resolve(1);\nexport { x };\n`,
            },
          },
        },
        { env }
      );
      expect(tlaRes.result.isError).toBe(false);

      const rsPath = path.join(tmpDir, "sample.rs");
      fs.writeFileSync(
        rsPath,
        `pub fn borrow<'a>(s: &'a str) -> &'a str {\n    s\n}\n\nconst AFTER_TOP: &str = "marker_outside";\n`
      );
      const outRes = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "fs_outline", arguments: { path: rsPath, cwd: tmpDir } },
        },
        { env }
      );
      const outData = JSON.parse(outRes.result.content[0].text);
      expect(outData.outline).toContain("L1-L3: pub fn borrow");

      const srchRes = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "fs_search", arguments: { pattern: "marker_outside", path: ".", cwd: tmpDir } },
        },
        { env }
      );
      const srchData = JSON.parse(srchRes.result.content[0].text);
      expect(srchData.matches[0].enclosing).toBeUndefined();

      stub = await startStubServer((_req, res) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "db down" }));
      });
      const failClosedCmd = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "cmd_run", arguments: { command: "echo ok", cwd: tmpDir, sessionId: "s-500" } },
        },
        { env: { ...process.env, NINEROUTER_PORT: String(stub.port) } }
      );
      expect(failClosedCmd.result.isError).toBe(true);
      expect(JSON.parse(failClosedCmd.result.content[0].text).error).toContain("HTTP 500");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("wires ADR lock preflight, contract-drift POST on mutation, and silent-spin warning on repeated errors", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-mcp-gen5-"));
    try {
      const targetJs = path.join(tmpDir, "service.js");
      const calls = [];
      let adrMode = "locked";
      const restCaller = async (method, url, body) => {
        calls.push({ method, url, body });
        if (url === "/api/native-agents/adr-lock") {
          if (adrMode === "locked") {
            return { locked: true, contextText: "[Locked Decision] Do not rewrite service.js" };
          }
          if (adrMode === "network_error") {
            throw new Error("ECONNREFUSED");
          }
          return { locked: false };
        }
        if (url === "/api/native-agents/silent-spin") {
          return {
            status: "REPEATED_TOOL_FAILURE",
            isRepeatedFailure: true,
            hint: "Stop retrying after 2 consecutive tool failures.",
          };
        }
        return { ok: true, conflicts: [], policy: "warn" };
      };

      const blocked = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "file_write",
            arguments: { path: targetJs, cwd: tmpDir, content: "export const v = 1;\n", sessionId: "s-adr" },
          },
        },
        { restCaller, env: { ...process.env } }
      );
      expect(blocked.result.isError).toBe(true);
      expect(JSON.parse(blocked.result.content[0].text).error).toContain("ADR lock active");

      adrMode = "network_error";
      const strictBlocked = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "file_write",
            arguments: { path: targetJs, cwd: tmpDir, content: "export const v = 1;\n" },
          },
        },
        {
          restCaller,
          env: { ...process.env, NINEROUTER_ADR_LOCK_HOOK: "1", NINEROUTER_ADR_LOCK_STRICT: "1" },
        }
      );
      expect(strictBlocked.result.isError).toBe(true);
      expect(JSON.parse(strictBlocked.result.content[0].text).error).toContain("ADR lock check failed");

      const failOpenWrite = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "file_write",
            arguments: { path: targetJs, cwd: tmpDir, content: "export function svc() { return 1; }\n" },
          },
        },
        {
          restCaller,
          env: { ...process.env, NINEROUTER_ADR_LOCK_HOOK: "1", NINEROUTER_CONTRACT_DRIFT_HOOK: "1" },
        }
      );
      expect(failOpenWrite.result.isError).toBe(false);
      const driftCall = calls.find((c) => c.url === "/api/native-agents/contract-drift");
      expect(driftCall).toBeTruthy();
      expect(driftCall.body.filePath).toBe(targetJs);

      adrMode = "ok";
      const err1 = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "file_patch",
            arguments: {
              path: targetJs,
              cwd: tmpDir,
              old: "DOES_NOT_EXIST_1",
              new: "X",
              sessionId: "s-spin-mcp",
            },
          },
        },
        { restCaller, env: { ...process.env } }
      );
      expect(err1.result.isError).toBe(true);
      expect(JSON.parse(err1.result.content[0].text).spinWarning).toBeUndefined();

      const err2 = await handleJsonRpcMessage(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "file_patch",
            arguments: {
              path: targetJs,
              cwd: tmpDir,
              old: "DOES_NOT_EXIST_2",
              new: "Y",
              sessionId: "s-spin-mcp",
            },
          },
        },
        { restCaller, env: { ...process.env } }
      );
      expect(err2.result.isError).toBe(true);
      expect(JSON.parse(err2.result.content[0].text).spinWarning).toContain("Stop retrying");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
