import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { resolveBoardDbPath } from "@/lib/agents/agentBoard.js";
import { resolveShadowBackupRoot } from "@/lib/agents/shadowBackup.js";
import { redactSecrets } from "@/lib/knowledge/knowledgeBroker.js";
import { resolveHarnessPaths } from "@/lib/paths/harnessPaths.js";
import { extractCausalEnvelope } from "open-sse/utils/sessionManager.js";

const require = createRequire(import.meta.url);
const MAX_LEDGER_FILE_BYTES = 16 * 1024 * 1024;
let cachedSqlJs = null;
let sqlJsLoadStarted = false;

function primeSqlJsCache() {
  if (sqlJsLoadStarted) return;
  sqlJsLoadStarted = true;
  import("sql.js")
    .then((mod) => {
      const init = mod?.default || mod;
      return typeof init === "function" ? init() : null;
    })
    .then((lib) => {
      if (lib) cachedSqlJs = lib;
    })
    .catch(() => {});
}

function readFileSafeWithLimits(filePath, maxBytes = MAX_LEDGER_FILE_BYTES) {
  if (!filePath) return null;
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function openReadOnlySqlite(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  try {
    const { DatabaseSync } = require("node:sqlite");
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {}
  const nodeMajor = Number(String(process.versions.node || "0").split(".")[0]);
  if (nodeMajor < 24) {
    try {
      const BetterSqlite3 = require("better-sqlite3");
      return new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
    } catch {}
  }
  primeSqlJsCache();
  if (cachedSqlJs) {
    try {
      const buf = fs.readFileSync(dbPath);
      const db = new cachedSqlJs.Database(buf);
      return {
        prepare(sql) {
          return {
            all(...params) {
              const stmt = db.prepare(sql);
              try {
                if (params.length > 0) stmt.bind(params);
                const rows = [];
                while (stmt.step()) rows.push(stmt.getAsObject());
                return rows;
              } finally {
                stmt.free();
              }
            },
          };
        },
        close() {
          db.close();
        },
      };
    } catch {}
  }
  return null;
}

function buildCausalWhere(filter = {}, { hasSession = true, hasTrace = false, hasParent = false } = {}) {
  const clauses = [];
  const params = [];
  if (filter.sessionId && hasSession) {
    clauses.push("session_id = ?");
    params.push(filter.sessionId);
  }
  const ids = [...new Set([filter.traceId, filter.causalParentId].filter(Boolean))];
  if (ids.length > 0 && (hasTrace || hasParent)) {
    const ph = ids.map(() => "?").join(", ");
    const orParts = [];
    if (hasTrace) {
      orParts.push(`trace_id IN (${ph})`);
      params.push(...ids);
    }
    if (hasParent) {
      orParts.push(`causal_parent_id IN (${ph})`);
      params.push(...ids);
    }
    clauses.push(`(${orParts.join(" OR ")})`);
  }
  return {
    whereSql: clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "",
    limitSql: clauses.length > 0 ? "" : " LIMIT 2000",
    params,
  };
}

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function toIsoTimestamp(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return new Date(raw).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0 && /^\d+$/.test(raw.trim())) {
      return new Date(num).toISOString();
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date(0).toISOString();
}

function makeNormalizedEvent({
  store,
  kind,
  timestamp,
  causal = {},
  model = null,
  provider = null,
  costUsd = 0,
  tokensSaved = 0,
  detail = {},
}) {
  const env = extractCausalEnvelope(causal);
  return {
    store,
    kind,
    timestamp: toIsoTimestamp(timestamp),
    session_id: env.session_id,
    trace_id: env.trace_id,
    turn_seq: env.turn_seq,
    causal_parent_id: env.causal_parent_id,
    model: model ? redactSecrets(String(model)) : null,
    provider: provider ? redactSecrets(String(provider)) : null,
    costUsd: Number.isFinite(Number(costUsd)) ? Number(costUsd) : 0,
    tokensSaved: Number.isFinite(Number(tokensSaved)) ? Number(tokensSaved) : 0,
    detail,
  };
}

function readDataSqliteStore(env, events, missingStores, filter = {}) {
  const dataDir = env.DATA_DIR
    ? path.resolve(String(env.DATA_DIR))
    : path.join(env.HOME || os.homedir(), ".9router");
  const dbPath = path.join(dataDir, "db", "data.sqlite");
  const db = openReadOnlySqlite(dbPath);
  if (!db) {
    missingStores.push("data.sqlite");
    return;
  }
  try {
    try {
      const uhCols = new Set(db.prepare("PRAGMA table_info(usageHistory)").all().map((c) => c.name));
      if (uhCols.size > 0) {
        const hasCausal = uhCols.has("session_id") && uhCols.has("trace_id");
        const { whereSql, limitSql, params } = hasCausal
          ? buildCausalWhere(filter, {
              hasSession: true,
              hasTrace: true,
              hasParent: uhCols.has("causal_parent_id"),
            })
          : { whereSql: "", limitSql: " LIMIT 2000", params: [] };
        const selectSql = hasCausal
          ? `SELECT timestamp, provider, model, connectionId, endpoint, promptTokens, completionTokens, cost, status, meta, session_id, trace_id, turn_seq, causal_parent_id FROM usageHistory${whereSql} ORDER BY id DESC${limitSql}`
          : `SELECT timestamp, provider, model, connectionId, endpoint, promptTokens, completionTokens, cost, status, meta FROM usageHistory ORDER BY id DESC LIMIT 2000`;
        const rows = db.prepare(selectSql).all(...params);
        for (const r of rows) {
          const meta = safeJsonParse(r.meta, {}) || {};
          events.push(
            makeNormalizedEvent({
              store: "usageHistory",
              kind: "usage",
              timestamp: r.timestamp,
              causal: {
                session_id: r.session_id ?? meta.session_id ?? meta.sessionId ?? null,
                trace_id: r.trace_id ?? meta.trace_id ?? meta.traceId ?? null,
                turn_seq: r.turn_seq ?? meta.turn_seq ?? meta.turnSeq ?? null,
                causal_parent_id: r.causal_parent_id ?? meta.causal_parent_id ?? meta.causalParentId ?? null,
              },
              model: r.model,
              provider: r.provider,
              costUsd: Number(r.cost || 0),
              tokensSaved: Number(meta.tokensSaved || 0),
              detail: {
                endpoint: r.endpoint || null,
                status: r.status || "ok",
                promptTokens: Number(r.promptTokens || 0),
                completionTokens: Number(r.completionTokens || 0),
              },
            })
          );
        }
      }
    } catch {}

    try {
      const rdCols = new Set(db.prepare("PRAGMA table_info(requestDetails)").all().map((c) => c.name));
      if (rdCols.size > 0) {
        const hasCausal = rdCols.has("session_id") && rdCols.has("trace_id");
        const { whereSql, limitSql, params } = hasCausal
          ? buildCausalWhere(filter, {
              hasSession: true,
              hasTrace: true,
              hasParent: rdCols.has("causal_parent_id"),
            })
          : { whereSql: "", limitSql: " LIMIT 2000", params: [] };
        const selectSql = hasCausal
          ? `SELECT id, timestamp, provider, model, status, data, session_id, trace_id, turn_seq, causal_parent_id FROM requestDetails${whereSql} ORDER BY timestamp DESC${limitSql}`
          : `SELECT id, timestamp, provider, model, status, data FROM requestDetails ORDER BY timestamp DESC LIMIT 2000`;
        const rows = db.prepare(selectSql).all(...params);
        for (const r of rows) {
          const parsed = safeJsonParse(r.data, {}) || {};
          const chronos = parsed.chronos && typeof parsed.chronos === "object" ? parsed.chronos : {};
          events.push(
            makeNormalizedEvent({
              store: "requestDetails",
              kind: "request_detail",
              timestamp: r.timestamp || parsed.timestamp,
              causal: {
                session_id: r.session_id ?? chronos.sessionId ?? chronos.session_id ?? null,
                trace_id: r.trace_id ?? chronos.traceId ?? chronos.trace_id ?? null,
                turn_seq: r.turn_seq ?? chronos.turnSeq ?? chronos.turn_seq ?? null,
                causal_parent_id: r.causal_parent_id ?? chronos.causalParentId ?? chronos.causal_parent_id ?? null,
              },
              model: r.model || parsed.model,
              provider: r.provider || parsed.provider,
              costUsd: Number(parsed.cost || 0),
              tokensSaved: Number(parsed.pxpipe?.tokensSaved ?? parsed.tokensSaved ?? 0),
              detail: {
                id: r.id,
                status: r.status || parsed.status || null,
                client: parsed.client || null,
                tokens: parsed.tokens || {},
              },
            })
          );
        }
      }
    } catch {}
  } finally {
    try { db.close(); } catch {}
  }
}

function readAgentBoardStore(env, events, missingStores, filter = {}) {
  const dbPath = resolveBoardDbPath({ env });
  const db = openReadOnlySqlite(dbPath);
  if (!db) {
    missingStores.push("agent-board.db");
    return;
  }
  try {
    try {
      const feCols = new Set(db.prepare("PRAGMA table_info(file_events)").all().map((c) => c.name));
      if (feCols.size > 0) {
        const hasCausalParent = feCols.has("causal_parent_id");
        const hasTrace = feCols.has("trace_id") && feCols.has("turn_seq");
        const { whereSql, limitSql, params } = buildCausalWhere(filter, {
          hasSession: feCols.has("session_id"),
          hasTrace: feCols.has("trace_id"),
          hasParent: hasCausalParent,
        });
        const sql = `SELECT session_id, path, op, tool, origin, event_type, ts, sha_before, sha_after, lines_changed${hasTrace ? ", turn_seq, trace_id" : ""}${hasCausalParent ? ", causal_parent_id" : ""} FROM file_events${whereSql} ORDER BY ts DESC${limitSql}`;
        const rows = db.prepare(sql).all(...params);
        for (const r of rows) {
          events.push(
            makeNormalizedEvent({
              store: "agentBoard.file_events",
              kind: r.event_type === "read_pin_stale" ? "read_pin_stale" : `file_${r.op || "op"}`,
              timestamp: Number(r.ts),
              causal: {
                session_id: r.session_id,
                trace_id: r.trace_id ?? null,
                turn_seq: r.turn_seq ?? null,
                causal_parent_id: r.causal_parent_id ?? null,
              },
              detail: {
                path: r.path ? redactSecrets(String(r.path)) : null,
                op: r.op || null,
                tool: r.tool || null,
                origin: r.origin || null,
                sha_before: r.sha_before || null,
                sha_after: r.sha_after || null,
                lines_changed: Number(r.lines_changed || 0),
              },
            })
          );
        }
      }
    } catch {}

    try {
      const aeCols = new Set(db.prepare("PRAGMA table_info(audit_events)").all().map((c) => c.name));
      if (aeCols.size > 0) {
        const hasCausal = aeCols.has("trace_id") && aeCols.has("turn_seq") && aeCols.has("causal_parent_id");
        const { whereSql, limitSql, params } = buildCausalWhere(filter, {
          hasSession: aeCols.has("session_id"),
          hasTrace: aeCols.has("trace_id"),
          hasParent: aeCols.has("causal_parent_id"),
        });
        const sql = `SELECT action, actor, session_id, project_root, details_json, ts${hasCausal ? ", trace_id, turn_seq, causal_parent_id" : ""} FROM audit_events${whereSql} ORDER BY ts DESC${limitSql}`;
        const rows = db.prepare(sql).all(...params);
        for (const r of rows) {
          const details = safeJsonParse(r.details_json, {}) || {};
          events.push(
            makeNormalizedEvent({
              store: "agentBoard.audit_events",
              kind: `audit_${r.action || "event"}`,
              timestamp: Number(r.ts),
              causal: {
                session_id: r.session_id,
                trace_id: r.trace_id ?? details.traceId ?? details.trace_id ?? null,
                turn_seq: r.turn_seq ?? details.turnSeq ?? details.turn_seq ?? null,
                causal_parent_id: r.causal_parent_id ?? details.causalParentId ?? details.causal_parent_id ?? null,
              },
              detail: {
                action: r.action || null,
                actor: r.actor || null,
                project_root: r.project_root || null,
                ...details,
              },
            })
          );
        }
      }
    } catch {}
  } finally {
    try { db.close(); } catch {}
  }
}

function readPromptVaultStore(env, events, missingStores, filter = {}) {
  const dbPath = env.NINEROUTER_PROMPT_DB_PATH || path.join(env.HOME || os.homedir(), ".9router", "prompt-history.sqlite");
  const db = openReadOnlySqlite(dbPath);
  if (!db) {
    missingStores.push("prompt-history.sqlite");
    return;
  }
  try {
    try {
      const peCols = new Set(db.prepare("PRAGMA table_info(prompt_entries)").all().map((c) => c.name));
      if (peCols.size > 0) {
        const hasCausal = peCols.has("trace_id") && peCols.has("causal_parent_id");
        const { whereSql, limitSql, params } = buildCausalWhere(filter, {
          hasSession: peCols.has("session_id"),
          hasTrace: peCols.has("trace_id"),
          hasParent: peCols.has("causal_parent_id"),
        });
        const sql = `SELECT session_id, seq, created_at, client, model, char_len, redacted${hasCausal ? ", trace_id, causal_parent_id" : ""} FROM prompt_entries${whereSql} ORDER BY created_at DESC${limitSql}`;
        const rows = db.prepare(sql).all(...params);
        for (const r of rows) {
          events.push(
            makeNormalizedEvent({
              store: "promptVault.prompt_entries",
              kind: "prompt_entry",
              timestamp: Number(r.created_at),
              causal: {
                session_id: r.session_id,
                trace_id: r.trace_id ?? null,
                turn_seq: Number.isInteger(r.seq) ? r.seq : null,
                causal_parent_id: r.causal_parent_id ?? null,
              },
              model: r.model || null,
              detail: {
                seq: Number(r.seq),
                client: r.client || null,
                char_len: Number(r.char_len || 0),
                redacted: Boolean(r.redacted),
              },
            })
          );
        }
      }
    } catch {}

    try {
      const ctCols = new Set(db.prepare("PRAGMA table_info(chronos_traces)").all().map((c) => c.name));
      if (ctCols.size > 0) {
        const hasCausalParent = ctCols.has("causal_parent_id");
        const { whereSql, limitSql, params } = buildCausalWhere(filter, {
          hasSession: ctCols.has("session_id"),
          hasTrace: ctCols.has("trace_id"),
          hasParent: hasCausalParent,
        });
        const sql = `SELECT trace_id, session_id, turn_seq, turn_entry_id, turn_known, client, model, is_retry, created_at${hasCausalParent ? ", causal_parent_id" : ""} FROM chronos_traces${whereSql} ORDER BY created_at DESC${limitSql}`;
        const rows = db.prepare(sql).all(...params);
        for (const r of rows) {
          events.push(
            makeNormalizedEvent({
              store: "promptVault.chronos_traces",
              kind: "chronos_trace",
              timestamp: Number(r.created_at),
              causal: {
                session_id: r.session_id,
                trace_id: r.trace_id,
                turn_seq: r.turn_seq ?? null,
                causal_parent_id: r.causal_parent_id ?? null,
              },
              model: r.model || null,
              detail: {
                client: r.client || null,
                turn_entry_id: r.turn_entry_id ?? null,
                turn_known: Boolean(r.turn_known),
                is_retry: Boolean(r.is_retry),
              },
            })
          );
        }
      }
    } catch {}
  } finally {
    try { db.close(); } catch {}
  }
}

function readShadowBackupStore(env, events, missingStores) {
  const rootDir = resolveShadowBackupRoot(env);
  try {
    const rootStat = fs.lstatSync(rootDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      missingStores.push("shadow-backup");
      return;
    }
  } catch {
    missingStores.push("shadow-backup");
    return;
  }
  const reserved = new Set(["objects", "journals"]);
  try {
    const dateDirs = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const d of dateDirs) {
      if (d.isSymbolicLink() || !d.isDirectory() || reserved.has(d.name)) continue;
      const datePath = path.join(rootDir, d.name);
      const idDirs = fs.readdirSync(datePath, { withFileTypes: true });
      for (const entry of idDirs) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const manifestPath = path.join(datePath, entry.name, "manifest.json");
        const raw = readFileSafeWithLimits(manifestPath);
        if (raw === null) continue;
        const manifest = safeJsonParse(raw, null);
        if (!manifest || typeof manifest !== "object") continue;
        const files = Array.isArray(manifest.files)
          ? manifest.files.map((f) => ({
              originalPath: f?.originalPath ? redactSecrets(String(f.originalPath)) : null,
              sha256: f?.sha256 || null,
            }))
          : [];
        events.push(
          makeNormalizedEvent({
            store: "shadowBackup",
            kind: "shadow_backup",
            timestamp: manifest.createdAt,
            causal: manifest.causalEnvelope || {},
            detail: {
              backupId: manifest.id || entry.name,
              date: manifest.date || d.name,
              files,
            },
          })
        );
      }
    }
  } catch {}
}

