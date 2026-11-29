import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createIsolatedTestEnv } from "../../scripts/run-isolated-tests.mjs";
import {
  createReleaseSnapshot,
  verifyReleaseSnapshot,
  restoreReleaseSnapshot,
} from "../../scripts/release-snapshot.mjs";

function setupSyntheticInstall(iso) {
  const homeDir = iso.env.HOME;
  const dataDir = iso.env.DATA_DIR;
  const prefixRoot = path.join(iso.rootDir, "nvm-prefix");
  const libRoot = path.join(prefixRoot, "lib", "node_modules", "9router");
  const binDir = path.join(prefixRoot, "bin");
  const localBin = path.join(homeDir, ".local", "bin");
  const agentBoardDir = path.join(homeDir, ".local", "share", "9router", "agent-board");
  const systemdDir = path.join(homeDir, ".config", "systemd", "user");

  fs.mkdirSync(path.join(dataDir, "db"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dataDir, "security"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dataDir, "security", "oob-challenges.json"), '{"fixture":"sensitive"}');
  fs.mkdirSync(path.join(dataDir, "shadow-backup", "objects"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dataDir, "shadow-backup", "objects", "record.log"), "shadow-fixture");
  fs.writeFileSync(path.join(dataDir, "shadow-backup", "chronos-events.jsonl"), '{"event":"fixture"}\n');
  fs.mkdirSync(path.join(libRoot, "src"), { recursive: true, mode: 0o755 });
  fs.mkdirSync(path.join(libRoot, "hooks"), { recursive: true, mode: 0o755 });
  fs.mkdirSync(path.join(libRoot, "app", "node_modules", "dep"), { recursive: true, mode: 0o755 });
  fs.mkdirSync(path.join(libRoot, "app", "node_modules", ".cache"), { recursive: true, mode: 0o755 });
  fs.mkdirSync(path.join(libRoot, "app", "node_modules", "@img"), { recursive: true, mode: 0o755 });
  fs.mkdirSync(path.join(libRoot, "app", "node_modules", "detect-libc", "tmp"), { recursive: true, mode: 0o755 });
  fs.mkdirSync(path.join(libRoot, "app", "node_modules", ".bin"), { recursive: true, mode: 0o755 });
  fs.mkdirSync(path.join(libRoot, "app.bak-old"), { recursive: true, mode: 0o755 });
  fs.mkdirSync(binDir, { recursive: true, mode: 0o755 });
  fs.mkdirSync(localBin, { recursive: true, mode: 0o755 });
  fs.mkdirSync(agentBoardDir, { recursive: true, mode: 0o755 });
  fs.mkdirSync(path.join(systemdDir, "9router.service.d"), { recursive: true, mode: 0o755 });

  const dbPath = path.join(dataDir, "db", "data.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA wal_autocheckpoint = 0;");
  db.exec("CREATE TABLE wal_fixture (id INTEGER PRIMARY KEY, marker TEXT NOT NULL);");
  db.exec("INSERT INTO wal_fixture (marker) VALUES ('committed-wal-row');");

  const boardPath = path.join(dataDir, "agent-board.db");
  const boardDb = new DatabaseSync(boardPath);
  boardDb.exec("PRAGMA journal_mode = WAL;");
  boardDb.exec("CREATE TABLE board_fixture (id INTEGER PRIMARY KEY, title TEXT NOT NULL);");
  boardDb.exec("INSERT INTO board_fixture (title) VALUES ('live-board-row');");
  boardDb.exec("CREATE TABLE security_taint_kv (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope, key));");
  boardDb.exec("INSERT INTO security_taint_kv (scope, key, value, updated_at) VALUES ('challenge', 'chk_live', '{\"code\":\"123456\"}', 1), ('taint', 'sess_live', '{\"tainted\":true}', 1);");
  boardDb.close();

  const promptPath = path.join(dataDir, "prompt-history.sqlite");
  const promptDb = new DatabaseSync(promptPath);
  promptDb.exec("PRAGMA journal_mode = WAL;");
  promptDb.exec("CREATE TABLE prompt_fixture (id INTEGER PRIMARY KEY, body TEXT NOT NULL);");
  promptDb.exec("INSERT INTO prompt_fixture (body) VALUES ('live-prompt-row');");
  promptDb.close();

  fs.writeFileSync(path.join(libRoot, "cli.js"), "#!/usr/bin/env node\nconsole.log('cli');\n", { mode: 0o755 });
  fs.writeFileSync(path.join(libRoot, "package.json"), '{"name":"9router","version":"0.5.123"}\n', { mode: 0o644 });
  fs.writeFileSync(path.join(libRoot, "src", "index.js"), "export const ok = true;\n", { mode: 0o644 });
  fs.symlinkSync("src/index.js", path.join(libRoot, "z-link"));
  fs.symlinkSync("z-link", path.join(libRoot, "a-link"));
  fs.writeFileSync(path.join(libRoot, "hooks", "postinstall.js"), "console.log('postinstall');\n", { mode: 0o644 });
  fs.writeFileSync(path.join(libRoot, "app", "server.js"), "console.log('server');\n", { mode: 0o644 });
  fs.writeFileSync(path.join(libRoot, "app", "node_modules", "dep", "index.js"), "module.exports = 1;\n", { mode: 0o644 });
  fs.writeFileSync(path.join(libRoot, "app", "node_modules", ".cache", "junk.bin"), "cache", { mode: 0o644 });
  fs.writeFileSync(path.join(libRoot, "app", "node_modules", "@img", "sharp.node"), "img", { mode: 0o644 });
  fs.writeFileSync(path.join(libRoot, "app", "node_modules", "detect-libc", "tmp", "runtime.js"), "runtime", { mode: 0o644 });
  fs.symlinkSync("../detect-libc/tmp/runtime.js", path.join(libRoot, "app", "node_modules", ".bin", "runtime"));
  fs.writeFileSync(path.join(libRoot, "app.bak-old", "server.js"), "old", { mode: 0o644 });
  fs.writeFileSync(path.join(libRoot, ".env"), "SECRET=do_not_copy\n", { mode: 0o600 });
  fs.writeFileSync(path.join(libRoot, "runtime.log"), "noisy log\n", { mode: 0o644 });

  fs.symlinkSync("../lib/node_modules/9router/cli.js", path.join(binDir, "9router"));

  const rustHook1 = path.join(localBin, "9router-agent-hook");
  const rustHook2 = path.join(agentBoardDir, "9router-agent-hook");
  const pyHook = path.join(agentBoardDir, "agent-board-hook.py");
  fs.writeFileSync(rustHook1, "#!/bin/sh\necho rust1\n", { mode: 0o755 });
  fs.writeFileSync(rustHook2, "#!/bin/sh\necho rust2\n", { mode: 0o755 });
  fs.writeFileSync(pyHook, "#!/usr/bin/env python3\nprint('py')\n", { mode: 0o755 });

  fs.writeFileSync(path.join(systemdDir, "9router.service"), "[Service]\nExecStart=/usr/bin/node cli.js\n", { mode: 0o644 });
  fs.writeFileSync(path.join(systemdDir, "9router.service.d", "20-agy-cli.conf"), "[Service]\nEnvironment=NODE_ENV=production\n", { mode: 0o644 });

  return {
    homeDir,
    dataDir,
    prefixRoot,
    cliDir: libRoot,
    binDir,
    rustHookPaths: [rustHook1, rustHook2],
    pythonHookPath: pyHook,
    systemdDir,
    snapshotRoot: path.join(iso.rootDir, "snapshots"),
    restoreRoot: path.join(iso.rootDir, "restore-target"),
    liveWriterDb: db,
  };
}

