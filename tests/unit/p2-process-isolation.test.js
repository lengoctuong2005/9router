import { afterAll, afterEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  callIpc,
  createIpcServer,
  probeIpc,
  resolveIpcAddress,
} from "../../src/lib/ipc/processBus.js";
import {
  callWorkerHost,
  ensureWorkerHost,
  getWorkerSupervisorStatus,
  stopWorkerHost,
} from "../../src/lib/workers/workerHost.js";
import {
  createThreeProcessSupervisor,
  isControlPlanePath,
  proxyToControlPlane,
  resolveTopologyMode,
} from "../../src/lib/ipc/topologySupervisor.js";
import {
  getRemoteBrowserPoolStatus,
  shutdownPool,
} from "../../open-sse/services/browserPool.js";
import { authorizeAdminRequest } from "../../src/lib/auth/nativeAdminGuard.js";
import { getRemoteManagedPid } from "../../src/lib/headroom/process.js";
import { updateSettings } from "../../src/lib/localDb.js";
import mcpBridge from "../../src/lib/mcp/stdioSseBridge.js";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const INITIAL_DATA_DIR = process.env.DATA_DIR;
const tempDirs = [];

function makeTempDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-p2-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env.NINEROUTER_ISOLATE_WORKERS;
  delete process.env.NINEROUTER_REQUIRE_WORKERS;
  delete process.env.NINEROUTER_ROLE;
  delete process.env.NINEROUTER_PUBLIC_PORT;
  delete process.env.NINEROUTER_CONTROL_PROXY_TOKEN;
  if (INITIAL_DATA_DIR === undefined) {
    delete process.env.DATA_DIR;
  } else {
    process.env.DATA_DIR = INITIAL_DATA_DIR;
  }
  await stopWorkerHost().catch(() => {});
});

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("P2-1 processBus IPC", () => {
  it("resolves POSIX UDS and win32 named pipe addresses", () => {
    const dataDir = makeTempDataDir();
    const origPlatform = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "linux" });
      expect(resolveIpcAddress("workers", { dataDir })).toBe(path.join(dataDir, "run", "workers.sock"));

      Object.defineProperty(process, "platform", { value: "win32" });
      const pipeAddr = resolveIpcAddress("workers", { dataDir: "C:\\9router\\data" });
      expect(pipeAddr).toMatch(/^\\\\\.\\pipe\\9router-[a-f0-9]{10}-workers$/);
    } finally {
      Object.defineProperty(process, "platform", { value: origPlatform });
    }
  });

  it("performs UDS roundtrip, enforces permissions, and cleans up stale socket", async () => {
    const dataDir = makeTempDataDir();
    const sockPath = resolveIpcAddress("bus-test", { dataDir });
    fs.mkdirSync(path.dirname(sockPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(sockPath, "stale");

    const srv = await createIpcServer(
      "bus-test",
      {
        ping: () => ({ ok: true }),
        echo: (params) => ({ value: params.msg }),
      },
      { dataDir }
    );

    try {
      expect(srv.address).toBe(sockPath);
      if (process.platform !== "win32") {
        const dirMode = fs.statSync(path.dirname(sockPath)).mode & 0o777;
        const sockMode = fs.statSync(sockPath).mode & 0o777;
        expect(dirMode).toBe(0o700);
        expect(sockMode).toBe(0o600);
      }
      expect(await probeIpc("bus-test", { dataDir })).toBe(true);
      const res = await callIpc("bus-test", "echo", { msg: "hello" }, { dataDir });
      expect(res).toEqual({ value: "hello" });

      await expect(callIpc("bus-test", "missingMethod", {}, { dataDir })).rejects.toMatchObject({
        code: "METHOD_NOT_FOUND",
      });
    } finally {
      await srv.close();
    }

    expect(await probeIpc("bus-test", { dataDir, timeoutMs: 100 })).toBe(false);
    await expect(callIpc("bus-test", "ping", {}, { dataDir, timeoutMs: 200 })).rejects.toMatchObject({
      code: expect.any(String),
    });
  });
});

