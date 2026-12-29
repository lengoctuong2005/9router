import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { checkSqliteIntegrity } from "../../src/lib/db/index.js";

const require = createRequire(import.meta.url);
const { runDoctor, parseArgs } = require("../../cli/src/cli/commands/doctor.js");

const EXPECTED_IDS = [
  "sqlite_driver",
  "stores_integrity",
  "vault_encryption",
  "sensitive_permissions",
  "mitm_ca_hosts",
  "tunnel_tailscale",
  "headroom_pxpipe",
  "mcp_contextforge",
  "ipc_topology",
  "cli_config_drift",
  "rust_hooks",
  "runtime_bloat",
];

function createTempFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "9r-doctor-test-"));
  const homeDir = path.join(root, "home");
  const dataDir = path.join(root, "data");
  const dbDir = path.join(dataDir, "db");
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dbDir, { recursive: true, mode: 0o700 });
  return { root, homeDir, dataDir, dbDir };
}

function createValidDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE IF NOT EXISTS providerConnections (id TEXT PRIMARY KEY, data TEXT);" +
      "INSERT OR REPLACE INTO providerConnections (id, data) VALUES ('c1', '{\"apiKey\":\"enc:v1:abc\"}');"
  );
  db.close();
  fs.chmodSync(dbPath, 0o600);
}

function hasOpenssl() {
  const res = spawnSync("openssl", ["version"], { encoding: "utf8" });
  return res.status === 0;
}

function createStaleUnixSocket(sockPath) {
  const res = spawnSync(
    process.execPath,
    [
      "-e",
      'const net=require("net");net.createServer().listen(process.argv[1],()=>{process.kill(process.pid,"SIGKILL")});',
      sockPath,
    ],
    { encoding: "utf8" }
  );
  if (!fs.existsSync(sockPath)) {
    throw new Error(`Failed to create stale unix socket at ${sockPath}: ${res.stderr || res.status}`);
  }
}