function readCuratorLedgerStore(env, events, missingStores) {
  const { homeDir } = resolveHarnessPaths(env);
  const ledgerPath = path.join(homeDir, ".9router", "curator-ledger.jsonl");
  if (!fs.existsSync(ledgerPath)) {
    missingStores.push("curator-ledger.jsonl");
    return;
  }
  const raw = readFileSafeWithLimits(ledgerPath);
  if (raw === null) return;
  try {
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const entry = safeJsonParse(trimmed, null);
      if (!entry || typeof entry !== "object") continue;
      events.push(
        makeNormalizedEvent({
          store: "curator",
          kind: `curator_${entry.action || "op"}`,
          timestamp: entry.ts,
          causal: entry,
          detail: {
            opId: entry.opId || null,
            action: entry.action || null,
            assetId: entry.assetId || null,
            reason: entry.reason || null,
            srcPath: entry.srcPath ? redactSecrets(String(entry.srcPath)) : null,
            archivePath: entry.archivePath ? redactSecrets(String(entry.archivePath)) : null,
            sha256: entry.sha256 || null,
          },
        })
      );
    }
  } catch {}
}

function readChronosEventsStore(env, events, missingStores) {
  const { routerDataDir, homeDir } = resolveHarnessPaths(env);
  const baseDir = env.NINEROUTER_SHADOW_ROOT
    ? path.resolve(String(env.NINEROUTER_SHADOW_ROOT))
    : env.NINEROUTER_DATA_DIR
      ? path.resolve(String(env.NINEROUTER_DATA_DIR))
      : routerDataDir || path.join(homeDir, ".9router");

  const candidates = [
    path.join(baseDir, "chronos-events.jsonl"),
    path.join(baseDir, "events.jsonl"),
  ];
  const existing = candidates.filter((p) => fs.existsSync(p));
  if (existing.length === 0) {
    missingStores.push("chronos-events.jsonl");
    return;
  }

  for (const filePath of existing) {
    const raw = readFileSafeWithLimits(filePath);
    if (raw === null) continue;
    try {
      const lines = raw.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsed = safeJsonParse(trimmed, null);
        if (!parsed || typeof parsed !== "object") continue;
        const targets = Array.isArray(parsed.targets)
          ? parsed.targets.map((t) => redactSecrets(String(t || ""))).filter(Boolean)
          : [];
        events.push(
          makeNormalizedEvent({
            store: "chronosEvents",
            kind: `hook_${String(parsed.op || parsed.kind || "event")}`,
            timestamp: parsed.ts || parsed.timestamp,
            causal: parsed,
            model: parsed.model || null,
            provider: parsed.provider || null,
            costUsd: Number(parsed.costUsd || parsed.cost || 0),
            tokensSaved: Number(parsed.tokensSaved || 0),
            detail: {
              harness: parsed.harness || null,
              tool: parsed.tool ? redactSecrets(String(parsed.tool)) : null,
              op: parsed.op || null,
              path: parsed.path ? redactSecrets(String(parsed.path)) : (targets[0] || null),
              targets,
              commitSha: parsed.commitSha || parsed.commit_sha || null,
            },
          })
        );
      }
    } catch {}
  }
}

