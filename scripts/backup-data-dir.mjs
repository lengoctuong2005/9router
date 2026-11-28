import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SQLITE_CANDIDATES = [
  ["db", "data.sqlite"],
  ["agent-board.sqlite"],
  ["agent-board.db"],
  ["prompt-history.sqlite"],
  ["memory", "vault", "antigravity.db"],
  ["antigravity.db"],
];

const EXTRA_FILES = [
  ["shadow-backup", "chronos-events.jsonl"],
  ["chronos-events.jsonl"],
  ["events.jsonl"],
  ["mitm", "aliases.json"],
  ["FAVORITES.md"],
];

function timestampSlug(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

async function backupSqliteFile(srcPath, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
  const sqliteMod = await import("node:sqlite");
  if (typeof sqliteMod.backup === "function") {
    const srcDb = new sqliteMod.DatabaseSync(srcPath, { readOnly: true });
    try {
      await sqliteMod.backup(srcDb, destPath);
    } finally {
      srcDb.close();
    }
  } else {
    const srcDb = new sqliteMod.DatabaseSync(srcPath, { readOnly: true });
    try {
      const escaped = destPath.replace(/'/g, "''");
      srcDb.exec(`VACUUM INTO '${escaped}'`);
    } finally {
      srcDb.close();
    }
  }
  fs.chmodSync(destPath, 0o600);
  const verifyDb = new sqliteMod.DatabaseSync(destPath, { readOnly: true });
  try {
    const row = verifyDb.prepare("PRAGMA quick_check").get();
    const result = row ? Object.values(row)[0] : null;
    if (result !== "ok") {
      throw new Error(`SQLite quick_check failed for ${destPath}: ${result}`);
    }
    return { path: destPath, quickCheck: result, bytes: fs.statSync(destPath).size };
  } finally {
    verifyDb.close();
  }
}

export async function backupDataDir(options = {}) {
  const sourceDir = path.resolve(options.sourceDir || process.env.DATA_DIR || path.join(os.homedir(), ".9router"));
  const extraDirs = Array.isArray(options.extraDirs) ? options.extraDirs.map((d) => path.resolve(d)) : [];
  const backupRoot = path.resolve(options.backupRoot || path.join(sourceDir, "config-backups"));
  const label = options.label || `p0-backup-${timestampSlug()}`;
  const targetDir = path.join(backupRoot, label);

  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(targetDir, 0o700);

  const searchRoots = [sourceDir, ...extraDirs];
  const manifest = { sourceDir, targetDir, createdAt: new Date().toISOString(), sqlite: [], files: [], missing: [] };

  for (const relParts of SQLITE_CANDIDATES) {
    let copied = false;
    for (const root of searchRoots) {
      const candidate = path.join(root, ...relParts);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const dest = path.join(targetDir, relParts.join("__"));
        const info = await backupSqliteFile(candidate, dest);
        manifest.sqlite.push({ source: candidate, ...info });
        copied = true;
        break;
      }
    }
    if (!copied) manifest.missing.push(relParts.join("/"));
  }

  for (const relParts of EXTRA_FILES) {
    let copied = false;
    for (const root of searchRoots) {
      const candidate = path.join(root, ...relParts);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const dest = path.join(targetDir, relParts.join("__"));
        fs.copyFileSync(candidate, dest);
        fs.chmodSync(dest, 0o600);
        manifest.files.push({ source: candidate, path: dest, bytes: fs.statSync(dest).size });
        copied = true;
        break;
      }
    }
    if (!copied) manifest.missing.push(relParts.join("/"));
  }

  const manifestPath = path.join(targetDir, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  fs.chmodSync(manifestPath, 0o600);
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const opts = { extraDirs: [path.join(os.homedir(), ".gemini")] };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--source" && args[i + 1]) opts.sourceDir = args[++i];
    else if (args[i] === "--dest" && args[i + 1]) opts.backupRoot = args[++i];
    else if (args[i] === "--label" && args[i + 1]) opts.label = args[++i];
  }
  const manifest = await backupDataDir(opts);
  process.stdout.write(`${JSON.stringify(manifest)}\n`);
}
