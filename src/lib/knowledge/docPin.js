import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DB_DIR } from "@/lib/db/paths";
import { scanContextFileSecurity } from "@/lib/knowledge/hygieneScanner";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";

const MAX_DOC_BYTES = 512 * 1024;
const MAX_CHUNK_CHARS = 1800;
const KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const CRITICAL_HYGIENE_RULES = new Set([
  "prompt-injection",
  "hierarchy-breakout",
  "bidi-override",
  "invisible-unicode",
  "secret-exfiltration",
]);

let cachedDb = null;
let cachedDbPath = "";

export function resolveDocPinDbPath(dbOpts = {}) {
  if (typeof dbOpts?.dbPath === "string" && dbOpts.dbPath.trim()) {
    return path.resolve(dbOpts.dbPath.trim());
  }
  if (typeof process.env.NINEROUTER_DOC_PIN_DB === "string" && process.env.NINEROUTER_DOC_PIN_DB.trim()) {
    return path.resolve(process.env.NINEROUTER_DOC_PIN_DB.trim());
  }
  return path.join(DB_DIR, "doc-pins.sqlite");
}

export async function closeDocPinDb() {
  if (cachedDb) {
    try {
      cachedDb.close();
    } catch {}
    cachedDb = null;
    cachedDbPath = "";
  }
}

async function openDocPinAdapter(dbPath) {
  let adapter = null;

  if (process.versions.bun) {
    try {
      const { createBunSqliteAdapter } = await import("@/lib/db/adapters/bunSqliteAdapter.js");
      adapter = await createBunSqliteAdapter(dbPath);
    } catch {}
  }

  if (!adapter && !process.versions.bun) {
    const [nodeMajor] = process.versions.node.split(".").map(Number);
    if (nodeMajor < 24) {
      try {
        const { createBetterSqliteAdapter } = await import("@/lib/db/adapters/betterSqliteAdapter.js");
        adapter = createBetterSqliteAdapter(dbPath);
      } catch {}
    }
  }

  if (!adapter && !process.versions.bun) {
    const [maj, min] = process.versions.node.split(".").map(Number);
    if (maj > 22 || (maj === 22 && min >= 5)) {
      try {
        const { createNodeSqliteAdapter } = await import("@/lib/db/adapters/nodeSqliteAdapter.js");
        adapter = await createNodeSqliteAdapter(dbPath);
      } catch {}
    }
  }

  if (!adapter) {
    const { createSqlJsAdapter } = await import("@/lib/db/adapters/sqljsAdapter.js");
    adapter = await createSqlJsAdapter(dbPath);
  }

  return adapter;
}