function pathMatches(candidate, target) {
  if (!candidate || !target) return false;
  const normCand = String(candidate).replace(/\\/g, "/");
  const normTarget = String(target).replace(/\\/g, "/");
  if (normCand === normTarget) return true;
  try {
    if (path.resolve(normCand) === path.resolve(normTarget)) return true;
  } catch {}
  return normCand.endsWith(`/${normTarget}`);
}

function eventMatchesFilePath(ev, filePath) {
  const d = ev.detail || {};
  if (pathMatches(d.path, filePath)) return true;
  if (pathMatches(d.srcPath, filePath)) return true;
  if (pathMatches(d.archivePath, filePath)) return true;
  if (Array.isArray(d.targets) && d.targets.some((t) => pathMatches(t, filePath))) return true;
  if (Array.isArray(d.files) && d.files.some((f) => pathMatches(f?.originalPath, filePath))) return true;
  return false;
}

function shaMatches(candidate, target) {
  if (!candidate || !target) return false;
  const c = String(candidate).toLowerCase();
  const t = String(target).toLowerCase();
  if (c === t) return true;
  return t.length >= 7 && c.startsWith(t);
}

function eventMatchesCommitSha(ev, commitSha) {
  const d = ev.detail || {};
  return (
    shaMatches(d.commitSha, commitSha) ||
    shaMatches(d.sha, commitSha) ||
    shaMatches(d.sha_before, commitSha) ||
    shaMatches(d.sha_after, commitSha) ||
    shaMatches(d.sha256, commitSha)
  );
}

