import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_LINES = 4000;
const MAX_DETAIL_LEN = 220;
const DEFAULT_LIMIT = 150;
const MAX_LIMIT = 500;
const parsedActivityCache = new Map();

const SECRET_PATTERNS = [
  /\b(?:sk|pk)-[A-Za-z0-9._-]{8,}/g,
  /\bghp_[A-Za-z0-9]{10,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
];

const ASSIGNMENT_PATTERN =
  /\b(token|secret|password|passwd|api[_-]?key|auth|cookie)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi;

export function resolveActivityPath() {
  const configured = process.env.NATIVE_ACTIVITY_PATH?.trim();
  return configured || path.join(os.homedir(), ".9router", "activity.jsonl");
}

export function redactDetail(text) {
  if (text == null) return "";
  let out = String(text).replace(/[\r\n]+/g, " ").trim();
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  out = out.replace(ASSIGNMENT_PATTERN, "$1$2[REDACTED]");
  if (out.length > MAX_DETAIL_LEN) {
    return `${out.slice(0, MAX_DETAIL_LEN - 3)}...`;
  }
  return out;
}

function clampLimit(raw) {
  const parsed = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_LIMIT;
  return Math.min(parsed, MAX_LIMIT);
}

function normalizeEntry(entry, index) {
  const ts =
    typeof entry.ts === "string"
      ? entry.ts
      : typeof entry.ts === "number" && Number.isFinite(entry.ts)
        ? new Date(entry.ts).toISOString()
        : "";
  const kind = typeof entry.kind === "string" ? entry.kind.trim().toLowerCase() : "";
  const source = typeof entry.source === "string" ? entry.source.trim() : "";
  const name = typeof entry.name === "string" ? entry.name.trim() : "";
  const server = typeof entry.server === "string" ? entry.server.trim() : "";
  const rawStatus = typeof entry.status === "string" ? entry.status.trim().toLowerCase() : "ok";
  const status = rawStatus === "error" || rawStatus === "blocked" ? rawStatus : "ok";
  const numDuration = Number(entry.durationMs);
  const durationMs = Number.isFinite(numDuration) && numDuration >= 0 ? Math.round(numDuration) : null;
  const id =
    typeof entry.id === "string" && entry.id.trim()
      ? entry.id.trim()
      : `line-${index}`;

  return {
    id,
    ts,
    kind,
    source,
    name,
    server,
    status,
    durationMs,
    detail: entry.detail == null ? "" : String(entry.detail),
  };
}

function loadEntries(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      parsedActivityCache.delete(filePath);
      return [];
    }
    throw error;
  }

  const cached = parsedActivityCache.get(filePath);
  if (
    cached &&
    cached.size === stat.size &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.ino === stat.ino
  ) {
    return cached.entries;
  }

  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      parsedActivityCache.delete(filePath);
      return [];
    }
    throw error;
  }

  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const bounded = lines.length > MAX_LINES ? lines.slice(-MAX_LINES) : lines;
  const entries = [];

  for (let i = 0; i < bounded.length; i++) {
    try {
      const parsed = JSON.parse(bounded[i]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(normalizeEntry(parsed, i));
      }
    } catch {}
  }

  parsedActivityCache.set(filePath, {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ino: stat.ino,
    entries,
  });

  return entries;
}

export function readActivity({ kind = "", source = "", status = "", q = "", limit = DEFAULT_LIMIT } = {}) {
  const entries = loadEntries(resolveActivityPath());

  const summary = {
    total: entries.length,
    mcp: 0,
    cmd: 0,
    edit: 0,
    guard: 0,
    ok: 0,
    error: 0,
    blocked: 0,
    avgDurationMs: 0,
  };

  let durationSum = 0;
  let durationCount = 0;
  const toolGroups = new Map();
  const sourceCounts = new Map();

  for (const entry of entries) {
    if (entry.kind === "mcp") summary.mcp += 1;
    else if (entry.kind === "cmd") summary.cmd += 1;
    else if (entry.kind === "edit") summary.edit += 1;
    else if (entry.kind === "guard") summary.guard += 1;

    if (entry.status === "ok") summary.ok += 1;
    else if (entry.status === "error") summary.error += 1;
    else if (entry.status === "blocked") summary.blocked += 1;

    if (entry.durationMs !== null) {
      durationSum += entry.durationMs;
      durationCount += 1;
    }

    const srcKey = entry.source || "unknown";
    sourceCounts.set(srcKey, (sourceCounts.get(srcKey) || 0) + 1);

    const toolKey = `${entry.kind}|${entry.name}`;
    let group = toolGroups.get(toolKey);
    if (!group) {
      group = {
        name: entry.name,
        kind: entry.kind,
        server: entry.server,
        count: 0,
        errors: 0,
        durationSum: 0,
        durationCount: 0,
      };
      toolGroups.set(toolKey, group);
    }
    group.count += 1;
    if (!group.server && entry.server) group.server = entry.server;
    if (entry.status === "error") group.errors += 1;
    if (entry.durationMs !== null) {
      group.durationSum += entry.durationMs;
      group.durationCount += 1;
    }
  }

  summary.avgDurationMs = durationCount > 0 ? Math.round(durationSum / durationCount) : 0;

  const topTools = Array.from(toolGroups.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 8)
    .map((g) => ({
      name: g.name,
      kind: g.kind,
      server: g.server,
      count: g.count,
      errors: g.errors,
      avgDurationMs: g.durationCount > 0 ? Math.round(g.durationSum / g.durationCount) : 0,
    }));

  const bySource = Array.from(sourceCounts.entries())
    .map(([src, count]) => ({ source: src, count }))
    .sort((a, b) => b.count - a.count);

  const kindFilter = typeof kind === "string" ? kind.trim().toLowerCase() : "";
  const sourceFilter = typeof source === "string" ? source.trim() : "";
  const statusFilter = typeof status === "string" ? status.trim().toLowerCase() : "";
  const queryFilter = typeof q === "string" ? q.trim().toLowerCase() : "";
  const clampedLimit = clampLimit(limit);

  const matched = entries.filter((entry) => {
    if (kindFilter && entry.kind !== kindFilter) return false;
    if (sourceFilter && entry.source !== sourceFilter) return false;
    if (statusFilter && entry.status !== statusFilter) return false;
    if (queryFilter) {
      const safeDetail = redactDetail(entry.detail);
      const haystack = `${entry.name} ${entry.server} ${safeDetail} ${entry.source}`.toLowerCase();
      if (!haystack.includes(queryFilter)) return false;
    }
    return true;
  });

  const events = matched
    .slice()
    .reverse()
    .slice(0, clampedLimit)
    .map((entry) => ({
      ...entry,
      detail: redactDetail(entry.detail),
    }));

  return {
    events,
    totalMatched: matched.length,
    summary,
    topTools,
    bySource,
  };
}

export function clearActivity() {
  const filePath = resolveActivityPath();
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tmpPath = path.join(dir, `.activity-${process.pid}-${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, "", { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
  fs.chmodSync(filePath, 0o600);
  parsedActivityCache.delete(filePath);

  return readActivity();
}
