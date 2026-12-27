const fs = require("fs");
const path = require("path");
const os = require("os");
const net = require("net");
const http = require("http");
const crypto = require("crypto");
const { pathToFileURL } = require("url");

const SQLITE_MAGIC = "SQLite format 3\0";
const DEFAULT_PORT = 20128;
const SHADOW_WARN_BYTES = 512 * 1024 * 1024;
const BLOAT_WARN_BYTES = 1024 * 1024 * 1024;
const CA_EXPIRY_WARN_DAYS = 14;
const SECRET_FIELDS = new Set([
  "apiKey",
  "accessToken",
  "refreshToken",
  "idToken",
  "password",
  "clientSecret",
  "sessionCookie",
  "cookies",
]);

function getNodeSqlite() {
  try {
    return require("node:sqlite");
  } catch {
    return null;
  }
}

function getDefaultDataDir(homeDir) {
  if (process.env.DATA_DIR) return process.env.DATA_DIR;
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(homeDir, "AppData", "Roaming"), "9router");
  }
  return path.join(homeDir, ".9router");
}

function getDefaultHostsPath() {
  if (process.platform === "win32") {
    return path.join(process.env.SystemRoot || "C:\\Windows", "System32", "drivers", "etc", "hosts");
  }
  return "/etc/hosts";
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function readPidFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8").trim();
    const pid = parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : NaN;
  } catch {
    return null;
  }
}

function dirSizeBytes(dirPath) {
  let total = 0;
  if (!fs.existsSync(dirPath)) return total;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      try {
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile()) {
          total += fs.statSync(full).size;
        }
      } catch {}
    }
  }
  return total;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function checkSqliteFile(filePath, nodeSqlite) {
  const info = { path: filePath, exists: false, ok: true, size: 0, method: "none", error: null };
  if (!fs.existsSync(filePath)) return info;
  info.exists = true;
  try {
    const stat = fs.statSync(filePath);
    info.size = stat.size;
    if (stat.size < 100) {
      info.ok = false;
      info.error = `File too small (${stat.size} bytes)`;
      return info;
    }
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(16);
    try {
      fs.readSync(fd, buf, 0, 16, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (buf.toString("utf8", 0, 16) !== SQLITE_MAGIC) {
      info.ok = false;
      info.error = "Invalid SQLite header";
      return info;
    }
    info.method = "header";
    if (nodeSqlite && nodeSqlite.DatabaseSync) {
      let db = null;
      try {
        db = new nodeSqlite.DatabaseSync(filePath, { readOnly: true });
        const rows = db.prepare("PRAGMA quick_check").all();
        const vals = rows.map((r) => r && (r.quick_check ?? Object.values(r)[0])).filter(Boolean);
        info.method = "quick_check";
        if (!(vals.length === 1 && vals[0] === "ok")) {
          info.ok = false;
          info.error = vals.join("; ") || "quick_check failed";
        }
      } finally {
        try {
          if (db) db.close();
        } catch {}
      }
    }
  } catch (err) {
    info.ok = false;
    info.error = err && err.message ? err.message : String(err);
  }
  return info;
}

function checkJsonlTail(filePath, maxLines = 50) {
  const result = { path: filePath, exists: false, ok: true, checkedLines: 0, error: null };
  if (!fs.existsSync(filePath)) return result;
  result.exists = true;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return result;
    const readSize = Math.min(stat.size, 65536);
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(readSize);
    try {
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
    } finally {
      fs.closeSync(fd);
    }
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const slice = stat.size > readSize && lines.length > 1 ? lines.slice(1) : lines;
    const tail = slice.slice(-maxLines);
    for (let i = 0; i < tail.length; i++) {
      JSON.parse(tail[i]);
      result.checkedLines++;
    }
  } catch (err) {
    result.ok = false;
    result.error = err && err.message ? err.message : String(err);
  }
  return result;
}

function checkSqliteDriver() {
  const nodeMajor = Number(String(process.versions.node || "0").split(".")[0]);
  const nodeSqlite = getNodeSqlite();
  let betterSqlite = false;
  let sqlJs = false;
  try {
    require.resolve("better-sqlite3");
    betterSqlite = true;
  } catch {}
  try {
    require.resolve("sql.js");
    sqlJs = true;
  } catch {}

  const available = {
    nodeSqlite: Boolean(nodeSqlite && nodeSqlite.DatabaseSync),
    betterSqlite,
    sqlJs,
    nodeMajor,
  };

  if (available.nodeSqlite || (available.betterSqlite && nodeMajor < 24)) {
    return {
      id: "sqlite_driver",
      name: "SQLite Driver",
      status: "pass",
      summary: available.nodeSqlite ? "node:sqlite available" : "better-sqlite3 available",
      details: available,
      fixable: false,
    };
  }
  if (available.sqlJs) {
    return {
      id: "sqlite_driver",
      name: "SQLite Driver",
      status: "warn",
      summary: "Falling back to sql.js only (slow on Node >=24)",
      details: available,
      fixable: false,
    };
  }
  return {
    id: "sqlite_driver",
    name: "SQLite Driver",
    status: "fail",
    summary: "No SQLite driver available",
    details: available,
    fixable: false,
  };
}

function checkStoresIntegrity(ctx) {
  const nodeSqlite = getNodeSqlite();
  const dbCandidates = [
    path.join(ctx.dataDir, "db", "data.sqlite"),
    process.env.AGENT_BOARD_DB || path.join(ctx.dataDir, "agent-board.db"),
    process.env.NINEROUTER_PROMPT_DB_PATH || path.join(ctx.dataDir, "prompt-history.sqlite"),
    path.join(ctx.homeDir, ".gemini", "memory", "vault", "antigravity.db"),
  ];
  const uniqueDbs = Array.from(new Set(dbCandidates.map((p) => path.resolve(p))));
  const dbResults = uniqueDbs.map((p) => checkSqliteFile(p, nodeSqlite)).filter((r) => r.exists);

  const jsonlCandidates = [
    path.join(ctx.dataDir, "chronos-events.jsonl"),
    path.join(ctx.dataDir, "events.jsonl"),
  ];
  const jsonlResults = jsonlCandidates.map((p) => checkJsonlTail(p)).filter((r) => r.exists);

  const shadowRoot = process.env.NINEROUTER_SHADOW_ROOT || path.join(ctx.dataDir, "shadow-backup");
  const shadowBytes = fs.existsSync(shadowRoot) ? dirSizeBytes(shadowRoot) : 0;

  const failedDbs = dbResults.filter((r) => !r.ok);
  const failedJsonl = jsonlResults.filter((r) => !r.ok);

  let status = "pass";
  let summary = `${dbResults.length} DB(s) checked, shadow CAS ${formatBytes(shadowBytes)}`;
  if (failedDbs.length > 0 || failedJsonl.length > 0) {
    status = "fail";
    summary = `Corrupt store(s): ${[...failedDbs, ...failedJsonl].map((x) => path.basename(x.path)).join(", ")}`;
  } else if (shadowBytes > SHADOW_WARN_BYTES) {
    status = "warn";
    summary = `Shadow CAS exceeds 512MB (${formatBytes(shadowBytes)})`;
  }

  return {
    id: "stores_integrity",
    name: "Stores Integrity",
    status,
    summary,
    details: { databases: dbResults, jsonl: jsonlResults, shadowCasBytes: shadowBytes },
    fixable: false,
  };
}

function isVaultEnvelope(val) {
  return Boolean(
    val &&
      typeof val === "object" &&
      !Array.isArray(val) &&
      val.v === 1 &&
      typeof val.iv === "string" &&
      typeof val.tag === "string" &&
      typeof val.ct === "string"
  );
}

function inspectSecretsInObj(obj, counts) {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (const item of obj) inspectSecretsInObj(item, counts);
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_FIELDS.has(k)) {
      if (typeof v === "string" && v.length > 0) {
        if (v.startsWith("enc:v1:")) counts.encrypted++;
        else counts.plaintext++;
      } else if (isVaultEnvelope(v)) {
        counts.encrypted++;
      } else if (Array.isArray(v) && v.length > 0) {
        counts.plaintext++;
      } else if (v && typeof v === "object" && Object.keys(v).length > 0) {
        counts.plaintext++;
      }
    } else if (v && typeof v === "object") {
      inspectSecretsInObj(v, counts);
    }
  }
}