describe("P2-3 9router doctor", () => {
  it("reports all 12 checks passing on a healthy isolated fixture", async () => {
    const fx = createTempFixture();
    try {
      const dbPath = path.join(fx.dbDir, "data.sqlite");
      createValidDb(dbPath);
      const vaultKey = path.join(fx.dataDir, ".vault-key");
      fs.writeFileSync(vaultKey, "test-vault-key-material", { mode: 0o600 });
      fs.chmodSync(vaultKey, 0o600);
      fs.writeFileSync(path.join(fx.dataDir, "chronos-events.jsonl"), '{"event":"ok"}\n');

      const hostsPath = path.join(fx.root, "hosts");
      fs.writeFileSync(hostsPath, "127.0.0.1 localhost\n");

      const report = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        hostsPath,
      });

      expect(report.checks.map((c) => c.id)).toEqual(EXPECTED_IDS);
      expect(report.ok).toBe(true);
      expect(report.summary.fail).toBe(0);
      for (const c of report.checks) {
        expect(["pass", "warn", "fail"]).toContain(c.status);
        expect(c.status).toBe("pass");
      }
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("detects degraded permissions, stale PID/socket, config drift, corrupt JSONL, and CA expiry", async () => {
    const fx = createTempFixture();
    try {
      const dbPath = path.join(fx.dbDir, "data.sqlite");
      createValidDb(dbPath);
      fs.chmodSync(dbPath, 0o644);

      const vaultKey = path.join(fx.dataDir, ".vault-key");
      fs.writeFileSync(vaultKey, "test-vault-key", { mode: 0o644 });
      fs.chmodSync(vaultKey, 0o644);

      const headroomDir = path.join(fx.dataDir, "headroom");
      fs.mkdirSync(headroomDir, { recursive: true });
      fs.writeFileSync(path.join(headroomDir, "proxy.pid"), "999999\n");

      const runDir = path.join(fx.dataDir, "run");
      fs.mkdirSync(runDir, { recursive: true });
      createStaleUnixSocket(path.join(runDir, "worker.sock"));

      const claudeDir = path.join(fx.homeDir, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
      const claudeSettings = path.join(claudeDir, "settings.json");
      fs.writeFileSync(
        claudeSettings,
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:20199/v1" } }),
        { mode: 0o600 }
      );
      fs.chmodSync(claudeSettings, 0o600);

      fs.writeFileSync(path.join(fx.dataDir, "chronos-events.jsonl"), '{"ok":1}\n{bad-json\n');

      const hostsPath = path.join(fx.root, "hosts");
      fs.writeFileSync(hostsPath, "127.0.0.1 api.anthropic.com # 9router\n");

      if (hasOpenssl()) {
        const mitmDir = path.join(fx.dataDir, "mitm");
        fs.mkdirSync(mitmDir, { recursive: true });
        const keyOut = path.join(mitmDir, "ca.key");
        const crtOut = path.join(mitmDir, "rootCA.crt");
        execFileSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-keyout",
            keyOut,
            "-out",
            crtOut,
            "-days",
            "5",
            "-nodes",
            "-subj",
            "/CN=9router-test-ca",
          ],
          { stdio: "ignore" }
        );
      }

      const report = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        hostsPath,
      });

      const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
      expect(byId.stores_integrity.status).toBe("fail");
      expect(byId.vault_encryption.status).toBe("warn");
      expect(byId.sensitive_permissions.status).toBe("warn");
      expect(byId.sensitive_permissions.fixable).toBe(true);
      expect(byId.headroom_pxpipe.status).toBe("warn");
      expect(byId.headroom_pxpipe.fixable).toBe(true);
      expect(byId.ipc_topology.status).toBe("warn");
      expect(byId.ipc_topology.fixable).toBe(true);
      expect(byId.cli_config_drift.status).toBe("warn");
      expect(byId.cli_config_drift.details.drifted[0].detectedPort).toBe(20199);
      if (hasOpenssl()) {
        expect(byId.mitm_ca_hosts.status).toBe("warn");
      }
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("creates backup before --fix and restores safe permissions and cleans stale PID/sock", async () => {
    const fx = createTempFixture();
    try {
      const dbPath = path.join(fx.dbDir, "data.sqlite");
      createValidDb(dbPath);
      fs.chmodSync(dbPath, 0o644);

      const vaultKey = path.join(fx.dataDir, ".vault-key");
      fs.writeFileSync(vaultKey, "test-vault-key", { mode: 0o644 });
      fs.chmodSync(vaultKey, 0o644);

      const headroomDir = path.join(fx.dataDir, "headroom");
      fs.mkdirSync(headroomDir, { recursive: true });
      const stalePid = path.join(headroomDir, "proxy.pid");
      fs.writeFileSync(stalePid, "999999\n");

      const runDir = path.join(fx.dataDir, "run");
      fs.mkdirSync(runDir, { recursive: true });
      const staleSock = path.join(runDir, "worker.sock");
      createStaleUnixSocket(staleSock);

      const report = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        fix: true,
        hostsPath: path.join(fx.root, "hosts"),
      });

      expect(report.backupDir).toBeTruthy();
      expect(report.backupDir.startsWith(path.join(fx.dataDir, "db", "backups", "doctor-fix-"))).toBe(
        true
      );
      expect(fs.existsSync(report.backupDir)).toBe(true);
      expect(fs.existsSync(path.join(report.backupDir, ".vault-key"))).toBe(true);
      expect(fs.existsSync(path.join(report.backupDir, "db", "data.sqlite"))).toBe(true);

      expect(fs.statSync(vaultKey).mode & 0o777).toBe(0o600);
      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
      expect(fs.existsSync(stalePid)).toBe(false);
      expect(fs.existsSync(staleSock)).toBe(false);

      const dbCheck = await checkSqliteIntegrity(dbPath);
      expect(dbCheck.ok).toBe(true);
      expect(dbCheck.result).toBe("ok");

      const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
      expect(byId.sensitive_permissions.status).toBe("pass");
      expect(byId.headroom_pxpipe.status).toBe("pass");
      expect(byId.ipc_topology.status).toBe("pass");
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("checkSqliteIntegrity detects valid, missing, and corrupt databases", async () => {
    const fx = createTempFixture();
    try {
      const validDb = path.join(fx.dbDir, "valid.sqlite");
      createValidDb(validDb);
      expect(await checkSqliteIntegrity(validDb)).toEqual({ ok: true, result: "ok" });

      const missingDb = path.join(fx.dbDir, "missing.sqlite");
      const missingRes = await checkSqliteIntegrity(missingDb);
      expect(missingRes.ok).toBe(false);

      const corruptDb = path.join(fx.dbDir, "corrupt.sqlite");
      fs.writeFileSync(corruptDb, "not-a-sqlite-database");
      const corruptRes = await checkSqliteIntegrity(corruptDb);
      expect(corruptRes.ok).toBe(false);
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("runs via cli/cli.js doctor --json --no-network in an isolated subprocess", () => {
    const fx = createTempFixture();
    try {
      const dbPath = path.join(fx.dbDir, "data.sqlite");
      createValidDb(dbPath);
      const vaultKey = path.join(fx.dataDir, ".vault-key");
      fs.writeFileSync(vaultKey, "test-vault-key", { mode: 0o600 });
      fs.chmodSync(vaultKey, 0o600);

      const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../cli/cli.js");
      const res = spawnSync(
        process.execPath,
        [cliPath, "doctor", "--json", "--no-network", "--data-dir", fx.dataDir],
        {
          env: {
            ...process.env,
            HOME: fx.homeDir,
            DATA_DIR: fx.dataDir,
            AGENT_BOARD_DB: path.join(fx.dataDir, "agent-board.db"),
            NINEROUTER_PROMPT_DB_PATH: path.join(fx.dataDir, "prompt-history.sqlite"),
          },
          encoding: "utf8",
        }
      );

      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.checks.length).toBe(12);
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("rejects symlinks during --fix and performs selective backup only on mutated files", async () => {
    const fx = createTempFixture();
    try {
      const vaultKey = path.join(fx.dataDir, ".vault-key");
      fs.writeFileSync(vaultKey, "test-vault-key", { mode: 0o600 });
      fs.chmodSync(vaultKey, 0o600);

      const outsideTarget = path.join(fx.root, "outside-secret.txt");
      fs.writeFileSync(outsideTarget, "do-not-touch", { mode: 0o644 });
      fs.chmodSync(outsideTarget, 0o644);
      fs.symlinkSync(outsideTarget, path.join(fx.dataDir, "jwt-secret"));

      const headroomDir = path.join(fx.dataDir, "headroom");
      fs.mkdirSync(headroomDir, { recursive: true });
      const stalePid = path.join(headroomDir, "proxy.pid");
      fs.writeFileSync(stalePid, "999999\n");

      const report = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        fix: true,
        hostsPath: path.join(fx.root, "hosts"),
      });

      expect(fs.statSync(outsideTarget).mode & 0o777).toBe(0o644);
      expect(fs.existsSync(path.join(report.backupDir, "jwt-secret"))).toBe(false);
      expect(fs.existsSync(path.join(report.backupDir, ".vault-key"))).toBe(false);
      expect(fs.existsSync(path.join(report.backupDir, "headroom", "proxy.pid"))).toBe(true);
      expect(fs.existsSync(stalePid)).toBe(false);
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("validates --port range and missing flag values in parseArgs", () => {
    expect(() => parseArgs(["--port", "0"])).toThrow(/Invalid port/);
    expect(() => parseArgs(["--port", "99999"])).toThrow(/Invalid port/);
    expect(() => parseArgs(["--port=70000"])).toThrow(/Invalid port/);
    expect(() => parseArgs(["--port"])).toThrow(/requires a value/);
    expect(() => parseArgs(["-p"])).toThrow(/requires a value/);
    expect(() => parseArgs(["--data-dir"])).toThrow(/requires a value/);
    expect(parseArgs(["--port", "20128", "--data-dir", "/tmp/x"])).toEqual({
      port: 20128,
      dataDir: "/tmp/x",
    });
  });

  it("fails closed on --fix when backup creation fails", async () => {
    const fx = createTempFixture();
    const backupsDir = path.join(fx.dbDir, "backups");
    try {
      const dbPath = path.join(fx.dbDir, "data.sqlite");
      createValidDb(dbPath);
      fs.chmodSync(dbPath, 0o644);

      const vaultKey = path.join(fx.dataDir, ".vault-key");
      fs.writeFileSync(vaultKey, "test-vault-key", { mode: 0o644 });
      fs.chmodSync(vaultKey, 0o644);

      const headroomDir = path.join(fx.dataDir, "headroom");
      fs.mkdirSync(headroomDir, { recursive: true });
      const stalePid = path.join(headroomDir, "proxy.pid");
      fs.writeFileSync(stalePid, "999999\n");

      fs.mkdirSync(backupsDir, { recursive: true, mode: 0o500 });
      fs.chmodSync(backupsDir, 0o500);

      await expect(
        runDoctor({
          dataDir: fx.dataDir,
          homeDir: fx.homeDir,
          port: 20128,
          probeNetwork: false,
          fix: true,
          hostsPath: path.join(fx.root, "hosts"),
        })
      ).rejects.toThrow();

      expect(fs.statSync(vaultKey).mode & 0o777).toBe(0o644);
      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o644);
      expect(fs.existsSync(stalePid)).toBe(true);
    } finally {
      try {
        fs.chmodSync(backupsDir, 0o700);
      } catch {}
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("creates a consistent SQLite backup including uncheckpointed WAL frames before wal_checkpoint", async () => {
    const fx = createTempFixture();
    let writer = null;
    try {
      const dbPath = path.join(fx.dbDir, "data.sqlite");
      writer = new DatabaseSync(dbPath);
      writer.exec(
        "PRAGMA journal_mode=WAL;" +
          "PRAGMA wal_autocheckpoint=0;" +
          "CREATE TABLE providerConnections (id TEXT PRIMARY KEY, data TEXT);" +
          "INSERT INTO providerConnections (id, data) VALUES ('c1', '{\"apiKey\":\"enc:v1:abc\"}');" +
          "INSERT INTO providerConnections (id, data) VALUES ('c2', '{\"apiKey\":\"enc:v1:wal-only\"}');"
      );
      fs.chmodSync(dbPath, 0o600);
      expect(fs.existsSync(`${dbPath}-wal`)).toBe(true);
      expect(fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);

      const vaultKey = path.join(fx.dataDir, ".vault-key");
      fs.writeFileSync(vaultKey, "test-vault-key", { mode: 0o600 });
      fs.chmodSync(vaultKey, 0o600);

      const report = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        fix: true,
        hostsPath: path.join(fx.root, "hosts"),
      });

      const walFix = report.fixesApplied.find((f) => f.action === "wal_checkpoint");
      expect(walFix).toBeTruthy();

      const backupDbPath = path.join(report.backupDir, "db", "data.sqlite");
      expect(fs.existsSync(backupDbPath)).toBe(true);
      const backupDb = new DatabaseSync(backupDbPath, { readOnly: true });
      try {
        const rows = backupDb
          .prepare("SELECT id FROM providerConnections ORDER BY id")
          .all()
          .map((r) => r.id);
        expect(rows).toEqual(["c1", "c2"]);
      } finally {
        backupDb.close();
      }
    } finally {
      try {
        if (writer) writer.close();
      } catch {}
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("backs up distinct external same-basename configs without collision", async () => {
    const fx = createTempFixture();
    try {
      const claudeDir = path.join(fx.homeDir, ".claude");
      const geminiDir = path.join(fx.homeDir, ".gemini");
      fs.mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(geminiDir, { recursive: true, mode: 0o700 });

      const claudeCfg = path.join(claudeDir, "settings.json");
      const geminiCfg = path.join(geminiDir, "settings.json");
      fs.writeFileSync(claudeCfg, '{"agent":"claude"}', { mode: 0o644 });
      fs.writeFileSync(geminiCfg, '{"agent":"gemini"}', { mode: 0o644 });
      fs.chmodSync(claudeCfg, 0o644);
      fs.chmodSync(geminiCfg, 0o644);

      const report = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        fix: true,
        hostsPath: path.join(fx.root, "hosts"),
      });

      expect(fs.statSync(claudeCfg).mode & 0o777).toBe(0o600);
      expect(fs.statSync(geminiCfg).mode & 0o777).toBe(0o600);

      const extRoot = path.join(report.backupDir, "__external__");
      const claudeBackup = path.join(
        extRoot,
        "root",
        path.resolve(claudeCfg).slice(path.parse(path.resolve(claudeCfg)).root.length)
      );
      const geminiBackup = path.join(
        extRoot,
        "root",
        path.resolve(geminiCfg).slice(path.parse(path.resolve(geminiCfg)).root.length)
      );
      expect(claudeBackup).not.toBe(geminiBackup);
      expect(fs.readFileSync(claudeBackup, "utf8")).toBe('{"agent":"claude"}');
      expect(fs.readFileSync(geminiBackup, "utf8")).toBe('{"agent":"gemini"}');
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("retains regular .sock files and symlinks while removing only real stale sockets", async () => {
    const fx = createTempFixture();
    try {
      const runDir = path.join(fx.dataDir, "run");
      fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });

      const regularSock = path.join(runDir, "regular.sock");
      fs.writeFileSync(regularSock, "keep-me", { mode: 0o600 });

      const outsideTarget = path.join(fx.root, "outside.sock");
      fs.writeFileSync(outsideTarget, "outside", { mode: 0o600 });
      const symlinkSock = path.join(runDir, "link.sock");
      fs.symlinkSync(outsideTarget, symlinkSock);

      const staleSock = path.join(runDir, "stale.sock");
      createStaleUnixSocket(staleSock);

      const report = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        fix: true,
        hostsPath: path.join(fx.root, "hosts"),
      });

      expect(fs.existsSync(regularSock)).toBe(true);
      expect(fs.readFileSync(regularSock, "utf8")).toBe("keep-me");
      expect(fs.lstatSync(symlinkSock).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(outsideTarget, "utf8")).toBe("outside");
      expect(fs.existsSync(staleSock)).toBe(false);
      expect(report.fixesApplied.filter((f) => f.action === "remove_stale_socket").map((f) => f.path)).toEqual([
        staleSock,
      ]);
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("uses consistent SQLite backup for permission repair and reuses it for wal_checkpoint", async () => {
    const fx = createTempFixture();
    let writer = null;
    try {
      const dbPath = path.join(fx.dbDir, "data.sqlite");
      writer = new DatabaseSync(dbPath);
      writer.exec(
        "PRAGMA journal_mode=WAL;" +
          "PRAGMA wal_autocheckpoint=0;" +
          "CREATE TABLE providerConnections (id TEXT PRIMARY KEY, data TEXT);" +
          "INSERT INTO providerConnections (id, data) VALUES ('c1', '{\"apiKey\":\"enc:v1:abc\"}');" +
          "INSERT INTO providerConnections (id, data) VALUES ('c2', '{\"apiKey\":\"enc:v1:wal-only\"}');"
      );
      fs.chmodSync(dbPath, 0o644);

      const vaultKey = path.join(fx.dataDir, ".vault-key");
      fs.writeFileSync(vaultKey, "test-vault-key", { mode: 0o600 });
      fs.chmodSync(vaultKey, 0o600);

      const report = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        fix: true,
        hostsPath: path.join(fx.root, "hosts"),
      });

      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
      expect(report.fixesApplied.some((f) => f.action === "chmod" && f.path === dbPath)).toBe(true);
      expect(report.fixesApplied.some((f) => f.action === "wal_checkpoint" && f.path === dbPath)).toBe(true);

      const backupDbPath = path.join(report.backupDir, "db", "data.sqlite");
      const backupDb = new DatabaseSync(backupDbPath, { readOnly: true });
      try {
        const rows = backupDb
          .prepare("SELECT id FROM providerConnections ORDER BY id")
          .all()
          .map((r) => r.id);
        expect(rows).toEqual(["c1", "c2"]);
      } finally {
        backupDb.close();
      }
    } finally {
      try {
        if (writer) writer.close();
      } catch {}
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("fails deterministically before mutations when backup root is blocked or SQLite is corrupt", async () => {
    const fx = createTempFixture();
    try {
      const dbPath = path.join(fx.dbDir, "data.sqlite");
      createValidDb(dbPath);
      fs.chmodSync(dbPath, 0o644);

      const vaultKey = path.join(fx.dataDir, ".vault-key");
      fs.writeFileSync(vaultKey, "test-vault-key", { mode: 0o644 });
      fs.chmodSync(vaultKey, 0o644);

      const headroomDir = path.join(fx.dataDir, "headroom");
      fs.mkdirSync(headroomDir, { recursive: true });
      const stalePid = path.join(headroomDir, "proxy.pid");
      fs.writeFileSync(stalePid, "999999\n");

      const runDir = path.join(fx.dataDir, "run");
      fs.mkdirSync(runDir, { recursive: true });
      const staleSock = path.join(runDir, "worker.sock");
      createStaleUnixSocket(staleSock);

      const backupsBlocker = path.join(fx.dbDir, "backups");
      fs.writeFileSync(backupsBlocker, "not-a-directory");

      await expect(
        runDoctor({
          dataDir: fx.dataDir,
          homeDir: fx.homeDir,
          port: 20128,
          probeNetwork: false,
          fix: true,
          hostsPath: path.join(fx.root, "hosts"),
        })
      ).rejects.toThrow();

      expect(fs.statSync(vaultKey).mode & 0o777).toBe(0o644);
      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o644);
      expect(fs.existsSync(stalePid)).toBe(true);
      expect(fs.existsSync(staleSock)).toBe(true);

      fs.rmSync(backupsBlocker, { force: true });
      fs.writeFileSync(dbPath, "corrupt-sqlite-data");
      fs.chmodSync(dbPath, 0o644);

      const report2 = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        fix: true,
        hostsPath: path.join(fx.root, "hosts"),
      });

      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o644);
      expect(fs.existsSync(path.join(report2.backupDir, "db", "data.sqlite"))).toBe(false);
      expect(report2.fixesApplied.some((f) => f.path === dbPath)).toBe(false);
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("ignores unrelated localhost ports in IDE/MCP configs while flagging 9Router config drift", async () => {
    const fx = createTempFixture();
    try {
      const dbPath = path.join(fx.dbDir, "data.sqlite");
      createValidDb(dbPath);
      const vaultKey = path.join(fx.dataDir, ".vault-key");
      fs.writeFileSync(vaultKey, "test-vault-key", { mode: 0o600 });
      fs.chmodSync(vaultKey, 0o600);

      const claudeDir = path.join(fx.homeDir, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(claudeDir, "settings.json"),
        JSON.stringify(
          {
            mcpServers: {
              postgres: { url: "http://localhost:5432" },
              contextforge: { endpoint: "http://127.0.0.1:14445/mcp" },
            },
            env: {
              ANTHROPIC_BASE_URL: "http://127.0.0.1:20128/v1",
            },
          },
          null,
          2
        ),
        { mode: 0o600 }
      );
      fs.chmodSync(path.join(claudeDir, "settings.json"), 0o600);

      const hostsPath = path.join(fx.root, "hosts");
      fs.writeFileSync(hostsPath, "127.0.0.1 localhost\n");

      const cleanReport = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        hostsPath,
      });
      const cleanDrift = cleanReport.checks.find((c) => c.id === "cli_config_drift");
      expect(cleanDrift.status).toBe("pass");

      fs.writeFileSync(
        path.join(claudeDir, "settings.json"),
        JSON.stringify({ baseURL: "http://127.0.0.1:20199/v1" }, null, 2),
        { mode: 0o600 }
      );
      fs.chmodSync(path.join(claudeDir, "settings.json"), 0o600);

      const driftedReport = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        hostsPath,
      });
      const drifted = driftedReport.checks.find((c) => c.id === "cli_config_drift");
      expect(drifted.status).toBe("warn");
      expect(drifted.details.drifted[0].detectedPort).toBe(20199);
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });
});
