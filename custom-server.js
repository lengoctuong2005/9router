const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { pathToFileURL } = require("url");

const origCreate = http.createServer.bind(http);

// Per-process secret proving x-9r-real-ip was stamped below rather than sent by the client.
// A bare `next start` / `next dev` never loads this file, so it cannot produce a matching
// header even though the env var is inherited by child processes. Named like x-9r-cli-token
// so the request-detail header sanitizer redacts it too.
const PEER_TOKEN = crypto.randomBytes(24).toString("hex");
process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;

const DATA_PLANE_PREFIXES = ["/v1", "/api/v1", "/api/health", "/api/init"];

function matchesPathPrefix(pathname, prefix) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function shouldProxyToControl(urlPath) {
  const pathname = String(urlPath || "").split("?")[0];
  if (!pathname.startsWith("/")) return false;
  for (const prefix of DATA_PLANE_PREFIXES) {
    if (matchesPathPrefix(pathname, prefix)) return false;
  }
  return true;
}

function timingSafeEqualToken(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string" || !actual || !expected) {
    return false;
  }
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function resolveControlTarget() {
  if (process.env.NINEROUTER_CONTROL_SOCKET) {
    return { socketPath: process.env.NINEROUTER_CONTROL_SOCKET };
  }
  if (process.env.NINEROUTER_CONTROL_URL) {
    const parsed = new URL(process.env.NINEROUTER_CONTROL_URL);
    return { host: parsed.hostname, port: Number(parsed.port) || 80 };
  }
  return null;
}

function proxyRequestToControl(req, res, target) {
  const headers = { ...req.headers };
  delete headers["x-9r-peer-token"];
  if (process.env.NINEROUTER_CONTROL_PROXY_TOKEN) {
    headers["x-9r-control-proxy-token"] = process.env.NINEROUTER_CONTROL_PROXY_TOKEN;
  }
  const proxyReq = http.request(
    {
      ...target,
      method: req.method,
      path: req.url,
      headers,
    },
    (proxyRes) => {
      if (res.headersSent) return;
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    }
  );
  proxyReq.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "control_plane_restarting" }));
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  req.on("aborted", () => proxyReq.destroy());
  res.on("close", () => {
    if (!res.writableEnded) proxyReq.destroy();
  });
  req.pipe(proxyReq);
}

let backgroundRefreshStarted = false;