describe("release snapshot and staging restore verification", () => {
  it("captures WAL-backed SQLite, full CLI, both Rust hooks, Python hook, systemd, and restores to synthetic root", async () => {
    const iso = createIsolatedTestEnv({ PATH: process.env.PATH });
    const env = setupSyntheticInstall(iso);
    try {
      const { manifest } = await createReleaseSnapshot({
        version: "vnext-test-1",
        env: { ...iso.env, AGENT_BOARD_DB: path.join(env.dataDir, "agent-board.db"), NINEROUTER_PROMPT_DB_PATH: path.join(env.dataDir, "prompt-history.sqlite") },
        snapshotRoot: env.snapshotRoot,
        homeDir: env.homeDir,
        dataDir: env.dataDir,
        cliDir: env.cliDir,
        binDir: env.binDir,
        prefixRoot: env.prefixRoot,
        rustHookPaths: env.rustHookPaths,
        pythonHookPath: env.pythonHookPath,
        systemdDir: env.systemdDir,
      });

      expect(fs.statSync(manifest.bundleDir).mode & 0o777).toBe(0o700);
      const relPaths = manifest.entries.map((e) => e.relPath);
      expect(relPaths).toContain("data/db/data.sqlite");
      expect(relPaths).toContain("data/agent-board.db");
      expect(relPaths).toContain("data/prompt-history.sqlite");
      expect(relPaths).not.toContain("data/security/oob-challenges.json");
      expect(relPaths).toContain("data/shadow-backup/objects/record.log");
      expect(relPaths).toContain("runtime/cli/cli.js");
      expect(relPaths).toContain("runtime/cli/app/server.js");
      expect(relPaths).toContain("runtime/cli/app/node_modules/dep/index.js");
      expect(relPaths).toContain("runtime/bin/9router");
      expect(relPaths).toContain("hooks/rust-0/9router-agent-hook");
      expect(relPaths).toContain("hooks/rust-1/9router-agent-hook");
      expect(relPaths).toContain("hooks/python/agent-board-hook.py");
      expect(relPaths).toContain("systemd/9router.service");
      expect(relPaths).toContain("systemd/9router.service.d/20-agy-cli.conf");

      expect(relPaths.some((p) => p.includes(".env"))).toBe(false);
      expect(relPaths.some((p) => p.includes(".cache"))).toBe(false);
      expect(relPaths).toContain("runtime/cli/app/node_modules/@img/sharp.node");
      expect(relPaths).toContain("runtime/cli/app/node_modules/detect-libc/tmp/runtime.js");
      expect(relPaths).toContain("runtime/cli/app/node_modules/.bin/runtime");
      expect(relPaths.some((p) => p.includes("app.bak-old"))).toBe(false);
      expect(relPaths).not.toContain("runtime/cli/runtime.log");

      const verified = await verifyReleaseSnapshot(manifest.bundleDir);
      expect(verified.ok).toBe(true);

      const restored = await restoreReleaseSnapshot(manifest.bundleDir, env.restoreRoot);
      expect(restored.ok).toBe(true);
      expect(restored.restoredCount).toBe(manifest.entries.length);
      expect(fs.readFileSync(path.join(env.restoreRoot, "data", "shadow-backup", "objects", "record.log"), "utf8")).toBe("shadow-fixture");

      const restoredDb = new DatabaseSync(path.join(env.restoreRoot, "data", "db", "data.sqlite"), { readOnly: true });
      try {
        const row = restoredDb.prepare("SELECT marker FROM wal_fixture WHERE id = 1").get();
        expect(row?.marker).toBe("committed-wal-row");
      } finally {
        restoredDb.close();
      }
      const restoredBoard = new DatabaseSync(path.join(env.restoreRoot, "data", "agent-board.db"), { readOnly: true });
      try {
        expect(restoredBoard.prepare("SELECT title FROM board_fixture WHERE id = 1").get()?.title).toBe("live-board-row");
        expect(restoredBoard.prepare("SELECT COUNT(*) AS count FROM security_taint_kv WHERE scope = 'challenge'").get()?.count).toBe(0);
        expect(restoredBoard.prepare("SELECT COUNT(*) AS count FROM security_taint_kv WHERE scope = 'taint'").get()?.count).toBe(1);
      } finally {
        restoredBoard.close();
      }
      const restoredPrompt = new DatabaseSync(path.join(env.restoreRoot, "data", "prompt-history.sqlite"), { readOnly: true });
      try {
        expect(restoredPrompt.prepare("SELECT body FROM prompt_fixture WHERE id = 1").get()?.body).toBe("live-prompt-row");
      } finally {
        restoredPrompt.close();
      }

      expect(fs.statSync(path.join(env.restoreRoot, "runtime", "cli", "cli.js")).mode & 0o777).toBe(0o755);
      expect(fs.statSync(path.join(env.restoreRoot, "hooks", "rust-0", "9router-agent-hook")).mode & 0o777).toBe(0o755);
      expect(fs.statSync(path.join(env.restoreRoot, "hooks", "rust-1", "9router-agent-hook")).mode & 0o777).toBe(0o755);
      expect(fs.statSync(path.join(env.restoreRoot, "hooks", "python", "agent-board-hook.py")).mode & 0o777).toBe(0o755);
      const restoredBin = path.join(env.restoreRoot, "runtime", "bin", "9router");
      expect(fs.lstatSync(restoredBin).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(restoredBin)).toBe("../cli/cli.js");
      expect(fs.statSync(restoredBin).isFile()).toBe(true);
      expect(fs.readFileSync(path.join(env.restoreRoot, "runtime", "cli", "a-link"), "utf8")).toBe("export const ok = true;\n");
    } finally {
      try { env.liveWriterDb.close(); } catch {}
      iso.cleanup();
    }
  });

  it("prevents concurrent snapshots from sharing a version directory", async () => {
    const iso = createIsolatedTestEnv({ PATH: process.env.PATH });
    const env = setupSyntheticInstall(iso);
    try {
      const options = {
        ...env,
        env: { ...iso.env, AGENT_BOARD_DB: path.join(env.dataDir, "agent-board.db"), NINEROUTER_PROMPT_DB_PATH: path.join(env.dataDir, "prompt-history.sqlite") },
        version: "concurrent-snapshot",
      };
      const results = await Promise.allSettled([createReleaseSnapshot(options), createReleaseSnapshot(options)]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    } finally {
      env.liveWriterDb.close();
      iso.cleanup();
    }
  });

  it("rejects symlinks whose targets are excluded from the bundle", async () => {
    const iso = createIsolatedTestEnv({ PATH: process.env.PATH });
    const env = setupSyntheticInstall(iso);
    try {
      fs.symlinkSync("runtime.log", path.join(env.cliDir, "log-link"));
      await expect(createReleaseSnapshot({
        ...env,
        env: { ...iso.env, AGENT_BOARD_DB: path.join(env.dataDir, "agent-board.db"), NINEROUTER_PROMPT_DB_PATH: path.join(env.dataDir, "prompt-history.sqlite") },
        version: "excluded-link",
      })).rejects.toThrow(/Dangling or escaping symlink/);
    } finally {
      env.liveWriterDb.close();
      iso.cleanup();
    }
  });

  it("captures configured external databases and durable spool files", async () => {
    const iso = createIsolatedTestEnv({ PATH: process.env.PATH });
    const env = setupSyntheticInstall(iso);
    const external = path.join(iso.rootDir, "external");
    fs.mkdirSync(external);
    const board = path.join(external, "board.sqlite");
    const prompt = path.join(external, "prompt.sqlite");
    for (const file of [board, prompt]) {
      const db = new DatabaseSync(file);
      db.exec("CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES ('external');");
      db.close();
    }
    const spool = path.join(external, "prompt-spool.jsonl");
    fs.writeFileSync(spool, '{"marker":"spool"}\n');
    for (const name of ["chronos-events.jsonl", "events.jsonl"]) {
      fs.writeFileSync(path.join(external, name), `${name}\n`);
    }
    try {
      const { manifest } = await createReleaseSnapshot({
        ...env,
        version: "external-data",
        env: { ...iso.env, AGENT_BOARD_DB: board, NINEROUTER_PROMPT_DB_PATH: prompt, NINEROUTER_PROMPT_SPOOL_PATH: spool, NINEROUTER_SHADOW_ROOT: external },
      });
      await restoreReleaseSnapshot(manifest.bundleDir, env.restoreRoot);
      for (const name of ["agent-board.db", "prompt-history.sqlite"]) {
        const db = new DatabaseSync(path.join(env.restoreRoot, "data", name), { readOnly: true });
        expect(db.prepare("SELECT value FROM marker").get().value).toBe("external");
        db.close();
      }
      expect(fs.readFileSync(path.join(env.restoreRoot, "data", "prompt-spool.jsonl"), "utf8")).toBe('{"marker":"spool"}\n');
      for (const name of ["chronos-events.jsonl", "events.jsonl"]) {
        expect(fs.readFileSync(path.join(env.restoreRoot, "data", name), "utf8")).toBe(`${name}\n`);
      }
      await expect(restoreReleaseSnapshot(manifest.bundleDir, external)).rejects.toThrow(/overlaps/);
    } finally {
      env.liveWriterDb.close();
      iso.cleanup();
    }
  });

  it("fails closed on tamper, missing file, unexpected file, escaping/multi-hop symlink, pre-existing restore symlink, and unsafe destination", async () => {
    const iso = createIsolatedTestEnv({ PATH: process.env.PATH });
    const env = setupSyntheticInstall(iso);
    try {
      await expect(
        createReleaseSnapshot({
          version: "bad-overlap",
          snapshotRoot: path.join(env.dataDir, "inside-data"),
          homeDir: env.homeDir,
          dataDir: env.dataDir,
          cliDir: env.cliDir,
          rustHookPaths: env.rustHookPaths,
          pythonHookPath: env.pythonHookPath,
          systemdDir: env.systemdDir,
        })
      ).rejects.toThrow(/independent/);

      const { manifest } = await createReleaseSnapshot({
        version: "vnext-tamper-test",
        snapshotRoot: env.snapshotRoot,
        homeDir: env.homeDir,
        dataDir: env.dataDir,
        cliDir: env.cliDir,
        rustHookPaths: env.rustHookPaths,
        pythonHookPath: env.pythonHookPath,
        systemdDir: env.systemdDir,
      });

      await expect(restoreReleaseSnapshot(manifest.bundleDir, env.dataDir)).rejects.toThrow(/overlaps/);
      await expect(restoreReleaseSnapshot(manifest.bundleDir, path.join(env.dataDir, "..restore"))).rejects.toThrow(/overlaps/);
      const danglingRestore = path.join(iso.rootDir, "dangling-restore");
      fs.mkdirSync(path.join(danglingRestore, "data", "db"), { recursive: true });
      const outsideFile = path.join(iso.rootDir, "outside.sqlite");
      fs.symlinkSync(outsideFile, path.join(danglingRestore, "data", "db", "data.sqlite"));
      await expect(restoreReleaseSnapshot(manifest.bundleDir, danglingRestore)).rejects.toThrow(/existing symlink/);
      expect(fs.existsSync(outsideFile)).toBe(false);
      await expect(restoreReleaseSnapshot(manifest.bundleDir, os.homedir())).rejects.toThrow(/unsafe/);
      const sourceAlias = path.join(os.tmpdir(), `9router-restore-alias-${path.basename(iso.rootDir)}`);
      fs.symlinkSync(iso.rootDir, sourceAlias);
      try {
        await expect(restoreReleaseSnapshot(manifest.bundleDir, sourceAlias)).rejects.toThrow(/overlaps|symlink/);
      } finally {
        fs.unlinkSync(sourceAlias);
      }

      const poisonedRestore = path.join(iso.rootDir, "poisoned-restore");
      fs.mkdirSync(path.join(poisonedRestore, "runtime"), { recursive: true });
      fs.symlinkSync("/tmp", path.join(poisonedRestore, "runtime", "cli"));
      await expect(restoreReleaseSnapshot(manifest.bundleDir, poisonedRestore)).rejects.toThrow(/existing symlink/);

      const extraFile = path.join(manifest.bundleDir, "unexpected.txt");
      fs.writeFileSync(extraFile, "rogue");
      await expect(verifyReleaseSnapshot(manifest.bundleDir)).rejects.toThrow(/Unexpected file/);
      fs.unlinkSync(extraFile);

      const cliCopy = path.join(manifest.bundleDir, "runtime", "cli", "cli.js");
      const cliCopyContent = fs.readFileSync(cliCopy);
      fs.chmodSync(cliCopy, 0o600);
      fs.appendFileSync(cliCopy, "// tampered\n");
      await expect(verifyReleaseSnapshot(manifest.bundleDir)).rejects.toThrow(/mismatch/);
      fs.writeFileSync(cliCopy, cliCopyContent);
      fs.unlinkSync(cliCopy);
      await expect(verifyReleaseSnapshot(manifest.bundleDir)).rejects.toThrow(/Missing artifact/);

      const escapeLinkDir = path.join(env.cliDir, "bad-link");
      fs.symlinkSync("/etc/passwd", escapeLinkDir);
      await expect(
        createReleaseSnapshot({
          version: "vnext-escape-test",
          snapshotRoot: env.snapshotRoot,
          homeDir: env.homeDir,
          dataDir: env.dataDir,
          cliDir: env.cliDir,
          rustHookPaths: env.rustHookPaths,
          pythonHookPath: env.pythonHookPath,
          systemdDir: env.systemdDir,
        })
      ).rejects.toThrow(/Disallowed symlink/);
      fs.unlinkSync(escapeLinkDir);

      const hopLink = path.join(env.cliDir, "src", "hop-out");
      fs.symlinkSync("/etc/hostname", hopLink);
      const secondHop = path.join(env.cliDir, "hop-wrapper");
      fs.symlinkSync("src/hop-out", secondHop);
      await expect(
        createReleaseSnapshot({
          version: "vnext-multihop-test",
          snapshotRoot: env.snapshotRoot,
          homeDir: env.homeDir,
          dataDir: env.dataDir,
          cliDir: env.cliDir,
          rustHookPaths: env.rustHookPaths,
          pythonHookPath: env.pythonHookPath,
          systemdDir: env.systemdDir,
        })
      ).rejects.toThrow(/Disallowed symlink|realpath escapes/);
    } finally {
      try { env.liveWriterDb.close(); } catch {}
      iso.cleanup();
    }
  });
});