function openDoctorSqliteReadOnly(filePath) {
  const nodeSqlite = getNodeSqlite();
  if (nodeSqlite && nodeSqlite.DatabaseSync) {
    return new nodeSqlite.DatabaseSync(filePath, { readOnly: true });
  }
  const nodeMajor = Number(String(process.versions.node || "0").split(".")[0]);
  if (nodeMajor < 24) {
    try {
      const BetterSqlite3 = require("better-sqlite3");
      return new BetterSqlite3(filePath, { readonly: true, fileMustExist: true });
    } catch {}
  }
  return null;
}

function checkVaultEncryption(ctx) {
  const vaultKeyPath = path.join(ctx.dataDir, ".vault-key");
  const hasEnvKey = Boolean(process.env.NINEROUTER_VAULT_KEY);
  const hasKeyFile = fs.existsSync(vaultKeyPath);
  let keyFileMode = null;
  let looseKeyMode = false;

  if (hasKeyFile) {
    try {
      const st = fs.lstatSync(vaultKeyPath);
      if (!st.isSymbolicLink()) {
        keyFileMode = st.mode & 0o777;
        if (process.platform !== "win32" && (keyFileMode & 0o077) !== 0) {
          looseKeyMode = true;
        }
      }
    } catch {}
  }

  const secretCounts = { encrypted: 0, plaintext: 0, rows: 0 };
  const dataDb = path.join(ctx.dataDir, "db", "data.sqlite");
  let sqliteUnavailable = false;
  if (fs.existsSync(dataDb)) {
    let db = null;
    try {
      db = openDoctorSqliteReadOnly(dataDb);
      if (!db) {
        sqliteUnavailable = true;
      } else {
        const table = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='providerConnections'")
          .get();
        if (table) {
          const rows = db.prepare("SELECT data FROM providerConnections").all();
          secretCounts.rows = rows.length;
          for (const row of rows) {
            if (!row || typeof row.data !== "string") continue;
            try {
              inspectSecretsInObj(JSON.parse(row.data), secretCounts);
            } catch {}
          }
        }
      }
    } catch {} finally {
      try {
        if (db) db.close();
      } catch {}
    }
  }

  let status = "pass";
  let summary = `encrypted=${secretCounts.encrypted}, plaintext=${secretCounts.plaintext}`;
  if (secretCounts.encrypted > 0 && !hasKeyFile && !hasEnvKey) {
    status = "fail";
    summary = "Encrypted secrets present but .vault-key missing";
  } else if (sqliteUnavailable) {
    status = "warn";
    summary = "SQLite inspection unavailable for vault check";
  } else if (looseKeyMode) {
    status = "warn";
    summary = `.vault-key permissions too open (${keyFileMode.toString(8)})`;
  } else if (secretCounts.plaintext > 0) {
    status = "warn";
    summary = `${secretCounts.plaintext} plaintext secret(s) in providerConnections`;
  }

  return {
    id: "vault_encryption",
    name: "Vault Encryption",
    status,
    summary,
    details: {
      hasKeyFile,
      hasEnvKey,
      sqliteUnavailable,
      keyFileMode: keyFileMode !== null ? `0${keyFileMode.toString(8)}` : null,
      secretCounts,
    },
    fixable: looseKeyMode,
  };
}

