import { spawn } from "node:child_process";
import http from "node:http";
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
});
