import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getDataDir } from "../dataDir.js";

const MAX_IPC_FRAME_BYTES = 1048576;

export function resolveIpcAddress(role, { dataDir } = {}) {
  if (!role || typeof role !== "string" || !/^[a-z0-9_-]+$/i.test(role)) {
    const err = new Error("Invalid IPC role");
    err.code = "INVALID_ROLE";
    throw err;
  }
  const baseDir = dataDir || process.env.DATA_DIR || getDataDir();
  if (process.platform === "win32") {
    const hash = crypto.createHash("sha1").update(baseDir).digest("hex").slice(0, 10);
    return `\\\\.\\pipe\\9router-${hash}-${role}`;
  }
  return path.join(baseDir, "run", `${role}.sock`);
}

function canConnect(address, timeoutMs = 250) {
  return new Promise((resolve) => {
    const sock = net.createConnection(address);
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

export async function createIpcServer(role, handlers = {}, opts = {}) {
  const address = opts.address || resolveIpcAddress(role, opts);

  if (process.platform !== "win32") {
    const runDir = path.dirname(address);
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(runDir, 0o700);
    } catch {}
    if (fs.existsSync(address)) {
      const alive = await canConnect(address);
      if (alive) {
        const err = new Error(`IPC address already in use: ${address}`);
        err.code = "EADDRINUSE";
        throw err;
      }
      try {
        fs.unlinkSync(address);
      } catch {}
    }
  }

  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > MAX_IPC_FRAME_BYTES || Buffer.byteLength(buffer, "utf8") > MAX_IPC_FRAME_BYTES) {
        buffer = "";
        if (!socket.destroyed) {
          socket.write(`${JSON.stringify({ id: null, error: { code: "IPC_FRAME_TOO_LARGE", message: "IPC frame exceeds 1MB limit" } })}\n`);
          socket.destroy();
        }
        return;
      }
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          socket.write(`${JSON.stringify({ id: null, error: { code: "PARSE_ERROR", message: "Invalid JSON" } })}\n`);
          continue;
        }
        const { id = null, method, params } = msg || {};
        const fn = typeof method === "string" ? handlers[method] : null;
        if (typeof fn !== "function") {
          socket.write(`${JSON.stringify({ id, error: { code: "METHOD_NOT_FOUND", message: `Unknown method: ${method}` } })}\n`);
          continue;
        }
        Promise.resolve()
          .then(() => fn(params || {}))
          .then((result) => {
            if (!socket.destroyed) {
              socket.write(`${JSON.stringify({ id, result: result ?? null })}\n`);
            }
          })
          .catch((err) => {
            if (!socket.destroyed) {
              socket.write(`${JSON.stringify({
                id,
                error: {
                  code: err?.code || "INTERNAL_ERROR",
                  message: err?.message || String(err),
                },
              })}\n`);
            }
          });
      }
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once("error", onError);
    server.listen(address, () => {
      server.off("error", onError);
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(address, 0o600);
        } catch {}
      }
      resolve();
    });
  });

  return {
    address,
    server,
    close() {
      return new Promise((resolve) => {
        server.close(() => {
          if (process.platform !== "win32") {
            try {
              if (fs.existsSync(address)) fs.unlinkSync(address);
            } catch {}
          }
          resolve();
        });
      });
    },
  };
}

export function callIpc(role, method, params = {}, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 5000;
  const address = opts.address || resolveIpcAddress(role, opts);
  const id = crypto.randomUUID();

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(address);
    let buffer = "";
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };

    const succeed = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.end();
      resolve(val);
    };

    const timer = setTimeout(() => {
      const err = new Error(`IPC call timed out (${method} on ${role})`);
      err.code = "IPC_TIMEOUT";
      fail(err);
    }, timeoutMs);

    socket.once("error", (err) => {
      const wrapped = new Error(err?.message || `IPC connection failed (${role})`);
      wrapped.code = err?.code || "IPC_UNAVAILABLE";
      fail(wrapped);
    });

    socket.once("close", () => {
      if (!settled) {
        const err = new Error(`IPC connection closed before response (${method} on ${role})`);
        err.code = "IPC_CLOSED";
        fail(err);
      }
    });

    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > MAX_IPC_FRAME_BYTES || Buffer.byteLength(buffer, "utf8") > MAX_IPC_FRAME_BYTES) {
        buffer = "";
        const err = new Error("IPC frame exceeds 1MB limit");
        err.code = "IPC_FRAME_TOO_LARGE";
        fail(err);
        return;
      }
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.id !== id) continue;
        if (msg.error) {
          const err = new Error(msg.error.message || "IPC remote error");
          err.code = msg.error.code || "IPC_ERROR";
          fail(err);
          return;
        }
        succeed(msg.result);
        return;
      }
    });
  });
}

export async function probeIpc(role, opts = {}) {
  try {
    await callIpc(role, "ping", {}, { ...opts, timeoutMs: opts.timeoutMs ?? 500 });
    return true;
  } catch (err) {
    return err?.code === "METHOD_NOT_FOUND";
  }
}