function getSensitiveTargets(ctx) {
  return [
    { path: ctx.dataDir, expectedMode: 0o700, type: "dir" },
    { path: path.join(ctx.dataDir, "db"), expectedMode: 0o700, type: "dir" },
    { path: path.join(ctx.dataDir, "jwt-secret"), expectedMode: 0o600, type: "file" },
    { path: path.join(ctx.dataDir, "machine-id"), expectedMode: 0o600, type: "file" },
    { path: path.join(ctx.dataDir, "db", "data.sqlite"), expectedMode: 0o600, type: "file" },
    { path: path.join(ctx.dataDir, ".vault-key"), expectedMode: 0o600, type: "file" },
    { path: path.join(ctx.homeDir, ".claude", "settings.json"), expectedMode: 0o600, type: "file" },
    { path: path.join(ctx.homeDir, ".gemini", "settings.json"), expectedMode: 0o600, type: "file" },
  ];
}

function checkSensitivePermissions(ctx) {
  const targets = getSensitiveTargets(ctx);
  const audited = [];
  const offending = [];

  for (const t of targets) {
    try {
      const stat = fs.lstatSync(t.path);
      if (stat.isSymbolicLink()) continue;
      const mode = stat.mode & 0o777;
      const loose = process.platform !== "win32" && (mode & 0o077) !== 0;
      const entry = {
        path: t.path,
        type: t.type,
        mode: `0${mode.toString(8)}`,
        expected: `0${t.expectedMode.toString(8)}`,
        ok: !loose,
      };
      audited.push(entry);
      if (loose) offending.push(entry);
    } catch {}
  }

  return {
    id: "sensitive_permissions",
    name: "Sensitive Permissions",
    status: offending.length > 0 ? "warn" : "pass",
    summary:
      offending.length > 0
        ? `${offending.length} path(s) have loose permissions`
        : `${audited.length} existing path(s) properly restricted`,
    details: { audited, offending },
    fixable: offending.length > 0,
  };
}

function findCaCert(mitmDir) {
  if (!fs.existsSync(mitmDir)) return null;
  const preferred = ["rootCA.crt", "ca.crt", "cert.pem", "rootCA.pem"];
  for (const name of preferred) {
    const p = path.join(mitmDir, name);
    if (fs.existsSync(p)) return p;
  }
  try {
    const entries = fs.readdirSync(mitmDir);
    const hit = entries.find((e) => e.endsWith(".crt") || e.endsWith(".pem"));
    return hit ? path.join(mitmDir, hit) : null;
  } catch {
    return null;
  }
}

function checkMitmCaHosts(ctx) {
  const mitmDir = path.join(ctx.dataDir, "mitm");
  const certPath = findCaCert(mitmDir);
  let certInfo = null;
  let certStatus = "none";

  if (certPath) {
    try {
      const pem = fs.readFileSync(certPath, "utf8");
      const x509 = new crypto.X509Certificate(pem);
      const validToMs = Date.parse(x509.validTo);
      const daysRemaining = Math.floor((validToMs - Date.now()) / 86400000);
      certInfo = {
        path: certPath,
        subject: x509.subject,
        validTo: x509.validTo,
        daysRemaining,
      };
      if (Number.isNaN(validToMs) || validToMs <= Date.now()) {
        certStatus = "expired";
      } else if (daysRemaining < CA_EXPIRY_WARN_DAYS) {
        certStatus = "expiring";
      } else {
        certStatus = "valid";
      }
    } catch (err) {
      certStatus = "invalid";
      certInfo = { path: certPath, error: err && err.message ? err.message : String(err) };
    }
  }

  const mitmPid =
    readPidFile(path.join(mitmDir, ".mitm.pid")) ?? readPidFile(path.join(ctx.dataDir, "mitm.pid"));
  const mitmAlive = mitmPid !== null && isPidAlive(mitmPid);

  const staleHostLines = [];
  if (ctx.hostsPath && fs.existsSync(ctx.hostsPath)) {
    try {
      const lines = fs.readFileSync(ctx.hostsPath, "utf8").split(/\r?\n/);
      for (const line of lines) {
        if (/9router/i.test(line) && !mitmAlive) {
          staleHostLines.push(line.trim());
        }
      }
    } catch {}
  }

  let status = "pass";
  let summary = certInfo ? `CA valid (${certInfo.daysRemaining}d remaining)` : "MITM not configured";
  if (certStatus === "expired" || certStatus === "invalid") {
    status = "fail";
    summary = certStatus === "expired" ? "MITM Root CA certificate expired" : "MITM Root CA certificate invalid";
  } else if (certStatus === "expiring") {
    status = "warn";
    summary = `MITM Root CA expires in ${certInfo.daysRemaining} day(s)`;
  } else if (staleHostLines.length > 0) {
    status = "warn";
    summary = `${staleHostLines.length} stale 9Router host entry(s) while MITM inactive`;
  }

  return {
    id: "mitm_ca_hosts",
    name: "MITM CA & Hosts",
    status,
    summary,
    details: { cert: certInfo, mitmAlive, staleHostLines },
    fixable: false,
  };
}

