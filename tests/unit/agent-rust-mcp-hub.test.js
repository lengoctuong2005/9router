import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const HUB_BIN = path.join(REPO_ROOT, "rust/agent-board-hook/target/release/9router-mcp-hub");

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

function runBin(binPath, args, stdinData, env = {}) {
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
    if (stdinData) {
      child.stdin.write(stdinData);
    }
    child.stdin.end();
  });
}

function parseContentLengthFrames(raw) {
  const buf = Buffer.from(raw, "utf8");
  const out = [];
  let offset = 0;
  while (offset < buf.length) {
    const sep = buf.indexOf("\r\n\r\n", offset);
    if (sep === -1) break;
    const header = buf.subarray(offset, sep).toString("ascii");
    const m = header.match(/content-length:\s*(\d+)/i);
    if (!m) break;
    const len = Number(m[1]);
    const bodyStart = sep + 4;
    const body = buf.subarray(bodyStart, bodyStart + len).toString("utf8");
    out.push(JSON.parse(body));
    offset = bodyStart + len;
  }
  return out;
}

describe("rust 9router-mcp-hub", () => {
  let cfServer;
  let guideServer;
  let tempDirs = [];

  afterEach(async () => {
    if (cfServer) {
      await cfServer.close();
      cfServer = null;
    }
    if (guideServer) {
      await guideServer.close();
      guideServer = null;
    }
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  function makeTempHome() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-hub-"));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, ".9router"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".9router", "mcp-servers.json"),
      JSON.stringify({
        servers: {
          github: {},
          memory: {},
          time: {},
          "sequential-thinking": {},
        },
      })
    );
    return dir;
  }

  it("reports --version and rejects https CONTEXTFORGE_MCP_URL", async () => {
    const ver = await runBin(HUB_BIN, ["--version"], "");
    expect(ver.code).toBe(0);
    expect(ver.stdout.trim()).toBe("9router-mcp-hub 0.1.0");

    const httpsRes = await runBin(HUB_BIN, [], "", {
      MCP_HUB_ENV_FILE: "/nonexistent.env",
      CONTEXTFORGE_MCP_URL: "https://127.0.0.1:14444/mcp",
    });
    expect(httpsRes.code).toBe(1);
    expect(httpsRes.stderr).toContain("HTTPS is not supported");
  });

  it("handles initialize, SSE + paginated tools/list, Content-Length framing, filtering, guide actions, and activity logging", async () => {
    const tmpHome = makeTempHome();
    const activityPath = path.join(tmpHome, ".9router", "activity.jsonl");
    const controlStatePath = path.join(tmpHome, ".9router", "control-state.json");
    const revPath = path.join(tmpHome, ".9router", "mcp-tools.rev");
    fs.writeFileSync(revPath, "1");

    cfServer = await startMockServer((req, res, body) => {
      if (body?.method === "initialize") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Mcp-Session-Id": "sess-xyz",
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2024-11-05", capabilities: {} },
          })
        );
        return;
      }
      if (body?.method === "tools/list") {
        if (!body.params?.cursor) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  { name: "time-get-current-time", description: "Get current time" },
                  { name: "github-search-issues", description: "Search GitHub issues" },
                ],
                nextCursor: "page2",
              },
            })}\n\n`
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                { name: "memory-search-nodes", description: "Search memory graph" },
              ],
            },
          })
        );
        return;
      }
      if (body?.method === "tools/call") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: `called:${body.params?.name}` }],
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    guideServer = await startMockServer((req, res, body) => {
      if (req.url === "/api/native-guide") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, echo: body }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const hubTok = ["t", "1"].join("-");
    const env = {
      HOME: tmpHome,
      MCP_HUB_ENV_FILE: "/nonexistent.env",
      CONTEXTFORGE_MCP_URL: `http://127.0.0.1:${cfServer.port}/mcp`,
      CONTEXTFORGE_IDE_TOKEN: hubTok,
      MCP_TOOLS_REV_FILE: revPath,
      NATIVE_CONTROL_STATE_PATH: controlStatePath,
      NATIVE_ACTIVITY_PATH: activityPath,
      NINEROUTER_PORT: String(guideServer.port),
    };

    fs.writeFileSync(controlStatePath, JSON.stringify({ ultraLeanMcp: true }));

    const dummySk = ["sk", "1234567890ab"].join("-");
    const jsonlMessages = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "claude" }, protocolVersion: "2024-11-05" },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "9router_guide",
          arguments: { action: "search_mcp", query: "github issues" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "9router_guide",
          arguments: {
            action: "call_mcp",
            toolName: "github-search-issues",
            arguments: { q: "bug", token: dummySk },
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "9router_guide",
          arguments: { action: "search_knowledge", query: "auth" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "9router_guide",
          arguments: { action: "status" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "memory-search-nodes",
          arguments: { query: `find ${dummySk}` },
        },
      },
    ];

    const afterInitMessages = jsonlMessages.slice(1);
    const outMsgs = await new Promise((resolve, reject) => {
      const child = spawn(HUB_BIN, [], {
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const collected = [];
      let buf = "";
      let sentRest = false;
      const timer = setTimeout(() => reject(new Error("timeout in hub test")), 5000);
      child.stdout.on("data", (d) => {
        buf += d.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const msg = JSON.parse(trimmed);
          collected.push(msg);
          if (msg.id === 1 && !sentRest) {
            sentRest = true;
            child.stdin.write(`${afterInitMessages.map((m) => JSON.stringify(m)).join("\n")}\n`);
            child.stdin.end();
          }
        }
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        expect(code).toBe(0);
        resolve(collected);
      });
      child.stdin.write(`${JSON.stringify(jsonlMessages[0])}\n`);
    });
    const byId = new Map(outMsgs.map((m) => [m.id, m]));

    expect(byId.get(1).result.serverInfo.name).toBe("9router-mcp-hub");
    expect(byId.get(1).result.capabilities.tools.listChanged).toBe(true);

    const leanNames = byId.get(2).result.tools.map((t) => t.name);
    expect(leanNames).toEqual([
      "9router_guide",
      "time-get-current-time",
      "memory-search-nodes",
    ]);

    const searchRes = JSON.parse(byId.get(3).result.content[0].text);
    expect(searchRes.tools[0].name).toBe("github-search-issues");

    expect(byId.get(4).result.content[0].text).toBe("called:github-search-issues");

    const knowRes = JSON.parse(byId.get(5).result.content[0].text);
    expect(knowRes.echo).toEqual({ action: "search", q: "auth" });

    const statusRes = JSON.parse(byId.get(6).result.content[0].text);
    expect(statusRes.echo).toEqual({ action: "status" });

    expect(byId.get(7).result.content[0].text).toBe("called:memory-search-nodes");

    const sessionHeaders = cfServer.requests
      .slice(1)
      .map((r) => r.headers["mcp-session-id"]);
    expect(sessionHeaders.every((h) => h === "sess-xyz")).toBe(true);

    const actStat = fs.statSync(activityPath);
    expect(actStat.mode & 0o777).toBe(0o600);
    const actLines = fs
      .readFileSync(activityPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(actLines).toHaveLength(2);
    const guideAct = actLines.find((a) => a.source === "claude:guide");
    const directAct = actLines.find((a) => a.source === "claude");
    expect(guideAct.detail).toContain("token=[REDACTED]");
    expect(guideAct.detail).not.toContain("1234567890ab");
    expect(directAct.detail).toContain("sk-[REDACTED]");
    expect(directAct.detail).not.toContain("1234567890ab");

    fs.writeFileSync(
      controlStatePath,
      JSON.stringify({ ultraLeanMcp: false, activeMcpServers: ["github"] })
    );
    const clReq1 = JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" });
    const clFrame1 = `Content-Length: ${Buffer.byteLength(clReq1, "utf8")}\r\n\r\n${clReq1}`;
    const clRes = await runBin(HUB_BIN, [], clFrame1, env);
    expect(clRes.code).toBe(0);
    const clFrames = parseContentLengthFrames(clRes.stdout);
    expect(clFrames).toHaveLength(1);
    expect(clFrames[0].id).toBe(10);
    expect(clFrames[0].result.tools.map((t) => t.name)).toEqual([
      "9router_guide",
      "github-search-issues",
    ]);
  });

  it("emits notifications/tools/list_changed when rev file updates", async () => {
    const tmpHome = makeTempHome();
    const revPath = path.join(tmpHome, ".9router", "mcp-tools.rev");
    fs.writeFileSync(revPath, "1");

    cfServer = await startMockServer((req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2024-11-05", capabilities: {} },
        })
      );
    });

    const child = spawn(HUB_BIN, [], {
      env: {
        ...process.env,
        HOME: tmpHome,
        MCP_HUB_ENV_FILE: "/nonexistent.env",
        CONTEXTFORGE_MCP_URL: `http://127.0.0.1:${cfServer.port}/mcp`,
        MCP_TOOLS_REV_FILE: revPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const received = [];
    let buf = "";
    const gotNotif = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for list_changed")), 4000);
      child.stdout.on("data", (d) => {
        buf += d.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const msg = JSON.parse(trimmed);
          received.push(msg);
          if (msg.id === 1) {
            setTimeout(() => {
              fs.writeFileSync(revPath, "2");
            }, 100);
          }
          if (msg.method === "notifications/tools/list_changed") {
            clearTimeout(timer);
            resolve(msg);
          }
        }
      });
    });

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    const notif = await gotNotif;
    expect(notif.method).toBe("notifications/tools/list_changed");

    child.stdin.end();
    await new Promise((r) => child.on("close", r));
  });

  it("strips injected reason in call_mcp only when target tool omits reason in inputSchema", async () => {
    const tmpHome = makeTempHome();
    const controlStatePath = path.join(tmpHome, ".9router", "control-state.json");
    const revPath = path.join(tmpHome, ".9router", "mcp-tools.rev");
    fs.writeFileSync(revPath, "1");
    fs.writeFileSync(controlStatePath, JSON.stringify({ ultraLeanMcp: true }));

    const capturedCalls = [];
    cfServer = await startMockServer((req, res, body) => {
      if (body?.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2024-11-05", capabilities: {} },
          })
        );
        return;
      }
      if (body?.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "chrome-devtools-list-pages",
                  description: "List pages",
                  inputSchema: { type: "object", properties: {}, additionalProperties: false },
                },
                {
                  name: "github-close-issue",
                  description: "Close issue",
                  inputSchema: {
                    type: "object",
                    properties: { reason: { type: "string" } },
                    additionalProperties: false,
                  },
                },
              ],
            },
          })
        );
        return;
      }
      if (body?.method === "tools/call") {
        capturedCalls.push(body.params);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "ok" }] },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const input = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "claude" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "9router_guide",
          arguments: {
            action: "call_mcp",
            toolName: "chrome-devtools-list-pages",
            arguments: { reason: "list open tabs" },
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "9router_guide",
          arguments: {
            action: "call_mcp",
            toolName: "github-close-issue",
            arguments: { reason: "duplicate" },
          },
        },
      },
    ]
      .map((m) => JSON.stringify(m))
      .join("\n") + "\n";

    const res = await runBin(HUB_BIN, [], input, {
      HOME: tmpHome,
      MCP_HUB_ENV_FILE: "/nonexistent.env",
      CONTEXTFORGE_MCP_URL: `http://127.0.0.1:${cfServer.port}/mcp`,
      MCP_TOOLS_REV_FILE: revPath,
      NATIVE_CONTROL_STATE_PATH: controlStatePath,
    });
    expect(res.code).toBe(0);
    const byName = [...capturedCalls].sort((a, b) => a.name.localeCompare(b.name));
    expect(byName).toEqual([
      { name: "chrome-devtools-list-pages", arguments: {} },
      { name: "github-close-issue", arguments: { reason: "duplicate" } },
    ]);
  });
});
