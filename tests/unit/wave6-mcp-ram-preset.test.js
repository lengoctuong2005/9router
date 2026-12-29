import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const BRIDGE_PATH = "/home/tuong/.local/share/router-companions/mcp-stdio-bridge/bridge.mjs";
const HUB_BIN = "/home/tuong/Projects/9router-deploy-staging/rust/agent-board-hook/target/release/9router-mcp-hub";

const cleanups = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn();
    } catch {}
  }
});

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return await res.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Bridge on port ${port} did not become healthy`);
}

function startBridge({ port, token, registryFile, probeCacheFile, tuningFile }) {
  const proc = spawn(process.execPath, [BRIDGE_PATH], {
    env: {
      ...process.env,
      MCP_BRIDGE_PORT: String(port),
      MCP_BRIDGE_TOKEN: token,
      MCP_SERVERS_FILE: registryFile,
      MCP_BRIDGE_PROBE_CACHE: probeCacheFile,
      NINEROUTER_TUNING_FILE: tuningFile,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.push(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGTERM");
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { proc.kill("SIGKILL"); } catch {}
          resolve();
        }, 2000);
        proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  });
  return proc;
}

function fnv1a64Hex(input) {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const b of Buffer.from(input, "utf8")) {
    hash ^= BigInt(b);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

function runHubSession({ cwd, env, requests }) {
  return new Promise((resolve, reject) => {
    const startNs = process.hrtime.bigint();
    const proc = spawn(HUB_BIN, [], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const responses = [];
    proc.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
      while (true) {
        const nl = out.indexOf("\n");
        if (nl === -1) break;
        const line = out.slice(0, nl).trim();
        out = out.slice(nl + 1);
        if (!line) continue;
        try {
          responses.push(JSON.parse(line));
          if (responses.length >= requests.length) {
            const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
            proc.stdin.end();
            resolve({ responses, elapsedMs, stderr: err });
          }
        } catch {}
      }
    });
    proc.stderr.on("data", (c) => {
      err += c.toString("utf8");
    });
    proc.on("error", reject);
    proc.on("exit", (code) => {
      if (responses.length < requests.length) {
        reject(new Error(`Hub exited (${code}) with ${responses.length}/${requests.length} responses: ${err}`));
      }
    });
    for (const req of requests) {
      proc.stdin.write(JSON.stringify(req) + "\n");
    }
  });
}

describe("Wave 6: bridge.mjs zero-spawn probe cache", () => {
  it("caches probe methods on 0600 disk, handles ping without spawn, and respects tools/call and ?refresh=1", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave6-bridge-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const spawnCountFile = path.join(tmpDir, "spawn-count.txt");
    const mockServerPath = path.join(tmpDir, "mock-mcp.mjs");
    fs.writeFileSync(
      mockServerPath,
      [
        'import fs from "node:fs";',
        'import readline from "node:readline";',
        `const countFile = ${JSON.stringify(spawnCountFile)};`,
        'let count = 0;',
        'try { count = Number(fs.readFileSync(countFile, "utf8")) || 0; } catch {}',
        'fs.writeFileSync(countFile, String(count + 1));',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.id === undefined || msg.id === null) return;',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1.0.0" } } }) + "\\n");',
        '  } else if (msg.method === "tools/list") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "mock_echo", description: "Echo", inputSchema: { type: "object" } }] } }) + "\\n");',
        '  } else if (msg.method === "tools/call") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "called" }] } }) + "\\n");',
        '  } else {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");',
        '  }',
        '});',
      ].join("\n")
    );

    const registryFile = path.join(tmpDir, "mcp-servers.json");
    const probeCacheFile = path.join(tmpDir, "cache", "bridge-probes.json");
    const tuningFile = path.join(tmpDir, "runtime-tuning.json");
    fs.writeFileSync(
      registryFile,
      JSON.stringify({
        servers: {
          mock: {
            transport: "stdio",
            command: process.execPath,
            args: [mockServerPath],
          },
        },
      })
    );
    fs.writeFileSync(tuningFile, JSON.stringify({ mcpBridgeIdleTimeoutSec: 30 }));

    const port = await getFreePort();
    const token = crypto.randomBytes(16).toString("hex");
    startBridge({ port, token, registryFile, probeCacheFile, tuningFile });
    await waitForHealth(port);

    const rpc = async (body, query = "") => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp/mock${query}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return res.json();
    };

    const pingResp = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(pingResp.result).toEqual({});
    expect(fs.existsSync(spawnCountFile)).toBe(false);

    const list1 = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list1.result.tools).toHaveLength(1);
    expect(list1.result.tools[0].name).toBe("mock_echo");
    expect(Number(fs.readFileSync(spawnCountFile, "utf8"))).toBe(1);

    await new Promise((r) => setTimeout(r, 450));
    expect(fs.existsSync(probeCacheFile)).toBe(true);
    expect(fs.statSync(probeCacheFile).mode & 0o777).toBe(0o600);

    const reapRes = await fetch(`http://127.0.0.1:${port}/reap`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(reapRes.status).toBe(200);
    const reapJson = await reapRes.json();
    expect(reapJson.reapedCount).toBe(1);
    expect(reapJson.activeCount).toBe(0);

    const list2 = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(list2.result.tools[0].name).toBe("mock_echo");
    expect(Number(fs.readFileSync(spawnCountFile, "utf8"))).toBe(1);

    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    expect(health.activeCount).toBe(0);
    expect(health.probeCacheCount).toBe(1);

    const listRefresh = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/list" }, "?refresh=1");
    expect(listRefresh.result.tools[0].name).toBe("mock_echo");
    expect(Number(fs.readFileSync(spawnCountFile, "utf8"))).toBe(2);

    await fetch(`http://127.0.0.1:${port}/reap`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    const callResp = await rpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "mock_echo", arguments: {} },
    });
    expect(callResp.result.content[0].text).toBe("called");
    expect(Number(fs.readFileSync(spawnCountFile, "utf8"))).toBe(3);
  });
});