describe("P2-1 workerHost isolation & crash recovery", () => {
  it("spawns workerHost, serves health/status handlers, and recovers from SIGKILL in < 1s", async () => {
    const dataDir = makeTempDataDir();
    process.env.DATA_DIR = dataDir;

    const started = await ensureWorkerHost({ dataDir });
    expect(started.pid).toBeTypeOf("number");

    const ping1 = await callWorkerHost("ping", {}, { dataDir });
    expect(ping1.ok).toBe(true);
    expect(ping1.pid).toBe(started.pid);

    const health = await callWorkerHost("health", {}, { dataDir });
    expect(health.ok).toBe(true);
    expect(health.browser).toHaveProperty("enabled");
    expect(health.mcp).toHaveProperty("count");
    expect(health.headroom).toHaveProperty("pid");
    expect(health.pxpipe).toHaveProperty("mode");

    const browserStatus = await callWorkerHost("browser.status", {}, { dataDir });
    expect(browserStatus).toHaveProperty("contexts", 0);

    const pxpipeStatus = await callWorkerHost("pxpipe.status", {}, { dataDir });
    expect(pxpipeStatus).toHaveProperty("mode", "library");

    process.kill(ping1.pid, "SIGKILL");
    await new Promise((r) => setTimeout(r, 80));

    const t0 = Date.now();
    const ping2 = await callWorkerHost("ping", {}, { dataDir });
    const recoveryMs = Date.now() - t0;

    expect(ping2.ok).toBe(true);
    expect(ping2.pid).not.toBe(ping1.pid);
    expect(recoveryMs).toBeLessThan(1000);
    expect(getWorkerSupervisorStatus().running).toBe(true);
  });

  it("delegates browser, mcp, and headroom calls when NINEROUTER_ISOLATE_WORKERS=1", async () => {
    const dataDir = makeTempDataDir();
    process.env.DATA_DIR = dataDir;
    await ensureWorkerHost({ dataDir });

    process.env.NINEROUTER_ISOLATE_WORKERS = "1";
    process.env.NINEROUTER_REQUIRE_WORKERS = "1";

    const browser = await getRemoteBrowserPoolStatus();
    expect(browser).toHaveProperty("enabled");

    const mcp = await mcpBridge.getRemoteBridgeStatus();
    expect(mcp).toEqual({ count: 0, bridges: [] });

    const headroomPid = await getRemoteManagedPid();
    expect(headroomPid === null || typeof headroomPid === "number").toBe(true);

    await expect(shutdownPool("test_remote_shutdown")).resolves.toBeNull();
  });
});