function checkTunnelTailscale(ctx) {
  const pidFiles = [
    path.join(ctx.dataDir, "tunnel.pid"),
    path.join(ctx.dataDir, "tunnel", "tailscale.pid"),
    path.join(ctx.dataDir, "tunnel", "cloudflared.pid"),
  ];
  const sockCandidates = [
    path.join(ctx.dataDir, "tunnel", "tailscaled.sock"),
    "/var/run/tailscale/tailscaled.sock",
  ];
  const stalePids = [];
  const activePids = [];

  for (const pf of pidFiles) {
    const pid = readPidFile(pf);
    if (pid === null) continue;
    if (isPidAlive(pid)) activePids.push({ path: pf, pid });
    else stalePids.push({ path: pf, pid });
  }

  const sockets = sockCandidates.filter((s) => fs.existsSync(s));
  const status = stalePids.length > 0 ? "warn" : "pass";
  const summary =
    stalePids.length > 0
      ? `${stalePids.length} stale tunnel PID file(s)`
      : activePids.length > 0
        ? `${activePids.length} active tunnel process(es)`
        : "No active tunnel configured";

  return {
    id: "tunnel_tailscale",
    name: "Tunnel / Tailscale",
    status,
    summary,
    details: { activePids, stalePids, sockets },
    fixable: stalePids.length > 0,
  };
}

function checkHeadroomPxpipe(ctx) {
  const pidFile = path.join(ctx.dataDir, "headroom", "proxy.pid");
  const pid = readPidFile(pidFile);
  const pxpipeSock = path.join(ctx.dataDir, "headroom", "pxpipe.sock");
  const hasPxpipe = fs.existsSync(pxpipeSock);

  if (pid === null) {
    return {
      id: "headroom_pxpipe",
      name: "Headroom / PXPIPE",
      status: "pass",
      summary: hasPxpipe ? "PXPIPE socket present" : "Headroom not running",
      details: { pidFile, pid: null, alive: false, pxpipeReady: hasPxpipe },
      fixable: false,
    };
  }

  const alive = isPidAlive(pid);
  return {
    id: "headroom_pxpipe",
    name: "Headroom / PXPIPE",
    status: alive ? "pass" : "warn",
    summary: alive ? `Headroom active (PID ${pid})` : `Stale headroom proxy.pid (PID ${pid})`,
    details: { pidFile, pid: Number.isNaN(pid) ? null : pid, alive, pxpipeReady: hasPxpipe },
    fixable: !alive,
  };
}

function probeHttpHealth(url, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve({ url, ok: res.statusCode >= 200 && res.statusCode < 400, statusCode: res.statusCode });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ url, ok: false, error: "timeout" });
    });
    req.on("error", (err) => {
      resolve({ url, ok: false, error: err && err.code ? err.code : err.message });
    });
  });
}

async function checkMcpContextforge(ctx) {
  if (!ctx.probeNetwork) {
    return {
      id: "mcp_contextforge",
      name: "MCP ContextForge",
      status: "pass",
      summary: "Network probe skipped",
      details: { skipped: true },
      fixable: false,
    };
  }
  const endpoints = ["http://127.0.0.1:14445/health", "http://127.0.0.1:14444/health"];
  const probes = await Promise.all(endpoints.map((u) => probeHttpHealth(u, ctx.timeoutMs)));
  const healthy = probes.filter((p) => p.ok);
  return {
    id: "mcp_contextforge",
    name: "MCP ContextForge",
    status: "pass",
    summary:
      healthy.length > 0
        ? `${healthy.length}/${probes.length} endpoint(s) healthy`
        : "Not running / not configured",
    details: { probes },
    fixable: false,
  };
}

function testUnixSocket(sockPath, timeoutMs = 250) {
  return new Promise((resolve) => {
    const client = net.connect(sockPath);
    let settled = false;
    const finish = (alive, errCode) => {
      if (settled) return;
      settled = true;
      try {
        client.destroy();
      } catch {}
      resolve({ path: sockPath, alive, error: errCode || null });
    };
    client.setTimeout(timeoutMs);
    client.on("connect", () => finish(true, null));
    client.on("timeout", () => finish(false, "ETIMEDOUT"));
    client.on("error", (err) => finish(false, err && err.code ? err.code : err.message));
  });
}

async function checkIpcTopology(ctx) {
  const runDir = path.join(ctx.dataDir, "run");
  if (!fs.existsSync(runDir)) {
    return {
      id: "ipc_topology",
      name: "IPC Topology",
      status: "pass",
      summary: "No IPC sockets",
      details: { sockets: [], stale: [] },
      fixable: false,
    };
  }
  let entries = [];
  try {
    entries = fs.readdirSync(runDir).filter((e) => {
      if (!e.endsWith(".sock")) return false;
      try {
        const st = fs.lstatSync(path.join(runDir, e));
        return !st.isSymbolicLink() && st.isSocket();
      } catch {
        return false;
      }
    });
  } catch {}
  const results = await Promise.all(entries.map((e) => testUnixSocket(path.join(runDir, e))));
  const stale = results.filter((r) => !r.alive);
  return {
    id: "ipc_topology",
    name: "IPC Topology",
    status: stale.length > 0 ? "warn" : "pass",
    summary:
      stale.length > 0
        ? `${stale.length} stale IPC socket(s)`
        : `${results.length} active IPC socket(s)`,
    details: { sockets: results, stale: stale.map((s) => s.path) },
    fixable: stale.length > 0,
  };
}