function computeChainDepth(events) {
  if (events.length === 0) return 0;
  const childrenByParent = new Map();
  const traceIds = new Set();
  for (const ev of events) {
    if (ev.trace_id) traceIds.add(ev.trace_id);
    if (ev.causal_parent_id && ev.trace_id && ev.causal_parent_id !== ev.trace_id) {
      let set = childrenByParent.get(ev.causal_parent_id);
      if (!set) {
        set = new Set();
        childrenByParent.set(ev.causal_parent_id, set);
      }
      set.add(ev.trace_id);
    }
  }
  const memo = new Map();
  const dfs = (tid, visiting) => {
    if (memo.has(tid)) return memo.get(tid);
    if (visiting.has(tid)) return 1;
    visiting.add(tid);
    let maxChild = 0;
    const children = childrenByParent.get(tid);
    if (children) {
      for (const child of children) {
        const d = dfs(child, visiting);
        if (d > maxChild) maxChild = d;
      }
    }
    visiting.delete(tid);
    const depth = 1 + maxChild;
    memo.set(tid, depth);
    return depth;
  };
  let best = 1;
  for (const tid of traceIds) {
    const d = dfs(tid, new Set());
    if (d > best) best = d;
  }
  return best;
}

export function queryUnifiedFlightLedger({
  sessionId,
  traceId,
  causalParentId,
  filePath,
  commitSha,
  limit = 200,
  env = process.env,
} = {}) {
  const normSession = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null;
  const normTrace = typeof traceId === "string" && traceId.trim() ? traceId.trim() : null;
  const normParent = typeof causalParentId === "string" && causalParentId.trim() ? causalParentId.trim() : null;
  const normFile = typeof filePath === "string" && filePath.trim() ? filePath.trim() : null;
  const normCommit = typeof commitSha === "string" && commitSha.trim() ? commitSha.trim() : null;
  const sqlFilter = { sessionId: normSession, traceId: normTrace, causalParentId: normParent };

  const allEvents = [];
  const missingStores = [];

  readDataSqliteStore(env, allEvents, missingStores, sqlFilter);
  readAgentBoardStore(env, allEvents, missingStores, sqlFilter);
  readPromptVaultStore(env, allEvents, missingStores, sqlFilter);
  readShadowBackupStore(env, allEvents, missingStores);
  readCuratorLedgerStore(env, allEvents, missingStores);
  readChronosEventsStore(env, allEvents, missingStores);

  const hasFilter = Boolean(normSession || normTrace || normParent || normFile || normCommit);

  let matchedIndices;
  if (!hasFilter) {
    matchedIndices = allEvents.map((_, idx) => idx);
  } else {
    const seeds = [];
    for (let i = 0; i < allEvents.length; i += 1) {
      const ev = allEvents[i];
      if (normSession && ev.session_id !== normSession) continue;
      if (normTrace && ev.trace_id !== normTrace) continue;
      if (normParent && ev.causal_parent_id !== normParent && ev.trace_id !== normParent) continue;
      if (normFile && !eventMatchesFilePath(ev, normFile)) continue;
      if (normCommit && !eventMatchesCommitSha(ev, normCommit)) continue;
      seeds.push(i);
    }

    if (normTrace || normParent || normFile || normCommit) {
      const byTraceId = new Map();
      const byParentId = new Map();
      for (let i = 0; i < allEvents.length; i += 1) {
        const ev = allEvents[i];
        if (normSession && ev.session_id !== normSession) continue;
        if (ev.trace_id) {
          let list = byTraceId.get(ev.trace_id);
          if (!list) { list = []; byTraceId.set(ev.trace_id, list); }
          list.push(i);
        }
        if (ev.causal_parent_id) {
          let list = byParentId.get(ev.causal_parent_id);
          if (!list) { list = []; byParentId.set(ev.causal_parent_id, list); }
          list.push(i);
        }
      }

      const visited = new Set(seeds);
      const queue = [...seeds];
      const enqueue = (targetIdx) => {
        if (visited.has(targetIdx)) return;
        if (normSession && allEvents[targetIdx].session_id !== normSession) return;
        visited.add(targetIdx);
        queue.push(targetIdx);
      };
      while (queue.length > 0) {
        const idx = queue.shift();
        const ev = allEvents[idx];
        if (ev.trace_id) {
          for (const childIdx of byParentId.get(ev.trace_id) || []) enqueue(childIdx);
          for (const siblingIdx of byTraceId.get(ev.trace_id) || []) enqueue(siblingIdx);
        }
        if (ev.causal_parent_id) {
          for (const parentIdx of byTraceId.get(ev.causal_parent_id) || []) enqueue(parentIdx);
        }
      }
      matchedIndices = Array.from(visited);
    } else {
      matchedIndices = seeds;
    }
  }

  const sorted = matchedIndices
    .map((i) => allEvents[i])
    .sort((a, b) => {
      const ta = Date.parse(a.timestamp) || 0;
      const tb = Date.parse(b.timestamp) || 0;
      if (ta !== tb) return ta - tb;
      if (a.store !== b.store) return a.store.localeCompare(b.store);
      return a.kind.localeCompare(b.kind);
    });

  const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 200));
  const events = sorted.slice(0, safeLimit);

  const modelsSet = new Set();
  const traceIdsInResult = new Set(sorted.map((e) => e.trace_id).filter(Boolean));
  const causalRootsSet = new Set();
  const storeCounts = {};
  let totalCostUsd = 0;
  let totalTokensSaved = 0;

  for (const ev of sorted) {
    totalCostUsd += ev.costUsd || 0;
    totalTokensSaved += ev.tokensSaved || 0;
    if (ev.model) modelsSet.add(ev.model);
    storeCounts[ev.store] = (storeCounts[ev.store] || 0) + 1;
    if (!ev.causal_parent_id || !traceIdsInResult.has(ev.causal_parent_id)) {
      if (ev.trace_id) causalRootsSet.add(ev.trace_id);
      else if (ev.causal_parent_id) causalRootsSet.add(ev.causal_parent_id);
    }
  }

  return {
    events,
    missingStores,
    summary: {
      totalEvents: sorted.length,
      returnedEvents: events.length,
      totalCostUsd: Math.round(totalCostUsd * 1e8) / 1e8,
      totalTokensSaved,
      models: Array.from(modelsSet).sort(),
      causalRoots: Array.from(causalRootsSet),
      chainDepth: computeChainDepth(sorted),
      storeCounts,
    },
  };
}