describe("P2-1 topologySupervisor & real 9r-data / 9r-control SSE isolation", () => {
  it("classifies topology mode and control-plane paths accurately", () => {
    expect(resolveTopologyMode({})).toBe("monolith");
    expect(resolveTopologyMode({ NINEROUTER_TOPOLOGY: "3proc" })).toBe("3proc");

    expect(isControlPlanePath("/dashboard")).toBe(true);
    expect(isControlPlanePath("/dashboard/settings?tab=1")).toBe(true);
    expect(isControlPlanePath("/api/flight-recorder/logs")).toBe(true);
    expect(isControlPlanePath("/_next/static/chunk.js")).toBe(true);
    expect(isControlPlanePath("/")).toBe(true);
    expect(isControlPlanePath("/login")).toBe(true);
    expect(isControlPlanePath("/api/auth/session")).toBe(true);
    expect(isControlPlanePath("/api/providers/123")).toBe(true);
    expect(isControlPlanePath("/api/keys")).toBe(true);
    expect(isControlPlanePath("/api/usage/history")).toBe(true);
    expect(isControlPlanePath("/api/native-agents")).toBe(true);
    expect(isControlPlanePath("/api/headroom/status")).toBe(true);
    expect(isControlPlanePath("/api/pxpipe/list")).toBe(true);
    expect(isControlPlanePath("/api/shutdown")).toBe(true);

    expect(isControlPlanePath("/v1/chat/completions")).toBe(false);
    expect(isControlPlanePath("/api/v1/models")).toBe(false);
    expect(isControlPlanePath("/api/health")).toBe(false);
    expect(isControlPlanePath("/api/init")).toBe(false);
  });

  it("returns 503 JSON when proxyToControlPlane targets a closed port", async () => {
    const srv = http.createServer((req, res) => {
      proxyToControlPlane(req, res, { host: "127.0.0.1", port: 1 });
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = srv.address().port;
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/dashboard`);
      expect(resp.status).toBe(503);
      expect(await resp.json()).toEqual({ error: "control_plane_restarting" });
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it("keeps /v1/chat/completions SSE stream alive while 9r-control is SIGKILLed and restarted", async () => {
    const dataDir = makeTempDataDir();
    const customServerPath = path.join(REPO_ROOT, "custom-server.js");

    function getFreePort() {
      return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.listen(0, "127.0.0.1", () => {
          const p = s.address().port;
          s.close(() => resolve(p));
        });
        s.on("error", reject);
      });
    }

    const controlPort = await getFreePort();
    const dataPort = await getFreePort();

    const controlScript = `
      const http = require("http");
      require(${JSON.stringify(customServerPath)});
      const server = http.createServer((req, res) => {
        if (req.url === "/api/init") { res.writeHead(200); res.end("ok"); return; }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, pid: process.pid, url: req.url }));
      });
      server.listen(${controlPort}, "127.0.0.1", () => {
        process.stdout.write("CONTROL_READY\\n");
      });
    `;

    const dataScript = `
      const http = require("http");
      require(${JSON.stringify(customServerPath)});
      const server = http.createServer((req, res) => {
        if (req.url === "/api/init") { res.writeHead(200); res.end("ok"); return; }
        if (req.url === "/v1/chat/completions") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.write("data: chunk-1\\n\\n");
          setTimeout(() => {
            res.write("data: chunk-2\\n\\n");
            setTimeout(() => {
              res.write("data: chunk-3\\n\\n");
              res.write("data: [DONE]\\n\\n");
              res.end();
            }, 350);
          }, 350);
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
      server.listen(${dataPort}, "127.0.0.1", () => {
        process.stdout.write("DATA_READY\\n");
      });
    `;

    function spawnProc(script, env, readyMarker) {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", script], {
          env: { ...process.env, ...env, DATA_DIR: dataDir },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`Timeout waiting for ${readyMarker}: ${err}`));
        }, 5000);
        child.stdout.on("data", (d) => {
          out += d.toString("utf8");
          if (out.includes(readyMarker)) {
            clearTimeout(timer);
            resolve(child);
          }
        });
        child.stderr.on("data", (d) => {
          err += d.toString("utf8");
        });
        child.once("exit", (code) => {
          if (!out.includes(readyMarker)) {
            clearTimeout(timer);
            reject(new Error(`Exited early (${code}): ${err}`));
          }
        });
      });
    }

    let controlChild = await spawnProc(controlScript, { NINEROUTER_ROLE: "control" }, "CONTROL_READY");
    const dataChild = await spawnProc(
      dataScript,
      {
        NINEROUTER_ROLE: "data",
        NINEROUTER_CONTROL_URL: `http://127.0.0.1:${controlPort}`,
      },
      "DATA_READY"
    );

    try {
      const dashBefore = await fetch(`http://127.0.0.1:${dataPort}/dashboard`);
      expect(dashBefore.status).toBe(200);
      const beforeJson = await dashBefore.json();
      expect(beforeJson.pid).toBe(controlChild.pid);

      const sseResp = await fetch(`http://127.0.0.1:${dataPort}/v1/chat/completions`);
      expect(sseResp.status).toBe(200);
      const reader = sseResp.body.getReader();
      const decoder = new TextDecoder();

      const firstRead = await reader.read();
      const firstText = decoder.decode(firstRead.value || new Uint8Array());
      expect(firstText).toContain("data: chunk-1");

      controlChild.kill("SIGKILL");
      await new Promise((resolve) => controlChild.once("exit", resolve));

      const dashDown = await fetch(`http://127.0.0.1:${dataPort}/dashboard`);
      expect(dashDown.status).toBe(503);
      expect(await dashDown.json()).toEqual({ error: "control_plane_restarting" });

      controlChild = await spawnProc(controlScript, { NINEROUTER_ROLE: "control" }, "CONTROL_READY");

      const dashAfter = await fetch(`http://127.0.0.1:${dataPort}/dashboard`);
      expect(dashAfter.status).toBe(200);
      const afterJson = await dashAfter.json();
      expect(afterJson.pid).toBe(controlChild.pid);

      let restText = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        restText += decoder.decode(value, { stream: true });
      }
      const fullSse = firstText + restText;
      expect(fullSse).toContain("data: chunk-1");
      expect(fullSse).toContain("data: chunk-2");
      expect(fullSse).toContain("data: chunk-3");
      expect(fullSse).toContain("data: [DONE]");
    } finally {
      try { dataChild.kill("SIGKILL"); } catch {}
      try { controlChild.kill("SIGKILL"); } catch {}
    }
  });

  it("preserves trusted proxy provenance across TCP/UDS and enforces control-plane token + public port", async () => {
    const dataDir = makeTempDataDir();
    process.env.DATA_DIR = dataDir;
    const customServerPath = path.join(REPO_ROOT, "custom-server.js");
    const proxyHeaderVal = crypto.randomBytes(16).toString("hex");
    const unitPeerHeaderVal = crypto.randomBytes(16).toString("hex");
    const controlSock = resolveIpcAddress("control-test", { dataDir });

    function getFreePort() {
      return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.listen(0, "127.0.0.1", () => {
          const p = s.address().port;
          s.close(() => resolve(p));
        });
        s.on("error", reject);
      });
    }

    const dataPort = await getFreePort();
    const controlPort = await getFreePort();

    const controlEchoScript = (listenArgs) => `
      const http = require("http");
      require(${JSON.stringify(customServerPath)});
      const server = http.createServer((req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          realIp: req.headers["x-9r-real-ip"] || null,
          proto: req.headers["x-9r-proto"] || null,
          viaProxy: req.headers["x-9r-via-proxy"] || null,
          host: req.headers.host || null,
          peerMatched: Boolean(process.env.NINEROUTER_PEER_TOKEN) && req.headers["x-9r-peer-token"] === process.env.NINEROUTER_PEER_TOKEN,
          controlHeaderStripped: !req.headers["x-9r-control-proxy-token"],
          socketIp: req.socket?.remoteAddress || "",
        }));
      });
      server.listen(${listenArgs}, () => process.stdout.write("READY\\n"));
    `;

    const dataForwardScript = `
      const http = require("http");
      require(${JSON.stringify(customServerPath)});
      const server = http.createServer((req, res) => {
        res.writeHead(404);
        res.end();
      });
      server.listen(${dataPort}, "127.0.0.1", () => process.stdout.write("READY\\n"));
    `;

    function spawnReady(script, env) {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", script], {
          env: { ...process.env, ...env, DATA_DIR: dataDir },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let err = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`Timeout: ${err}`));
        }, 5000);
        child.stdout.on("data", (d) => {
          if (d.toString("utf8").includes("READY")) {
            clearTimeout(timer);
            resolve(child);
          }
        });
        child.stderr.on("data", (d) => {
          err += d.toString("utf8");
        });
      });
    }

    const controlTcp = await spawnReady(controlEchoScript(`${controlPort}, "127.0.0.1"`), {
      NINEROUTER_ROLE: "control",
      NINEROUTER_CONTROL_PROXY_TOKEN: proxyHeaderVal,
      NINEROUTER_PUBLIC_PORT: String(dataPort),
    });
    const dataTcp = await spawnReady(dataForwardScript, {
      NINEROUTER_ROLE: "data",
      NINEROUTER_CONTROL_URL: `http://127.0.0.1:${controlPort}`,
      NINEROUTER_CONTROL_PROXY_TOKEN: proxyHeaderVal,
    });

    try {
      const directForbidden = await fetch(`http://127.0.0.1:${controlPort}/api/settings`);
      expect(directForbidden.status).toBe(403);

      const viaData = await fetch(`http://127.0.0.1:${dataPort}/api/settings`);
      expect(viaData.status).toBe(200);
      const echo = await viaData.json();
      expect(echo.peerMatched).toBe(true);
      expect(echo.controlHeaderStripped).toBe(true);
      expect(echo.viaProxy).toBeNull();
      expect(["127.0.0.1", "::ffff:127.0.0.1"]).toContain(echo.realIp);

      const spoofed = await fetch(`http://127.0.0.1:${dataPort}/api/settings`, {
        headers: { "x-forwarded-for": "127.0.0.1" },
      });
      const spoofedJson = await spoofed.json();
      expect(spoofedJson.viaProxy).toBe("1");

      await updateSettings({ requireLogin: false });
      process.env.NINEROUTER_ROLE = "control";
      process.env.NINEROUTER_PUBLIC_PORT = String(dataPort);
      process.env.NINEROUTER_PEER_TOKEN = unitPeerHeaderVal;

      const makeReq = (hdrs) => {
        const lower = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v]));
        return { headers: { get: (k) => lower[k.toLowerCase()] ?? null } };
      };

      const cleanReq = makeReq({
        host: `127.0.0.1:${dataPort}`,
        "x-9r-real-ip": echo.realIp,
        "x-9r-proto": echo.proto,
        "x-9r-peer-token": unitPeerHeaderVal,
      });
      const cleanAuth = await authorizeAdminRequest(cleanReq, { requireWriteOrigin: false });
      expect(cleanAuth.ok).toBe(true);

      const proxiedReq = makeReq({
        host: `127.0.0.1:${dataPort}`,
        "x-9r-real-ip": spoofedJson.realIp,
        "x-9r-proto": spoofedJson.proto,
        "x-9r-via-proxy": spoofedJson.viaProxy,
        "x-9r-peer-token": unitPeerHeaderVal,
      });
      const proxiedAuth = await authorizeAdminRequest(proxiedReq, { requireWriteOrigin: false });
      expect(proxiedAuth.ok).toBe(false);
    } finally {
      try { dataTcp.kill("SIGKILL"); } catch {}
      try { controlTcp.kill("SIGKILL"); } catch {}
    }

    if (process.platform !== "win32") {
      fs.mkdirSync(path.dirname(controlSock), { recursive: true, mode: 0o700 });
      const udsPort = await getFreePort();
      const controlUds = await spawnReady(controlEchoScript(JSON.stringify(controlSock)), {
        NINEROUTER_ROLE: "control",
        NINEROUTER_CONTROL_PROXY_TOKEN: proxyHeaderVal,
        NINEROUTER_PUBLIC_PORT: String(udsPort),
      });
      const dataUds = await spawnReady(
        `
          const http = require("http");
          require(${JSON.stringify(customServerPath)});
          const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
          server.listen(${udsPort}, "127.0.0.1", () => process.stdout.write("READY\\n"));
        `,
        {
          NINEROUTER_ROLE: "data",
          NINEROUTER_CONTROL_SOCKET: controlSock,
          NINEROUTER_CONTROL_PROXY_TOKEN: proxyHeaderVal,
        }
      );

      try {
        const udsRes = await fetch(`http://127.0.0.1:${udsPort}/api/settings`);
        expect(udsRes.status).toBe(200);
        const udsJson = await udsRes.json();
        expect(udsJson.socketIp).toBe("");
        expect(udsJson.peerMatched).toBe(true);
        expect(["127.0.0.1", "::ffff:127.0.0.1"]).toContain(udsJson.realIp);
      } finally {
        try { dataUds.kill("SIGKILL"); } catch {}
        try { controlUds.kill("SIGKILL"); } catch {}
      }
    }
  });

  it("restarts crashed 3proc child with bounded backoff and clears stale PID on stopAll", async () => {
    const dataDir = makeTempDataDir();
    process.env.DATA_DIR = dataDir;
    const dummyEntry = path.join(dataDir, "dummy-server.cjs");
    fs.writeFileSync(dummyEntry, "setInterval(() => {}, 10000);\n");

    const sup = await createThreeProcessSupervisor({
      dataDir,
      dataPort: 29998,
      controlPort: 29999,
      controlEntry: dummyEntry,
      dataEntry: dummyEntry,
      stdio: "ignore",
      maxRestarts: 2,
      restartBaseDelayMs: 50,
    });

    try {
      const st1 = sup.getStatus();
      expect(st1.controlPid).toBeTypeOf("number");
      expect(st1.dataPid).toBeTypeOf("number");

      process.kill(st1.controlPid, "SIGKILL");
      await new Promise((r) => setTimeout(r, 250));

      const st2 = sup.getStatus();
      expect(st2.controlPid).toBeTypeOf("number");
      expect(st2.controlPid).not.toBe(st1.controlPid);
      expect(st2.restarts.control).toBe(1);
    } finally {
      await sup.stopAll();
    }

    const stAfter = sup.getStatus();
    expect(stAfter.controlPid).toBeNull();
    expect(stAfter.dataPid).toBeNull();
  });

  it("validates --host against shell injection and supports upgrade --help", async () => {
    const { spawnSync } = await import("node:child_process");
    const cliPath = path.join(REPO_ROOT, "cli", "cli.js");

    const badHost = spawnSync(process.execPath, [cliPath, "--host", '127.0.0.1";id;#'], {
      encoding: "utf8",
    });
    expect(badHost.status).toBe(1);
    expect(badHost.stderr).toContain("Invalid host");

    const upgradeHelp = spawnSync(process.execPath, [cliPath, "upgrade", "--help"], {
      encoding: "utf8",
    });
    expect(upgradeHelp.status).toBe(0);
    expect(upgradeHelp.stdout).toContain("9router upgrade");
  });
});