function checkCliConfigDrift(ctx) {
  const candidates = [
    path.join(ctx.homeDir, ".claude", "settings.json"),
    path.join(ctx.homeDir, ".codex", "config.toml"),
    path.join(ctx.homeDir, ".gemini", "settings.json"),
    path.join(ctx.homeDir, ".config", "opencode", "opencode.json"),
    path.join(ctx.homeDir, ".config", "opencode", "config.json"),
    path.join(ctx.homeDir, ".cursor", "settings.json"),
    path.join(ctx.homeDir, ".config", "Cursor", "User", "settings.json"),
    path.join(ctx.homeDir, ".codeium", "windsurf", "mcp_config.json"),
    path.join(ctx.homeDir, ".config", "Windsurf", "User", "settings.json"),
    path.join(ctx.homeDir, ".continue", "config.json"),
    path.join(ctx.homeDir, ".aider.conf.yml"),
    path.join(ctx.homeDir, ".config", "goose", "config.yaml"),
    path.join(ctx.homeDir, ".kiro", "settings", "mcp.json"),
    path.join(ctx.homeDir, ".config", "zed", "settings.json"),
    path.join(ctx.homeDir, ".hermes", "config.yaml"),
  ];

  const drifted = [];
  const inspected = [];
  const urlRe = /https?:\/\/(?:localhost|127\.0\.0\.1):(\d{2,5})([^\s"'`,}]*)/g;
  const strictKeyRe = /\b(ANTHROPIC_BASE_URL|OPENAI_BASE_URL|OPENAI_API_BASE|GEMINI_API_BASE)\b/i;
  const genericBaseKeyRe = /\b(baseUrl|baseURL|endpoint)\b/i;

  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    inspected.push(file);
    try {
      const content = fs.readFileSync(file, "utf8");
      for (const line of content.split(/\r?\n/)) {
        urlRe.lastIndex = 0;
        let match;
        while ((match = urlRe.exec(line)) !== null) {
          const foundPort = Number(match[1]);
          const suffix = match[2] || "";
          const isNineRouterTarget =
            strictKeyRe.test(line) ||
            (genericBaseKeyRe.test(line) && (/\/v1\b/i.test(suffix) || /9router/i.test(line))) ||
            /9router/i.test(suffix) ||
            /9router/i.test(line);
          if (isNineRouterTarget && foundPort !== ctx.port) {
            drifted.push({ file, detectedPort: foundPort, expectedPort: ctx.port });
          }
        }
      }
    } catch {}
  }

  return {
    id: "cli_config_drift",
    name: "CLI Config Drift",
    status: drifted.length > 0 ? "warn" : "pass",
    summary:
      drifted.length > 0
        ? `${drifted.length} config(s) point to non-${ctx.port} port`
        : `${inspected.length} CLI config(s) aligned with port ${ctx.port}`,
    details: { inspected, drifted },
    fixable: false,
  };
}

function sha256FileSync(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function findRepoRootForHooks(ctx) {
  const candidates = [];
  if (ctx?.repoRoot) candidates.push(ctx.repoRoot);
  if (process.env.NINEROUTER_REPO_ROOT) candidates.push(process.env.NINEROUTER_REPO_ROOT);
  let cur = __dirname;
  for (let i = 0; i < 6; i += 1) {
    candidates.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const dir of candidates) {
    if (
      dir &&
      fs.existsSync(path.join(dir, "scripts", "agent-board-hook.py")) &&
      fs.existsSync(path.join(dir, "rust", "agent-board-hook", "Cargo.toml"))
    ) {
      return dir;
    }
  }
  return null;
}

function checkRustHooks(ctx) {
  const hookFiles = [
    path.join(ctx.homeDir, ".claude", "settings.json"),
    path.join(ctx.homeDir, ".gemini", "settings.json"),
  ];
  const referenced = [];
  for (const f of hookFiles) {
    if (!fs.existsSync(f)) continue;
    try {
      const text = fs.readFileSync(f, "utf8");
      const matches = text.match(/[^\s"']*agent-board-hook[^\s"']*/g);
      if (matches) referenced.push(...matches);
    } catch {}
  }

  const missing = [];
  for (const bin of referenced) {
    const resolved = path.isAbsolute(bin) ? bin : path.resolve(ctx.homeDir, bin);
    let ok = false;
    try {
      fs.accessSync(resolved, fs.constants.X_OK);
      ok = true;
    } catch {}
    if (!ok) missing.push(bin);
  }

  const drifted = [];
  const checkedHashes = [];
  const repoRoot = findRepoRootForHooks(ctx);
  if (repoRoot) {
    const releaseDir = path.join(repoRoot, "rust", "agent-board-hook", "target", "release");
    const shareDir = path.join(ctx.homeDir, ".local", "share", "9router", "agent-board");
    const localBinDir = path.join(ctx.homeDir, ".local", "bin");
    const pairs = [
      {
        name: "9router-agent-hook (local bin)",
        installed: path.join(localBinDir, "9router-agent-hook"),
        source: path.join(releaseDir, "9router-agent-hook"),
      },
      {
        name: "9router-agent-hook (agent-board)",
        installed: path.join(shareDir, "9router-agent-hook"),
        source: path.join(releaseDir, "9router-agent-hook"),
      },
      {
        name: "9router-agents-rs (agent-board)",
        installed: path.join(shareDir, "9router-agents-rs"),
        source: path.join(releaseDir, "9router-agents"),
      },
      {
        name: "9router-agents (local bin)",
        installed: path.join(localBinDir, "9router-agents"),
        source: path.join(releaseDir, "9router-agents"),
      },
      ...[
        "9router-agent-mcp",
        "9router-mcp-hub",
        "9router-activity-hook",
        "9router-pretool-guard",
        "9router-post-verifier",
        "9router-guide-hook",
        "9router-auto-mode",
        "9router-cas",
      ].map((binName) => ({
        name: `${binName} (agent-board)`,
        installed: path.join(shareDir, binName),
        source: path.join(releaseDir, binName),
      })),
      {
        name: "agent-board-hook.py",
        installed: path.join(shareDir, "agent-board-hook.py"),
        source: path.join(repoRoot, "scripts", "agent-board-hook.py"),
      },
    ];
    for (const pair of pairs) {
      if (!fs.existsSync(pair.installed) || !fs.existsSync(pair.source)) continue;
      try {
        const installedHash = sha256FileSync(pair.installed);
        const sourceHash = sha256FileSync(pair.source);
        checkedHashes.push({ name: pair.name, installed: pair.installed, match: installedHash === sourceHash });
        if (installedHash !== sourceHash) {
          drifted.push({
            name: pair.name,
            installed: pair.installed,
            source: pair.source,
            installedHash: installedHash.slice(0, 12),
            sourceHash: sourceHash.slice(0, 12),
          });
        }
      } catch {}
    }
  }

  if (referenced.length === 0 && drifted.length === 0) {
    return {
      id: "rust_hooks",
      name: "Rust Hooks",
      status: "pass",
      summary:
        checkedHashes.length > 0
          ? `${checkedHashes.length} installed hook(s) match repo build`
          : "No rust hooks configured",
      details: { referenced: [], checkedHashes, drifted: [] },
      fixable: false,
    };
  }

  const hasIssue = missing.length > 0 || drifted.length > 0;
  const parts = [];
  if (missing.length > 0) parts.push(`${missing.length} rust hook binary(s) missing or not executable`);
  if (drifted.length > 0) parts.push(`${drifted.length} installed hook(s) out of sync with repo build`);

  return {
    id: "rust_hooks",
    name: "Rust Hooks",
    status: hasIssue ? "warn" : "pass",
    summary: hasIssue ? parts.join("; ") : `${referenced.length} rust hook binary(s) ready`,
    details: { referenced, missing, checkedHashes, drifted },
    fixable: false,
  };
}

async function readDeadWeightStages(ctx) {
  const byStage = new Map();
  const cacheRoiCandidates = [
    path.resolve(__dirname, "../../../../open-sse/rtk/cacheRoi.js"),
    path.resolve(__dirname, "../../../app/open-sse/rtk/cacheRoi.js"),
  ];
  for (const candidate of cacheRoiCandidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const mod = await import(pathToFileURL(candidate).href);
      if (typeof mod?.evaluateDeadWeightStages === "function") {
        const evaluated = mod.evaluateDeadWeightStages();
        if (Array.isArray(evaluated)) {
          for (const item of evaluated) {
            if (item && item.stage && item.deadWeight !== false) {
              byStage.set(item.stage, item);
            }
          }
        }
      }
      break;
    } catch {}
  }
  const jsonPath = path.join(ctx.dataDir, "DEAD_WEIGHT.json");
  try {
    const st = fs.lstatSync(jsonPath);
    if (!st.isSymbolicLink() && st.isFile()) {
      const parsed = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
      const rawList = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.deadWeightStages)
          ? parsed.deadWeightStages
          : Array.isArray(parsed?.stages)
            ? parsed.stages
            : [];
      for (const item of rawList) {
        if (typeof item === "string" && item.trim()) {
          byStage.set(item, { stage: item, deadWeight: true });
        } else if (item && typeof item === "object" && item.stage) {
          if (item.deadWeight === false) byStage.delete(item.stage);
          else byStage.set(item.stage, { ...item, deadWeight: true });
        }
      }
    }
  } catch {}
  return Array.from(byStage.values());
}

async function checkRuntimeBloat(ctx) {
  const logsDir = path.join(ctx.dataDir, "logs");
  const runtimeDir = path.join(ctx.dataDir, "runtime");
  const logsBytes = dirSizeBytes(logsDir);
  const runtimeBytes = dirSizeBytes(runtimeDir);
  const totalBytes = logsBytes + runtimeBytes;
  const deadWeightFlag = fs.existsSync(path.join(ctx.dataDir, "DEAD_WEIGHT"));
  const deadWeightStages = await readDeadWeightStages(ctx);

  const status =
    totalBytes > BLOAT_WARN_BYTES || deadWeightFlag || deadWeightStages.length > 0 ? "warn" : "pass";
  const summary =
    deadWeightStages.length > 0
      ? `logs ${formatBytes(logsBytes)}, runtime ${formatBytes(runtimeBytes)}, ${deadWeightStages.length} dead-weight stage(s)`
      : `logs ${formatBytes(logsBytes)}, runtime ${formatBytes(runtimeBytes)}`;

  return {
    id: "runtime_bloat",
    name: "Runtime Bloat",
    status,
    summary,
    details: { logsBytes, runtimeBytes, totalBytes, deadWeightFlag, deadWeightStages },
    fixable: false,
  };
}

function pathExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    return Boolean(err && err.code !== "ENOENT");
  }
}