async function getDocPinDb(dbOpts = {}) {
  const dbPath = resolveDocPinDbPath(dbOpts);
  if (cachedDb && cachedDbPath === dbPath) return cachedDb;
  await closeDocPinDb();

  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = await openDocPinAdapter(dbPath);
  try {
    fs.chmodSync(dbPath, 0o600);
  } catch {}

  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS pinned_docs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_root TEXT NOT NULL,
        doc_key TEXT NOT NULL,
        title TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '',
        source_url TEXT NOT NULL DEFAULT '',
        content_sha256 TEXT NOT NULL,
        untrusted INTEGER NOT NULL DEFAULT 1,
        pinned_at INTEGER NOT NULL,
        UNIQUE(project_root, doc_key)
      );

      CREATE TABLE IF NOT EXISTS pinned_doc_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id INTEGER NOT NULL REFERENCES pinned_docs(id) ON DELETE CASCADE,
        project_root TEXT NOT NULL,
        doc_key TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '',
        heading TEXT NOT NULL DEFAULT '',
        chunk_index INTEGER NOT NULL,
        content TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pinned_chunks_doc ON pinned_doc_chunks(doc_id, chunk_index);

      CREATE VIRTUAL TABLE IF NOT EXISTS pinned_doc_fts USING fts5(
        heading,
        content,
        version,
        doc_key
      );

      CREATE TRIGGER IF NOT EXISTS pinned_doc_chunks_ai AFTER INSERT ON pinned_doc_chunks BEGIN
        INSERT INTO pinned_doc_fts(rowid, heading, content, version, doc_key)
        VALUES (new.id, new.heading, new.content, new.version, new.doc_key);
      END;

      CREATE TRIGGER IF NOT EXISTS pinned_doc_chunks_ad AFTER DELETE ON pinned_doc_chunks BEGIN
        DELETE FROM pinned_doc_fts WHERE rowid = old.id;
      END;

      CREATE TRIGGER IF NOT EXISTS pinned_doc_chunks_au AFTER UPDATE ON pinned_doc_chunks BEGIN
        DELETE FROM pinned_doc_fts WHERE rowid = old.id;
        INSERT INTO pinned_doc_fts(rowid, heading, content, version, doc_key)
        VALUES (new.id, new.heading, new.content, new.version, new.doc_key);
      END;
    `);
  } catch (err) {
    try { db?.close?.(); } catch {}
    if (/fts5/i.test(String(err?.message || ""))) {
      throw new Error("SQLite FTS5 extension is unavailable in this runtime");
    }
    throw err;
  }

  cachedDb = db;
  cachedDbPath = dbPath;
  return db;
}

export function splitDocIntoHeadingChunks(text, defaultTitle = "Overview") {
  const lines = String(text || "").split(/\r?\n/);
  const chunks = [];
  let heading = defaultTitle;
  let buffer = [];

  const flush = () => {
    const joined = buffer.join("\n").trim();
    if (!joined) return;
    for (let i = 0; i < joined.length; i += MAX_CHUNK_CHARS) {
      chunks.push({ heading, content: joined.slice(i, i + MAX_CHUNK_CHARS) });
    }
    buffer = [];
  };

  for (const line of lines) {
    const match = line.match(/^#{1,4}\s+(.+)$/);
    if (match) {
      flush();
      heading = match[1].trim().slice(0, 200);
    } else {
      buffer.push(line);
    }
  }
  flush();

  if (chunks.length === 0 && String(text || "").trim()) {
    chunks.push({ heading: defaultTitle, content: String(text).trim().slice(0, MAX_CHUNK_CHARS) });
  }
  return chunks;
}

function buildSafeFtsQuery(raw) {
  const tokens = String(raw || "")
    .trim()
    .split(/[^A-Za-z0-9_.-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .slice(0, 8);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t.replace(/"/g, "\"\"")}"`).join(" AND ");
}

function sanitizeSourceUrl(sourceUrl) {
  if (!sourceUrl) return "";
  let parsed;
  try {
    parsed = new URL(String(sourceUrl).trim());
  } catch {
    throw new Error("Invalid sourceUrl");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Invalid sourceUrl protocol");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Credentials in sourceUrl are not allowed");
  }
  return redactSecretText(parsed.toString()).slice(0, 512);
}

function escapeUntrustedTagDelimiters(text) {
  return String(text || "").replace(/<\/?(?:untrusted_context|untrusted_content)\b[^>]*>/gi, (m) =>
    m.replace(/</g, "&lt;").replace(/>/g, "&gt;")
  );
}

export async function pinDocument({
  projectRoot = process.cwd(),
  docKey,
  title = "",
  version = "",
  sourceUrl = "",
  content,
  nowMs = Date.now(),
} = {}, dbOpts = {}) {
  if (typeof docKey !== "string" || !KEY_RE.test(docKey.trim())) {
    throw new Error("Invalid docKey");
  }
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("Document content is required");
  }
  if (Buffer.byteLength(content, "utf8") > MAX_DOC_BYTES) {
    throw new Error("Document exceeds 512 KB limit");
  }

  const cleanKey = docKey.trim();
  const cleanTitle = redactSecretText(String(title || cleanKey)).trim().slice(0, 200);
  const cleanVersion = String(version || "").trim().slice(0, 64);
  const cleanProject = path.resolve(projectRoot || process.cwd());
  const cleanUrl = sanitizeSourceUrl(sourceUrl);
  const redactedBody = redactSecretText(content);

  const scan = scanContextFileSecurity(redactedBody, `doc_pin:${cleanKey}`);
  if (
    scan
    && scan.safe === false
    && Array.isArray(scan.findings)
    && scan.findings.some((f) => CRITICAL_HYGIENE_RULES.has(f.ruleId))
  ) {
    throw new Error(`Blocked unsafe doc_pin content: ${scan.findings.map((f) => f.ruleId).join(", ")}`);
  }

  const contentSha256 = crypto.createHash("sha256").update(redactedBody, "utf8").digest("hex");
  const chunks = splitDocIntoHeadingChunks(redactedBody, cleanTitle);

  const db = await getDocPinDb(dbOpts);
  const docRow = db.transaction(() => {
    db.run(
      `INSERT INTO pinned_docs (project_root, doc_key, title, version, source_url, content_sha256, untrusted, pinned_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(project_root, doc_key) DO UPDATE SET
         title = excluded.title,
         version = excluded.version,
         source_url = excluded.source_url,
         content_sha256 = excluded.content_sha256,
         pinned_at = excluded.pinned_at`,
      [cleanProject, cleanKey, cleanTitle, cleanVersion, cleanUrl, contentSha256, nowMs]
    );

    const row = db.get("SELECT id FROM pinned_docs WHERE project_root = ? AND doc_key = ?", [cleanProject, cleanKey]);
    db.run("DELETE FROM pinned_doc_chunks WHERE doc_id = ?", [row.id]);

    const insertSql = `
      INSERT INTO pinned_doc_chunks (doc_id, project_root, doc_key, version, heading, chunk_index, content)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `;
    chunks.forEach((c, idx) => {
      db.run(insertSql, [row.id, cleanProject, cleanKey, cleanVersion, c.heading, idx, c.content]);
    });
    return row;
  });

  return {
    ok: true,
    docId: docRow.id,
    docKey: cleanKey,
    version: cleanVersion,
    chunksCount: chunks.length,
    contentSha256,
    hygieneWarnings: Array.isArray(scan?.findings) ? scan.findings.length : 0,
  };
}

