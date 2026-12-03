import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { redactSecrets } from "@/lib/knowledge/knowledgeBroker";
import { resolveHarnessPaths } from "@/lib/paths/harnessPaths";

const require = createRequire(import.meta.url);

const MEMORY_CAPS = {
  "MEMORY.md": 2200,
  "USER.md": 1375,
};

const MAX_SNIPPET_CHARS = 300;
const MAX_TOOL_OUTPUT_CHARS = 8192;
const MAX_CLAUDE_FILE_BYTES = 65536;

function makeHttpError(statusCode, message) {
  const err = new Error(message);
  err.status = statusCode;
  err.statusCode = statusCode;
  return err;
}

function estTokensFromText(text) {
  return Math.ceil(Buffer.byteLength(String(text || ""), "utf8") / 4);
}

function clampLimit(limit, fallback = 20) {
  const num = Number(limit);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(1, Math.min(100, Math.floor(num)));
}

function openReadOnlyDb(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  try {
    const { DatabaseSync } = require("node:sqlite");
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

function hasSqliteObject(db, name) {
  if (!db) return false;
  try {
    const row = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table', 'view') AND name = ? LIMIT 1")
      .get(name);
    return Boolean(row?.ok);
  } catch {
    return false;
  }
}

export function sanitizeFtsQuery(rawQuery) {
  const tokens = String(rawQuery || "")
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["\u0000]/g, "").trim())
    .filter(Boolean);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" ");
}

function extractQueryTerms(rawQuery) {
  return String(rawQuery || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/["\u0000]/g, "").trim())
    .filter(Boolean);
}

function escapeLikePattern(term) {
  return String(term || "").replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function normalizeTimestamp(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number" && Number.isFinite(val)) {
    const ms = val < 1e12 ? val * 1000 : val;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const num = Number(val);
  if (Number.isFinite(num) && String(val).trim() !== "") {
    const ms = num < 1e12 ? num * 1000 : num;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(String(val));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function formatSnippet(rawText) {
  const truncated = String(rawText || "").slice(0, MAX_TOOL_OUTPUT_CHARS);
  const redacted = redactSecrets(truncated).replace(/\s+/g, " ").trim();
  if (redacted.length <= MAX_SNIPPET_CHARS) return redacted;
  return `${redacted.slice(0, MAX_SNIPPET_CHARS - 3)}...`;
}

function scoreFromBm25(rank) {
  const num = Number(rank);
  if (!Number.isFinite(num)) return 1;
  if (num < 0) return Number((-num).toFixed(4));
  return Number((1 / (1 + num)).toFixed(4));
}

function searchHermesStateDb(paths, ftsQuery, limit) {
  const dbPath = path.join(paths.hermesRoot, "state.db");
  const db = openReadOnlyDb(dbPath);
  if (!db) return [];

  const hits = [];
  try {
    if (!hasSqliteObject(db, "messages_fts")) return [];
    const hasMessages = hasSqliteObject(db, "messages");
    const hasSessions = hasSqliteObject(db, "sessions");

    if (hasMessages && hasSessions) {
      const rows = db
        .prepare(
          `SELECT
             m.id AS msg_id,
             m.session_id AS session_id,
             m.role AS role,
             m.content AS content,
             m.tool_name AS tool_name,
             m.timestamp AS ts,
             s.title AS session_title,
             bm25(messages_fts) AS rank
           FROM messages_fts
           JOIN messages m ON m.id = messages_fts.rowid
           LEFT JOIN sessions s ON s.id = m.session_id
           WHERE messages_fts MATCH ?
           ORDER BY rank
           LIMIT ?`
        )
        .all(ftsQuery, limit);

      for (const r of rows) {
        const raw = r.role === "tool"
          ? String(r.content || "").slice(0, MAX_TOOL_OUTPUT_CHARS)
          : String(r.content || "");
        const fallbackTitle = r.tool_name
          ? `Hermes tool ${r.tool_name}`
          : `Hermes session ${String(r.session_id || r.msg_id).slice(0, 12)}`;
        hits.push({
          harness: "hermes",
          source: `state.db:session:${r.session_id || r.msg_id}`,
          title: redactSecrets(String(r.session_title || fallbackTitle)).slice(0, 120),
          snippet: formatSnippet(raw),
          ts: normalizeTimestamp(r.ts),
          score: scoreFromBm25(r.rank),
        });
      }
    } else if (hasMessages) {
      const rows = db
        .prepare(
          `SELECT
             m.id AS msg_id,
             m.session_id AS session_id,
             m.role AS role,
             m.content AS content,
             m.tool_name AS tool_name,
             m.timestamp AS ts,
             bm25(messages_fts) AS rank
           FROM messages_fts
           JOIN messages m ON m.id = messages_fts.rowid
           WHERE messages_fts MATCH ?
           ORDER BY rank
           LIMIT ?`
        )
        .all(ftsQuery, limit);

      for (const r of rows) {
        const raw = r.role === "tool"
          ? String(r.content || "").slice(0, MAX_TOOL_OUTPUT_CHARS)
          : String(r.content || "");
        hits.push({
          harness: "hermes",
          source: `state.db:session:${r.session_id || r.msg_id}`,
          title: redactSecrets(String(r.tool_name || `Hermes message #${r.msg_id}`)).slice(0, 120),
          snippet: formatSnippet(raw),
          ts: normalizeTimestamp(r.ts),
          score: scoreFromBm25(r.rank),
        });
      }
    } else {
      const rows = db
        .prepare(
          `SELECT rowid AS id, content, bm25(messages_fts) AS rank
           FROM messages_fts
           WHERE messages_fts MATCH ?
           ORDER BY rank
           LIMIT ?`
        )
        .all(ftsQuery, limit);

      for (const r of rows) {
        hits.push({
          harness: "hermes",
          source: `state.db:messages_fts:${r.id}`,
          title: `Hermes message #${r.id}`,
          snippet: formatSnippet(r.content || ""),
          ts: null,
          score: scoreFromBm25(r.rank),
        });
      }
    }
  } catch {
    return [];
  } finally {
    try {
      db.close();
    } catch {}
  }
  return hits;
}

function searchAntigravityDb(paths, ftsQuery, terms, limit) {
  const db = openReadOnlyDb(paths.antigravityDbPath);
  if (!db) return [];

  const hits = [];
  try {
    if (hasSqliteObject(db, "observations")) {
      if (hasSqliteObject(db, "observations_fts")) {
        try {
          const rows = db
            .prepare(
              `SELECT
                 o.id AS id,
                 o.title AS title,
                 o.subtitle AS subtitle,
                 o.narrative AS narrative,
                 o.created_at AS created_at,
                 bm25(observations_fts) AS rank
               FROM observations_fts
               JOIN observations o ON o.id = observations_fts.observation_id
               WHERE observations_fts MATCH ?
               ORDER BY rank
               LIMIT ?`
            )
            .all(ftsQuery, limit);

          for (const r of rows) {
            hits.push({
              harness: "antigravity",
              source: `antigravity.db:observations:${r.id}`,
              title: redactSecrets(String(r.title || `Observation #${r.id}`)).slice(0, 120),
              snippet: formatSnippet(r.narrative || r.subtitle || r.title || ""),
              ts: normalizeTimestamp(r.created_at),
              score: scoreFromBm25(r.rank),
            });
          }
        } catch {}
      } else if (terms.length > 0) {
        const clauses = terms.map(
          () => "lower(coalesce(title,'') || ' ' || coalesce(subtitle,'') || ' ' || coalesce(narrative,'')) LIKE ? ESCAPE '\\'"
        );
        const params = terms.map((t) => `%${escapeLikePattern(t)}%`);
        const rows = db
          .prepare(
            `SELECT id, title, subtitle, narrative, created_at
             FROM observations
             WHERE ${clauses.join(" AND ")}
             ORDER BY created_at DESC
             LIMIT ?`
          )
          .all(...params, limit);

        for (const r of rows) {
          hits.push({
            harness: "antigravity",
            source: `antigravity.db:observations:${r.id}`,
            title: redactSecrets(String(r.title || `Observation #${r.id}`)).slice(0, 120),
            snippet: formatSnippet(r.narrative || r.subtitle || r.title || ""),
            ts: normalizeTimestamp(r.created_at),
            score: 1,
          });
        }
      }
    }

    if (hasSqliteObject(db, "session_summaries") && terms.length > 0) {
      if (hasSqliteObject(db, "session_summaries_fts")) {
        try {
          const rows = db
            .prepare(
              `SELECT
                 s.id AS id,
                 s.request AS request,
                 s.learned AS learned,
                 s.completed AS completed,
                 s.created_at AS created_at,
                 bm25(session_summaries_fts) AS rank
               FROM session_summaries_fts
               JOIN session_summaries s ON s.id = session_summaries_fts.rowid
               WHERE session_summaries_fts MATCH ?
               ORDER BY rank
               LIMIT ?`
            )
            .all(ftsQuery, limit);

          for (const r of rows) {
            hits.push({
              harness: "antigravity",
              source: `antigravity.db:session_summaries:${r.id}`,
              title: redactSecrets(String(r.request || `Session summary #${r.id}`)).slice(0, 120),
              snippet: formatSnippet(`${r.learned || ""} ${r.completed || ""} ${r.request || ""}`),
              ts: normalizeTimestamp(r.created_at),
              score: scoreFromBm25(r.rank),
            });
          }
        } catch {}
      } else {
        const clauses = terms.map(
          () =>
            "lower(coalesce(request,'') || ' ' || coalesce(investigated,'') || ' ' || coalesce(learned,'') || ' ' || coalesce(completed,'')) LIKE ? ESCAPE '\\'"
        );
        const params = terms.map((t) => `%${escapeLikePattern(t)}%`);
        const rows = db
          .prepare(
            `SELECT id, request, investigated, learned, completed, created_at
             FROM session_summaries
             WHERE ${clauses.join(" AND ")}
             ORDER BY created_at DESC
             LIMIT ?`
          )
          .all(...params, limit);

        for (const r of rows) {
          hits.push({
            harness: "antigravity",
            source: `antigravity.db:session_summaries:${r.id}`,
            title: redactSecrets(String(r.request || `Session summary #${r.id}`)).slice(0, 120),
            snippet: formatSnippet(`${r.learned || ""} ${r.completed || ""} ${r.investigated || ""}`),
            ts: normalizeTimestamp(r.created_at),
            score: 0.9,
          });
        }
      }
    }
  } catch {
    return [];
  } finally {
    try {
      db.close();
    } catch {}
  }
  return hits;
}

function extractMarkdownTitle(content, fallback) {
  const match = String(content || "").match(/^#\s+(.+)$/m);
  return (match ? match[1].trim() : fallback).slice(0, 120);
}

function buildContextSnippet(text, terms) {
  const lower = text.toLowerCase();
  let firstIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
      firstIdx = idx;
    }
  }
  if (firstIdx === -1) return formatSnippet(text);
  const start = Math.max(0, firstIdx - 80);
  const slice = text.slice(start, start + MAX_SNIPPET_CHARS + 120);
  return formatSnippet(slice);
}

function searchClaudeProjectMemories(paths, terms, limit) {
  const projectsDir = path.join(paths.claudeRoot, "projects");
  if (!fs.existsSync(projectsDir) || terms.length === 0) return [];

  let projectEntries;
  try {
    projectEntries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const hits = [];
  for (const entry of projectEntries) {
    if (!entry.isDirectory()) continue;
    const memoryDir = path.join(projectsDir, entry.name, "memory");
    if (!fs.existsSync(memoryDir)) continue;

    let files;
    try {
      files = fs.readdirSync(memoryDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".md")) continue;
      const fullPath = path.join(memoryDir, f.name);
      try {
        const st = fs.statSync(fullPath);
        const raw = fs.readFileSync(fullPath, "utf8").slice(0, MAX_CLAUDE_FILE_BYTES);
        const lower = raw.toLowerCase();
        let matchedTerms = 0;
        let totalOccurrences = 0;
        for (const term of terms) {
          let pos = 0;
          let termHits = 0;
          while ((pos = lower.indexOf(term, pos)) !== -1) {
            termHits += 1;
            pos += term.length;
          }
          if (termHits > 0) {
            matchedTerms += 1;
            totalOccurrences += termHits;
          }
        }
        if (matchedTerms === 0) continue;
        const score = Number((matchedTerms * 2 + Math.min(totalOccurrences, 20) * 0.1).toFixed(4));
        hits.push({
          harness: "claude",
          source: fullPath,
          title: redactSecrets(extractMarkdownTitle(raw, `${entry.name}/${f.name}`)),
          snippet: buildContextSnippet(raw, terms),
          ts: st.mtime.toISOString(),
          score,
        });
      } catch {}
    }
  }

  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit);
}

export function searchCrossHarnessSessions(
  { query = "", harness = "all", limit = 20 } = {},
  env = process.env
) {
  const normHarness = String(harness || "all").trim().toLowerCase() || "all";
  const clampedLimit = clampLimit(limit, 20);
  const ftsQuery = sanitizeFtsQuery(query);
  const terms = extractQueryTerms(query);

  if (!ftsQuery || terms.length === 0) {
    return {
      query: String(query || "").trim(),
      harness: normHarness,
      limit: clampedLimit,
      total: 0,
      hits: [],
    };
  }

  const paths = resolveHarnessPaths(env);
  const allHits = [];

  if (normHarness === "all" || normHarness === "hermes") {
    allHits.push(...searchHermesStateDb(paths, ftsQuery, clampedLimit));
  }
  if (normHarness === "all" || normHarness === "antigravity" || normHarness === "gemini") {
    allHits.push(...searchAntigravityDb(paths, ftsQuery, terms, clampedLimit));
  }
  if (normHarness === "all" || normHarness === "claude") {
    allHits.push(...searchClaudeProjectMemories(paths, terms, clampedLimit));
  }

  allHits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ta = a.ts ? Date.parse(a.ts) : 0;
    const tb = b.ts ? Date.parse(b.ts) : 0;
    return tb - ta;
  });

  const hits = allHits.slice(0, clampedLimit);
  return {
    query: String(query || "").trim(),
    harness: normHarness,
    limit: clampedLimit,
    total: hits.length,
    hits,
  };
}

function readBoundedMemoryFile(filePath, target, cap) {
  let exists = false;
  let raw = "";
  try {
    if (fs.existsSync(filePath)) {
      exists = true;
      raw = fs.readFileSync(filePath, "utf8");
    }
  } catch {}
  const chars = raw.length;
  const entries = raw
    .split("§")
    .map((s) => redactSecrets(s.trim()))
    .filter(Boolean);
  return {
    target,
    path: filePath,
    exists,
    chars,
    cap,
    remainingChars: Math.max(0, cap - chars),
    overCap: chars > cap,
    estTokens: estTokensFromText(raw),
    entries,
    content: redactSecrets(raw),
  };
}

export function getBoundedMemorySnapshot(env = process.env) {
  const paths = resolveHarnessPaths(env);
  const hermesMemoriesDir = path.join(paths.hermesRoot, "memories");
  const memory = readBoundedMemoryFile(
    path.join(hermesMemoriesDir, "MEMORY.md"),
    "MEMORY.md",
    MEMORY_CAPS["MEMORY.md"]
  );
  const user = readBoundedMemoryFile(
    path.join(hermesMemoriesDir, "USER.md"),
    "USER.md",
    MEMORY_CAPS["USER.md"]
  );
  return {
    hermesMemoriesDir,
    files: {
      memory,
      user,
    },
    totalChars: memory.chars + user.chars,
    totalCap: MEMORY_CAPS["MEMORY.md"] + MEMORY_CAPS["USER.md"],
    totalEstTokens: memory.estTokens + user.estTokens,
  };
}

function normalizeMemoryTarget(target) {
  const norm = String(target || "").trim().toLowerCase();
  if (norm === "memory" || norm === "memory.md") return "MEMORY.md";
  if (norm === "user" || norm === "user.md") return "USER.md";
  throw makeHttpError(400, "Invalid target: must be MEMORY.md or USER.md");
}

function normalizeMemoryOperation(operation) {
  const norm = String(operation || "").trim().toLowerCase();
  if (norm === "add" || norm === "replace" || norm === "remove") return norm;
  throw makeHttpError(400, "Invalid operation: must be add, replace, or remove");
}

function writeTextAtomic0600(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  fs.writeFileSync(tmpPath, text, { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
}

function writeJsonAtomic0600(filePath, data) {
  writeTextAtomic0600(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function applyBoundedMemoryOperation({ target, operation, content = "", oldSubstring = "" }, current = "") {
  const normalizedTarget = normalizeMemoryTarget(target);
  const normalizedOp = normalizeMemoryOperation(operation);
  const cap = MEMORY_CAPS[normalizedTarget];
  const cleanContent = redactSecrets(String(content || "")).trim();
  const cleanOld = String(oldSubstring || "").trim();
  let projected = current;

  if (normalizedOp === "add") {
    if (!cleanContent) {
      throw makeHttpError(400, "content is required for add operation");
    }
    projected = current.trim() ? `${current.trimEnd()}\n§\n${cleanContent}` : cleanContent;
  } else if (normalizedOp === "replace") {
    if (!cleanOld) {
      throw makeHttpError(400, "oldSubstring is required for replace operation");
    }
    if (!cleanContent) {
      throw makeHttpError(400, "content is required for replace operation");
    }
    if (!current.includes(cleanOld)) {
      throw makeHttpError(400, "oldSubstring not found in target memory file");
    }
    projected = current.replace(cleanOld, cleanContent);
  } else if (normalizedOp === "remove") {
    const needle = cleanOld || cleanContent;
    if (!needle) {
      throw makeHttpError(400, "oldSubstring or content is required for remove operation");
    }
    if (!current.includes(needle)) {
      throw makeHttpError(400, "target substring not found in target memory file");
    }
    projected = current.replace(needle, "").replace(/\n*§\s*§\n*/g, "\n§\n").trim();
  }

  const safeProjected = redactSecrets(projected);
  if (safeProjected.length > cap) {
    throw makeHttpError(
      422,
      `Projected ${normalizedTarget} length (${safeProjected.length}) exceeds cap (${cap})`
    );
  }

  return {
    normalizedTarget,
    normalizedOp,
    cap,
    cleanContent,
    cleanOld,
    projected: safeProjected,
  };
}

function readPendingProposals(pendingPath) {
  try {
    if (!fs.existsSync(pendingPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function listPendingMemory(env = process.env) {
  const paths = resolveHarnessPaths(env);
  const pendingPath = path.join(paths.routerDataDir, "memory-pending.json");
  const proposals = readPendingProposals(pendingPath);
  return {
    pendingPath,
    count: proposals.length,
    proposals,
  };
}

export function proposeBoundedMemoryWrite(
  { target, operation, content = "", oldSubstring = "" } = {},
  env = process.env
) {
  const normalizedTarget = normalizeMemoryTarget(target);
  const paths = resolveHarnessPaths(env);
  const targetPath = path.join(paths.hermesRoot, "memories", normalizedTarget);
  let current = "";
  try {
    if (fs.existsSync(targetPath)) {
      current = fs.readFileSync(targetPath, "utf8");
    }
  } catch {}

  const applied = applyBoundedMemoryOperation({ target: normalizedTarget, operation, content, oldSubstring }, current);
  const pendingPath = path.join(paths.routerDataDir, "memory-pending.json");
  const proposals = readPendingProposals(pendingPath);
  const proposal = {
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    status: "pending",
    target: applied.normalizedTarget,
    operation: applied.normalizedOp,
    content: applied.normalizedOp === "remove" ? "" : applied.cleanContent,
    oldSubstring: applied.cleanOld,
    currentChars: current.length,
    projectedChars: applied.projected.length,
    cap: applied.cap,
  };
  proposals.push(proposal);
  writeJsonAtomic0600(pendingPath, proposals);

  return {
    ok: true,
    pendingPath,
    pendingCount: proposals.length,
    proposal,
  };
}

export function approvePendingMemory(proposalId, env = process.env) {
  const id = String(proposalId || "").trim();
  if (!id) {
    throw makeHttpError(400, "proposalId is required");
  }

  const paths = resolveHarnessPaths(env);
  const pendingPath = path.join(paths.routerDataDir, "memory-pending.json");
  const proposals = readPendingProposals(pendingPath);
  const idx = proposals.findIndex((p) => p && String(p.id) === id);
  if (idx === -1) {
    throw makeHttpError(404, `Pending memory proposal not found: ${id}`);
  }

  const proposal = proposals[idx];
  const normalizedTarget = normalizeMemoryTarget(proposal.target);
  const targetPath = path.join(paths.hermesRoot, "memories", normalizedTarget);
  let current = "";
  try {
    if (fs.existsSync(targetPath)) {
      current = fs.readFileSync(targetPath, "utf8");
    }
  } catch {}

  const applied = applyBoundedMemoryOperation(
    {
      target: normalizedTarget,
      operation: proposal.operation,
      content: proposal.content || "",
      oldSubstring: proposal.oldSubstring || "",
    },
    current
  );

  writeTextAtomic0600(targetPath, applied.projected);
  proposals.splice(idx, 1);
  writeJsonAtomic0600(pendingPath, proposals);

  return {
    ok: true,
    action: "approved",
    proposalId: proposal.id,
    target: applied.normalizedTarget,
    targetPath,
    chars: applied.projected.length,
    cap: applied.cap,
    pendingCount: proposals.length,
    approvedAt: new Date().toISOString(),
  };
}

export function rejectPendingMemory(proposalId, { reason = "" } = {}, env = process.env) {
  const id = String(proposalId || "").trim();
  if (!id) {
    throw makeHttpError(400, "proposalId is required");
  }

  const paths = resolveHarnessPaths(env);
  const pendingPath = path.join(paths.routerDataDir, "memory-pending.json");
  const proposals = readPendingProposals(pendingPath);
  const idx = proposals.findIndex((p) => p && String(p.id) === id);
  if (idx === -1) {
    throw makeHttpError(404, `Pending memory proposal not found: ${id}`);
  }

  const [removed] = proposals.splice(idx, 1);
  writeJsonAtomic0600(pendingPath, proposals);

  return {
    ok: true,
    action: "rejected",
    proposalId: removed.id,
    target: removed.target,
    reason: redactSecrets(String(reason || "")).trim().slice(0, 512),
    rejectedAt: new Date().toISOString(),
    pendingCount: proposals.length,
  };
}