function resolveBackupDest(src, backupDir, rootRef) {
  const resolvedSrc = path.resolve(src);
  const resolvedRoot = path.resolve(rootRef);
  const rawRel = path.relative(resolvedRoot, resolvedSrc);
  let safeRel;
  if (path.isAbsolute(rawRel) || rawRel.startsWith("..")) {
    const parsed = path.parse(resolvedSrc);
    const withoutRoot = resolvedSrc.slice(parsed.root.length);
    const driveTag = parsed.root.replace(/[^a-zA-Z0-9_-]/g, "");
    safeRel = path.join("__external__", driveTag || "root", withoutRoot);
  } else {
    safeRel = rawRel.replace(/\.\./g, "__");
  }
  const resolvedBackupDir = path.resolve(backupDir);
  const resolvedDest = path.resolve(resolvedBackupDir, safeRel);
  if (!resolvedDest.startsWith(resolvedBackupDir + path.sep)) return null;
  return resolvedDest;
}

function safeCopyBackup(src, backupDir, rootRef) {
  try {
    const stat = fs.lstatSync(src);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const resolvedDest = resolveBackupDest(src, backupDir, rootRef);
    if (!resolvedDest || pathExists(resolvedDest)) return false;
    fs.mkdirSync(path.dirname(resolvedDest), { recursive: true, mode: 0o700 });
    fs.copyFileSync(src, resolvedDest, fs.constants.COPYFILE_EXCL);
    if (process.platform !== "win32") fs.chmodSync(resolvedDest, 0o600);
    return true;
  } catch {
    return false;
  }
}