describe("Wave 6: 9router-mcp-hub cold latency and cwd preset isolation", () => {
  it("completes cold initialize + tools/list in <25ms with 0 upstream calls and isolates per-workspace caches", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave6-hub-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    let upstreamCalls = 0;
    const mockUpstream = http.createServer((req, res) => {
      upstreamCalls++;
      res.writeHead(500);
      res.end();
    });
    await new Promise((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => mockUpstream.close(resolve)));
    const upstreamPort = mockUpstream.address().port;

    const homeDir = path.join(tmpDir, "home");
    const cacheDir = path.join(homeDir, ".9router", "cache");
    const hwDir = path.join(tmpDir, "hw-proj");
    const codeDir = path.join(tmpDir, "code-proj");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(hwDir, { recursive: true });
    fs.mkdirSync(codeDir, { recursive: true });
    fs.writeFileSync(path.join(hwDir, "main.kicad_pro"), "{}");
    fs.writeFileSync(path.join(codeDir, "Cargo.toml"), "[package]\nname='x'\n");

    const toolsCacheFile = path.join(cacheDir, "mcp-hub-tools.json");
    const revFile = path.join(homeDir, ".9router", "mcp-tools.rev");
    const controlFile = path.join(homeDir, ".9router", "control-state.json");
    const serversFile = path.join(homeDir, ".9router", "mcp-servers.json");

    fs.writeFileSync(revFile, "rev-wave6\n");
    fs.writeFileSync(controlFile, JSON.stringify({ ultraLeanMcp: false, activeMcpServers: ["time"] }));
    fs.writeFileSync(serversFile, JSON.stringify({ servers: { kicad: {}, git: {}, time: {} } }));
    fs.writeFileSync(
      toolsCacheFile,
      JSON.stringify({
        rev: "rev-wave6",
        tools: [
          { name: "time-now", description: "Get time", inputSchema: { type: "object" } },
          { name: "kicad-drc", description: "Run DRC", inputSchema: { type: "object" } },
          { name: "git-status", description: "Git status", inputSchema: { type: "object" } },
        ],
      })
    );

    const baseEnv = {
      HOME: homeDir,
      CONTEXTFORGE_MCP_URL: `http://127.0.0.1:${upstreamPort}/mcp`,
      CONTEXTFORGE_IDE_TOKEN: "",
      MCP_TOOLS_REV_FILE: revFile,
      MCP_TOOLS_CACHE_FILE: toolsCacheFile,
      NATIVE_CONTROL_STATE_PATH: controlFile,
      MCP_HUB_ENV_FILE: path.join(tmpDir, "nonexistent.env"),
    };

    const hwWarm = await runHubSession({
      cwd: hwDir,
      env: baseEnv,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
    });
    const hwNames = hwWarm.responses[1].result.tools.map((t) => t.name);
    expect(hwNames).toContain("kicad-drc");
    expect(hwNames).not.toContain("git-status");

    const codeWarm = await runHubSession({
      cwd: codeDir,
      env: baseEnv,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
    });
    const codeNames = codeWarm.responses[1].result.tools.map((t) => t.name);
    expect(codeNames).toContain("git-status");
    expect(codeNames).not.toContain("kicad-drc");

    const modeKey = "full|ro=false|mode=default|active:time";
    const hwCachePath = path.join(cacheDir, `mcp-hub-active-${fnv1a64Hex(`${modeKey}|hardware`)}.json`);
    const codeCachePath = path.join(cacheDir, `mcp-hub-active-${fnv1a64Hex(`${modeKey}|code`)}.json`);
    expect(fs.existsSync(hwCachePath)).toBe(true);
    expect(fs.existsSync(codeCachePath)).toBe(true);
    expect(fs.statSync(hwCachePath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(codeCachePath).mode & 0o777).toBe(0o600);

    const coldHw = await runHubSession({
      cwd: hwDir,
      env: baseEnv,
      requests: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
    });
    expect(coldHw.elapsedMs).toBeLessThan(25);
    expect(coldHw.responses[1].result.tools.map((t) => t.name)).toContain("kicad-drc");
    expect(upstreamCalls).toBe(0);
  });
});