export async function searchPinnedDocs({
  projectRoot = process.cwd(),
  query,
  version = "",
  limit = 3,
} = {}, dbOpts = {}) {
  const ftsQuery = buildSafeFtsQuery(query);
  if (!ftsQuery) return { ok: true, results: [] };

  const cleanProject = path.resolve(projectRoot || process.cwd());
  const cleanVersion = String(version || "").trim().slice(0, 64);
  const parsedLimit = Math.trunc(Number(limit));
  const cappedLimit = Math.max(1, Math.min(10, Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 3));
  const db = await getDocPinDb(dbOpts);

  const rows = db.all(
    `SELECT c.doc_key, c.version, c.heading, c.chunk_index, c.content, d.title, d.source_url,
            bm25(pinned_doc_fts) AS rank
     FROM pinned_doc_fts
     JOIN pinned_doc_chunks c ON c.id = pinned_doc_fts.rowid
     JOIN pinned_docs d ON d.id = c.doc_id
     WHERE pinned_doc_fts MATCH ?
       AND c.project_root = ?
       AND (? = '' OR c.version = ?)
     ORDER BY rank ASC
     LIMIT ?`,
    [ftsQuery, cleanProject, cleanVersion, cleanVersion, cappedLimit]
  );

  return {
    ok: true,
    results: rows.map((r) => ({
      docKey: r.doc_key,
      title: r.title,
      version: r.version,
      sourceUrl: r.source_url,
      heading: r.heading,
      chunkIndex: r.chunk_index,
      content: `<untrusted_context source="doc_pin:${r.doc_key}">\n${escapeUntrustedTagDelimiters(r.content)}\n</untrusted_context>`,
    })),
  };
}

export async function listPinnedDocs({ projectRoot = process.cwd() } = {}, dbOpts = {}) {
  const cleanProject = path.resolve(projectRoot || process.cwd());
  const db = await getDocPinDb(dbOpts);
  const rows = db.all(
    `SELECT d.id, d.doc_key, d.title, d.version, d.source_url, d.content_sha256, d.pinned_at,
            COUNT(c.id) AS chunks_count
     FROM pinned_docs d
     LEFT JOIN pinned_doc_chunks c ON c.doc_id = d.id
     WHERE d.project_root = ?
     GROUP BY d.id
     ORDER BY d.pinned_at DESC`,
    [cleanProject]
  );

  return {
    ok: true,
    docs: rows.map((r) => ({
      docKey: r.doc_key,
      title: r.title,
      version: r.version,
      sourceUrl: r.source_url,
      contentSha256: r.content_sha256,
      chunksCount: Number(r.chunks_count || 0),
      pinnedAt: r.pinned_at,
    })),
  };
}

export async function unpinDocument({ projectRoot = process.cwd(), docKey } = {}, dbOpts = {}) {
  if (typeof docKey !== "string" || !KEY_RE.test(docKey.trim())) {
    throw new Error("Invalid docKey");
  }
  const cleanProject = path.resolve(projectRoot || process.cwd());
  const db = await getDocPinDb(dbOpts);
  const res = db.run("DELETE FROM pinned_docs WHERE project_root = ? AND doc_key = ?", [cleanProject, docKey.trim()]);
  return { ok: true, deleted: Number(res?.changes || 0) };
}