async function backupSqliteFile(src, backupDir, rootRef, nodeSqlite) {
  if (!nodeSqlite || !nodeSqlite.DatabaseSync || typeof nodeSqlite.backup !== "function") {
    return false;
  }
  let db = null;
  let tmpDest = null;
  try {
    const stat = fs.lstatSync(src);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const resolvedDest = resolveBackupDest(src, backupDir, rootRef);
    if (!resolvedDest || pathExists(resolvedDest)) return false;
    fs.mkdirSync(path.dirname(resolvedDest), { recursive: true, mode: 0o700 });
    tmpDest = `${resolvedDest}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
    db = new nodeSqlite.DatabaseSync(src, { readOnly: true });
    await nodeSqlite.backup(db, tmpDest);
    if (process.platform !== "win32") fs.chmodSync(tmpDest, 0o600);
    fs.linkSync(tmpDest, resolvedDest);
    fs.unlinkSync(tmpDest);
    tmpDest = null;
    return true;
  } catch {
    return false;
  } finally {
    try {
      if (db) db.close();
    } catch {}
    if (tmpDest) {
      try {
        fs.rmSync(tmpDest, { force: true });
      } catch {}
    }
  }
}

async function applySafeFixes(ctx, initialChecks) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupsRoot = path.join(ctx.dataDir, "db", "backups");
  fs.mkdirSync(backupsRoot, { recursive: true, mode: 0o700 });
  const backupDir = path.join(
    backupsRoot,
    `doctor-fix-${stamp}-${crypto.randomBytes(2).toString("hex")}`
  );
  fs.mkdirSync(backupDir, { mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(backupDir, 0o700);
    } catch {}
  }

  const fixesApplied = [];
  const targets = getSensitiveTargets(ctx);
  const pidCandidates = [
    path.join(ctx.dataDir, "headroom", "proxy.pid"),
    path.join(ctx.dataDir, "mitm.pid"),
    path.join(ctx.dataDir, "mitm", ".mitm.pid"),
    path.join(ctx.dataDir, "tunnel.pid"),
    path.join(ctx.dataDir, "tunnel", "tailscale.pid"),
    path.join(ctx.dataDir, "tunnel", "cloudflared.pid"),
  ];

  const nodeSqlite = getNodeSqlite();
  const dataDb = path.resolve(path.join(ctx.dataDir, "db", "data.sqlite"));
  let dataDbBackupReady = false;

  if (process.platform !== "win32") {
    for (const t of targets) {
      try {
        const stat = fs.lstatSync(t.path);
        if (stat.isSymbolicLink()) continue;
        const mode = stat.mode & 0o777;
        if ((mode & 0o077) !== 0) {
          if (stat.isFile()) {
            if (path.resolve(t.path) === dataDb) {
              const pre = checkSqliteFile(dataDb, nodeSqlite);
              if (!pre.ok) continue;
              const backedUp = await backupSqliteFile(dataDb, backupDir, ctx.dataDir, nodeSqlite);
              if (!backedUp) continue;
              dataDbBackupReady = true;
            } else if (!safeCopyBackup(t.path, backupDir, ctx.dataDir)) {
              continue;
            }
          }
          fs.chmodSync(t.path, t.expectedMode);
          fixesApplied.push({ action: "chmod", path: t.path, mode: `0${t.expectedMode.toString(8)}` });
        }
      } catch {}
    }
  }

  for (const pf of pidCandidates) {
    try {
      const stat = fs.lstatSync(pf);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
    } catch {
      continue;
    }
    const pid = readPidFile(pf);
    if (pid === null) continue;
    if (!isPidAlive(pid)) {
      if (!safeCopyBackup(pf, backupDir, ctx.dataDir)) continue;
      try {
        fs.unlinkSync(pf);
        fixesApplied.push({ action: "remove_stale_pid", path: pf });
      } catch {}
    }
  }

  const ipcCheck = initialChecks.find((c) => c.id === "ipc_topology");
  if (ipcCheck && ipcCheck.details && Array.isArray(ipcCheck.details.stale)) {
    for (const sock of ipcCheck.details.stale) {
      try {
        const stat = fs.lstatSync(sock);
        if (stat.isSymbolicLink() || !stat.isSocket()) continue;
        fs.unlinkSync(sock);
        fixesApplied.push({ action: "remove_stale_socket", path: sock });
      } catch {}
    }
  }

  if (nodeSqlite && nodeSqlite.DatabaseSync && fs.existsSync(dataDb)) {
    let isRegularFile = false;
    try {
      const st = fs.lstatSync(dataDb);
      isRegularFile = !st.isSymbolicLink() && st.isFile();
    } catch {}
    if (isRegularFile) {
      const pre = checkSqliteFile(dataDb, nodeSqlite);
      if (
        pre.ok &&
        (dataDbBackupReady || (await backupSqliteFile(dataDb, backupDir, ctx.dataDir, nodeSqlite)))
      ) {
        let db = null;
        try {
          db = new nodeSqlite.DatabaseSync(dataDb);
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          fixesApplied.push({ action: "wal_checkpoint", path: dataDb });
        } catch {} finally {
          try {
            if (db) db.close();
          } catch {}
        }
      }
    }
  }

  return { backupDir, fixesApplied };
}

async function collectChecks(ctx) {
  return [
    checkSqliteDriver(),
    checkStoresIntegrity(ctx),
    checkVaultEncryption(ctx),
    checkSensitivePermissions(ctx),
    checkMitmCaHosts(ctx),
    checkTunnelTailscale(ctx),
    checkHeadroomPxpipe(ctx),
    await checkMcpContextforge(ctx),
    await checkIpcTopology(ctx),
    checkCliConfigDrift(ctx),
    checkRustHooks(ctx),
    await checkRuntimeBloat(ctx),
  ];
}

function summarizeChecks(checks) {
  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const c of checks) {
    if (c.status === "pass") pass++;
    else if (c.status === "warn") warn++;
    else if (c.status === "fail") fail++;
  }
  return { total: checks.length, pass, warn, fail };
}

async function runDoctor(options = {}) {
  const homeDir = path.resolve(options.homeDir || process.env.HOME || os.homedir());
  const dataDir = path.resolve(options.dataDir || getDefaultDataDir(homeDir));
  const ctx = {
    homeDir,
    dataDir,
    port: Number(options.port || process.env.PORT || DEFAULT_PORT),
    fix: Boolean(options.fix),
    json: Boolean(options.json),
    probeNetwork: options.probeNetwork !== false,
    hostsPath: options.hostsPath || getDefaultHostsPath(),
    timeoutMs: Number(options.timeoutMs || 1500),
  };

  let checks = await collectChecks(ctx);
  let backupDir = null;
  let fixesApplied = [];

  if (ctx.fix) {
    const fixRes = await applySafeFixes(ctx, checks);
    backupDir = fixRes.backupDir;
    fixesApplied = fixRes.fixesApplied;
    checks = await collectChecks(ctx);
  }

  const summary = summarizeChecks(checks);
  return {
    ok: summary.fail === 0,
    timestamp: new Date().toISOString(),
    dataDir: ctx.dataDir,
    port: ctx.port,
    backupDir,
    fixesApplied,
    summary,
    checks,
  };
}

function parseValidPort(raw) {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${raw}`);
  }
  return port;
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--fix") opts.fix = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--no-network") opts.probeNetwork = false;
    else if (a === "--data-dir") {
      if (i + 1 >= argv.length) throw new Error("Option --data-dir requires a value");
      opts.dataDir = argv[++i];
    } else if (a.startsWith("--data-dir=")) {
      const val = a.slice("--data-dir=".length);
      if (!val) throw new Error("Option --data-dir requires a value");
      opts.dataDir = val;
    } else if (a === "--port" || a === "-p") {
      if (i + 1 >= argv.length) throw new Error(`Option ${a} requires a value`);
      opts.port = parseValidPort(argv[++i]);
    } else if (a.startsWith("--port=")) {
      opts.port = parseValidPort(a.slice("--port=".length));
    } else if (a === "-h" || a === "--help") opts.help = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function printReport(report) {
  const idW = Math.max(10, ...report.checks.map((c) => c.id.length));
  const nameW = Math.max(10, ...report.checks.map((c) => c.name.length));
  console.log(`9Router Doctor (${report.dataDir}, port ${report.port})`);
  for (const c of report.checks) {
    const tag = c.status.toUpperCase().padEnd(4);
    console.log(`${tag}  ${c.id.padEnd(idW)}  ${c.name.padEnd(nameW)}  ${c.summary}`);
  }
  if (report.backupDir) {
    console.log(`Backup: ${report.backupDir}`);
  }
  if (report.fixesApplied && report.fixesApplied.length > 0) {
    console.log(`Fixes applied: ${report.fixesApplied.length}`);
  }
  console.log(
    `Summary: ${report.summary.pass} pass, ${report.summary.warn} warn, ${report.summary.fail} fail`
  );
}

async function run(argv = []) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(
      "Usage: 9router doctor [--fix] [--json] [--data-dir <dir>] [--port <port>] [--no-network]"
    );
    return 0;
  }
  const report = await runDoctor(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }
  return report.summary.fail > 0 ? 1 : 0;
}

module.exports = { runDoctor, run, parseArgs };