function startBackgroundTokenRefreshFromCustomServer() {
  if (backgroundRefreshStarted) return;
  backgroundRefreshStarted = true;
  // Prefer source path (repo / standalone that still has src). Fail-open if missing
  // — initializeApp also starts the same scheduler when the Next app boots.
  const modPath = path.join(__dirname, "src", "sse", "services", "backgroundTokenRefresh.js");
  import(pathToFileURL(modPath).href)
    .then((m) => {
      try {
        m.startBackgroundTokenRefresh();
      } catch (e) {
        console.error("[BackgroundTokenRefresh] start failed:", e && e.message ? e.message : e);
      }
      const stop = () => {
        try {
          m.stopBackgroundTokenRefresh();
        } catch {
          /* ignore */
        }
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    })
    .catch((e) => {
      // Expected in published CLI standalone (src/ not on disk). App bootstrap covers it.
      if (process.env.DEBUG_BACKGROUND_TOKEN_REFRESH) {
        console.error("[BackgroundTokenRefresh] import failed:", e && e.message ? e.message : e);
      }
    });
}

// Wrap Next standalone HTTP server: derive client IP from the TCP socket
// (unspoofable) and strip client-supplied forwarding headers so downstream
// rate-limiting keys on the real peer address instead of attacker-controlled XFF.
http.createServer = (...args) => {
  const handler = args.find((a) => typeof a === "function");
  const rest = args.filter((a) => typeof a !== "function");
  if (!handler) return origCreate(...args);
  const wrapped = (req, res) => {
    const socketIp = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "";
    const socketProto = req.socket && req.socket.encrypted ? "https" : "http";
    const isLoopbackProxy = socketIp === "127.0.0.1" || socketIp === "::1" || socketIp === "::ffff:127.0.0.1";
    const incomingControlToken = req.headers["x-9r-control-proxy-token"];
    delete req.headers["x-9r-control-proxy-token"];

    const expectedControlToken = process.env.NINEROUTER_CONTROL_PROXY_TOKEN;
    if (process.env.NINEROUTER_ROLE === "control" && expectedControlToken) {
      const isInternalControlPeer = !socketIp || isLoopbackProxy;
      if (isInternalControlPeer && timingSafeEqualToken(incomingControlToken, expectedControlToken)) {
        delete req.headers["x-forwarded-for"];
        delete req.headers["x-real-ip"];
        if (typeof req.headers["x-9r-real-ip"] !== "string") req.headers["x-9r-real-ip"] = "";
        if (typeof req.headers["x-9r-proto"] !== "string") req.headers["x-9r-proto"] = socketProto;
        req.headers["x-9r-peer-token"] = PEER_TOKEN;
        return handler(req, res);
      }
      const pathname = String(req.url || "").split("?")[0];
      if (!(isLoopbackProxy && (pathname === "/api/health" || pathname === "/api/init"))) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Direct control-plane access forbidden" }));
        return;
      }
    }

    const xff = req.headers["x-forwarded-for"];
    const xRealIp = req.headers["x-real-ip"];
    const rawXfp = req.headers["x-forwarded-proto"];
    const rawXfh = req.headers["x-forwarded-host"];
    const viaProxy = !!(
      xff ||
      xRealIp ||
      req.headers.forwarded ||
      rawXfp ||
      rawXfh ||
      req.headers["cf-connecting-ip"] ||
      req.headers["true-client-ip"] ||
      req.headers.via
    );
    const trustedRealIp = process.env.TRUST_X_REAL_IP === "true" ? xRealIp : "";
    const proxyIp = trustedRealIp || (xff ? String(xff).split(",")[0].trim() : "");
    const ip = isLoopbackProxy && proxyIp ? proxyIp : socketIp;
    delete req.headers["x-9r-real-ip"];
    delete req.headers["x-forwarded-for"];
    delete req.headers["x-real-ip"];
    delete req.headers["x-9r-via-proxy"];
    delete req.headers["x-9r-peer-token"];
    delete req.headers["x-9r-proto"];
    delete req.headers["x-9r-forwarded-host"];
    let proto = socketProto;
    if (isLoopbackProxy) {
      if (rawXfp !== undefined) {
        const firstXfp = String(rawXfp).split(",")[0].trim().toLowerCase();
        const canonicalXfp = firstXfp === "https" ? "https" : "http";
        req.headers["x-forwarded-proto"] = canonicalXfp;
        if (socketProto !== "https") proto = canonicalXfp;
      }
      if (rawXfh !== undefined) {
        const firstXfh = String(rawXfh).split(",")[0].trim();
        if (firstXfh) req.headers["x-9r-forwarded-host"] = firstXfh;
      }
    } else if (process.env.TRUST_PROXY !== "true") {
      delete req.headers["x-forwarded-proto"];
      delete req.headers["x-forwarded-host"];
      delete req.headers["x-forwarded-port"];
    }
    req.headers["x-9r-real-ip"] = ip;
    req.headers["x-9r-peer-token"] = PEER_TOKEN;
    req.headers["x-9r-proto"] = proto;
    if (viaProxy) req.headers["x-9r-via-proxy"] = "1";
    if (process.env.NINEROUTER_ROLE === "data" && shouldProxyToControl(req.url)) {
      const target = resolveControlTarget();
      if (target) {
        return proxyRequestToControl(req, res, target);
      }
    }
    return handler(req, res);
  };
  const server = origCreate(...rest, wrapped);
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.once("listening", () => {
    if (process.env.NINEROUTER_ROLE !== "control") {
      startBackgroundTokenRefreshFromCustomServer();
    }
    const addr = server.address();
    const listenPort = addr && typeof addr === "object" ? addr.port : null;
    if (listenPort) {
      const initTimer = setTimeout(() => {
        const req = http.get({ host: "127.0.0.1", port: listenPort, path: "/api/init", timeout: 5000 }, (res) => {
          res.resume();
        });
        req.on("error", () => {});
      }, 1500);
      if (typeof initTimer.unref === "function") initTimer.unref();
    }
  });
  const origEmit = server.emit;
  // JBR 25 sends h2c upgrades that the HTTP/1.1 server would otherwise close.
  server.emit = function (event, ...eventArgs) {
    const [req, socket, head] = eventArgs;
    if (event !== "upgrade" || String(req.headers.upgrade || "").toLowerCase() !== "h2c") {
      return origEmit.call(this, event, ...eventArgs);
    }

    const contentLength = Number(req.headers["content-length"] || 0);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      socket.destroy();
      return true;
    }
    const chunks = [head];
    let received = head.length;
    const serve = () => {
      // Replay the upgraded request through the existing HTTP/1.1 handler.
      const replay = new http.IncomingMessage(socket);
      Object.assign(replay, { method: req.method, url: req.url, headers: req.headers, complete: true });
      if (received) replay.push(Buffer.concat(chunks, received).subarray(0, contentLength));
      replay.push(null);
      const res = new http.ServerResponse(replay);
      res.shouldKeepAlive = false;
      res.assignSocket(socket);
      res.once("finish", () => socket.end());
      Promise.resolve().then(() => wrapped(replay, res)).catch((error) => {
        console.error("Failed to downgrade h2c request", error);
        socket.destroy();
      });
    };
    if (received >= contentLength) serve();
    else {
      socket.on("data", function readBody(chunk) {
        chunks.push(chunk);
        received += chunk.length;
        if (received < contentLength) return;
        socket.off("data", readBody);
        serve();
      });
      socket.resume();
    }
    delete req.headers.upgrade;
    delete req.headers["http2-settings"];
    req.headers.connection = "close";
    return true;
  };
  return server;
};

module.exports = { shouldProxyToControl };

if (require.main === module) {
  const standalone = path.join(__dirname, "server.js");
  if (fs.existsSync(standalone)) {
    require(standalone);
  } else {
    // Repo checkout has no standalone build next to us. `next start` builds its HTTP
    // server in-process, so the wrapper above still sanitizes every request.
    const nextBin = require.resolve("next/dist/bin/next");
    process.argv = [process.argv[0], nextBin, "start", ...process.argv.slice(2)];
    require(nextBin);
  }
}
