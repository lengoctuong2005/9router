import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { backupDataDir } from "../../scripts/backup-data-dir.mjs";
import { createIsolatedTestEnv } from "../../scripts/run-isolated-tests.mjs";

describe("P0-1 isolated test env and safe DATA_DIR backup", () => {
  it("isolates HOME and all DB paths away from real user directory", () => {
    const iso = createIsolatedTestEnv({ PATH: process.env.PATH });
    try {
      expect(iso.env.HOME).not.toBe(os.homedir());
      expect(iso.env.DATA_DIR).toContain("9router-isolated-");
      expect(iso.env.AGENT_BOARD_DB.startsWith(iso.env.DATA_DIR)).toBe(true);
      expect(iso.env.NINEROUTER_PROMPT_DB_PATH.startsWith(iso.env.DATA_DIR)).toBe(true);
      expect(iso.env.NINEROUTER_SHADOW_ROOT.startsWith(iso.env.DATA_DIR)).toBe(true);
    } finally {
      iso.cleanup();
    }
    expect(fs.existsSync(iso.rootDir)).toBe(false);
  });

  it("backs up SQLite databases and config files with 0600 permissions and quick_check ok", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "9r-bkp-test-"));
    try {
      const srcDir = path.join(tmp, "source");
      const dbDir = path.join(srcDir, "db");
      const mitmDir = path.join(srcDir, "mitm");
      fs.mkdirSync(dbDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(mitmDir, { recursive: true, mode: 0o700 });

      const dbPath = path.join(dbDir, "data.sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO sample (name) VALUES ('ok');");
      db.close();

      fs.writeFileSync(path.join(srcDir, "chronos-events.jsonl"), '{"event":"test"}\n');
      fs.writeFileSync(path.join(mitmDir, "aliases.json"), '{"aliases":{}}\n');

      const manifest = await backupDataDir({
        sourceDir: srcDir,
        backupRoot: path.join(tmp, "backups"),
        label: "unit-snap",
      });

      expect(manifest.sqlite.length).toBe(1);
      expect(manifest.sqlite[0].quickCheck).toBe("ok");
      expect(manifest.files.length).toBe(2);

      for (const item of [...manifest.sqlite, ...manifest.files]) {
        const mode = fs.statSync(item.path).mode & 0o777;
        expect(mode).toBe(0o600);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
