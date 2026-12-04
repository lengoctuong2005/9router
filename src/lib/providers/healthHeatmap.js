import fs from "node:fs";
import path from "node:path";
import { getAdapter, openSqliteAdapter } from "@/lib/db/driver.js";
import { isPermanentAccountUnusableError } from "open-sse/config/errorConfig.js";

const _ensuredQuarantineAdapters = new WeakSet();

export const QUARANTINE_PROBE_MS = 15 * 60 * 1000;
export const EXPIRING_SOON_MS = 24 * 60 * 60 * 1000;

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS provider_quarantine (
  connection_id TEXT PRIMARY KEY,
  provider TEXT,
  email TEXT,
  strikes INTEGER NOT NULL DEFAULT 0,
  quarantined INTEGER NOT NULL DEFAULT 0,
  last_status INTEGER,
  last_error_at INTEGER,
  quarantined_at INTEGER,
  next_probe_at INTEGER,
  updated_at INTEGER NOT NULL
)`;

async function withQuarantineDb(dbPath, fn) {
  if (dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const adapter = await openSqliteAdapter(dbPath);
    try {
      adapter.run(CREATE_TABLE_SQL);
      return await fn(adapter);
    } finally {
      try { adapter.close?.(); } catch {}
    }
  }
  const db = await getAdapter();
  if (!_ensuredQuarantineAdapters.has(db)) {
    db.run(CREATE_TABLE_SQL);
    _ensuredQuarantineAdapters.add(db);
  }
  return await fn(db);
}

function rowToState(row, now = Date.now()) {
  if (!row) return null;
  const quarantined = row.quarantined === 1 || row.quarantined === true;
  const nextProbeAt = row.next_probe_at ?? null;
  return {
    connectionId: row.connection_id,
    provider: row.provider || null,
    email: row.email || null,
    strikes: Number(row.strikes || 0),
    quarantined,
    lastStatus: row.last_status ?? null,
    lastErrorAt: row.last_error_at ?? null,
    quarantinedAt: row.quarantined_at ?? null,
    nextProbeAt,
    probeReady: Boolean(quarantined && nextProbeAt !== null && now >= nextProbeAt),
    updatedAt: Number(row.updated_at || now),
  };
}

export async function getQuarantineState({ dbPath, now = Date.now() } = {}) {
  return withQuarantineDb(dbPath, (db) => {
    const rows = db.all("SELECT * FROM provider_quarantine");
    const map = {};
    for (const row of rows) {
      const state = rowToState(row, now);
      if (state) map[state.connectionId] = state;
    }
    return map;
  });
}

export async function recordProviderAuthOutcome({
  connectionId,
  provider = null,
  email = null,
  statusCode,
  errorText = "",
  permanent = false,
  now = Date.now(),
  dbPath,
  onAlert,
} = {}) {
  if (!connectionId || typeof connectionId !== "string") {
    throw new Error("connectionId is required");
  }
  const code = Number(statusCode);
  const isSuccess = Number.isFinite(code) && code >= 200 && code < 300;
  const isPermanent = Boolean(permanent) || isPermanentAccountUnusableError(code, errorText);
  const isAuthError = code === 401 || code === 403 || isPermanent;

  const result = await withQuarantineDb(dbPath, (db) => {
    const prev = rowToState(
      db.get("SELECT * FROM provider_quarantine WHERE connection_id = ?", [connectionId]),
      now
    );

    if (isSuccess) {
      db.run(
        `INSERT INTO provider_quarantine (
          connection_id, provider, email, strikes, quarantined, last_status,
          last_error_at, quarantined_at, next_probe_at, updated_at
        ) VALUES (?, ?, ?, 0, 0, ?, NULL, NULL, NULL, ?)
        ON CONFLICT(connection_id) DO UPDATE SET
          provider = COALESCE(excluded.provider, provider_quarantine.provider),
          email = COALESCE(excluded.email, provider_quarantine.email),
          strikes = 0,
          quarantined = 0,
          last_status = excluded.last_status,
          quarantined_at = NULL,
          next_probe_at = NULL,
          updated_at = excluded.updated_at`,
        [connectionId, provider, email, code, now]
      );
      return {
        connectionId,
        provider: provider ?? prev?.provider ?? null,
        email: email ?? prev?.email ?? null,
        strikes: 0,
        quarantined: false,
        transitionedToQuarantine: false,
        lastStatus: code,
        quarantinedAt: null,
        nextProbeAt: null,
        probeReady: false,
      };
    }

    if (!isAuthError) {
      return {
        connectionId,
        provider: provider ?? prev?.provider ?? null,
        email: email ?? prev?.email ?? null,
        strikes: prev?.strikes || 0,
        quarantined: Boolean(prev?.quarantined),
        transitionedToQuarantine: false,
        lastStatus: Number.isFinite(code) ? code : prev?.lastStatus ?? null,
        quarantinedAt: prev?.quarantinedAt ?? null,
        nextProbeAt: prev?.nextProbeAt ?? null,
        probeReady: Boolean(prev?.probeReady),
      };
    }

    const nextStrikes = (prev?.strikes || 0) + 1;
    const wasQuarantined = Boolean(prev?.quarantined);
    const quarantined = isPermanent || nextStrikes >= 2;
    const quarantinedAt = quarantined ? (prev?.quarantinedAt ?? now) : null;
    const nextProbeAt = quarantined ? (isPermanent ? null : now + QUARANTINE_PROBE_MS) : null;

    db.run(
      `INSERT INTO provider_quarantine (
        connection_id, provider, email, strikes, quarantined, last_status,
        last_error_at, quarantined_at, next_probe_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(connection_id) DO UPDATE SET
        provider = COALESCE(excluded.provider, provider_quarantine.provider),
        email = COALESCE(excluded.email, provider_quarantine.email),
        strikes = excluded.strikes,
        quarantined = excluded.quarantined,
        last_status = excluded.last_status,
        last_error_at = excluded.last_error_at,
        quarantined_at = excluded.quarantined_at,
        next_probe_at = excluded.next_probe_at,
        updated_at = excluded.updated_at`,
      [
        connectionId,
        provider,
        email,
        nextStrikes,
        quarantined ? 1 : 0,
        code,
        now,
        quarantinedAt,
        nextProbeAt,
        now,
      ]
    );

    return {
      connectionId,
      provider: provider ?? prev?.provider ?? null,
      email: email ?? prev?.email ?? null,
      strikes: nextStrikes,
      quarantined,
      transitionedToQuarantine: !wasQuarantined && quarantined,
      lastStatus: code,
      quarantinedAt,
      nextProbeAt,
      probeReady: false,
    };
  });

  if (result.transitionedToQuarantine && typeof onAlert === "function") {
    await onAlert(result);
  }

  return result;
}

export async function unquarantineProvider({ connectionId, dbPath } = {}) {
  if (!connectionId || typeof connectionId !== "string") {
    throw new Error("connectionId is required");
  }
  const now = Date.now();
  return withQuarantineDb(dbPath, (db) => {
    db.run(
      `UPDATE provider_quarantine
       SET strikes = 0, quarantined = 0, quarantined_at = NULL, next_probe_at = NULL, updated_at = ?
       WHERE connection_id = ?`,
      [now, connectionId]
    );
    return {
      connectionId,
      strikes: 0,
      quarantined: false,
      unquarantined: true,
    };
  });
}

function parseTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function readQuarantineEntry(quarantineMap, connectionId) {
  if (!quarantineMap || !connectionId) return null;
  if (quarantineMap instanceof Map) return quarantineMap.get(connectionId) || null;
  if (quarantineMap.byConnectionId && typeof quarantineMap.byConnectionId === "object") {
    return quarantineMap.byConnectionId[connectionId] || null;
  }
  return quarantineMap[connectionId] || null;
}

function isCoolingConnection(connection, openCircuits, now) {
  if (connection?.testStatus === "rate_limited") return true;
  const rateLimitedUntil = parseTimestamp(connection?.rateLimitedUntil);
  if (rateLimitedUntil !== null && rateLimitedUntil > now) return true;
  for (const [key, val] of Object.entries(connection || {})) {
    if (key.startsWith("modelLock_") && val) {
      const lockUntil = parseTimestamp(val);
      if (lockUntil !== null && lockUntil > now) return true;
    }
  }
  const exactProviderConnKey = connection?.provider && connection?.id ? `${connection.provider}:${connection.id}` : null;
  for (const circuit of openCircuits || []) {
    if (circuit?.state !== "open") continue;
    if (
      circuit.key === connection?.id ||
      circuit.key === connection?.provider ||
      (exactProviderConnKey && circuit.key === exactProviderConnKey)
    ) {
      return true;
    }
  }
  return false;
}

export function buildProviderHealthHeatmap(
  connections = [],
  concurrencySnapshot = null,
  quarantineMap = {},
  now = Date.now()
) {
  const buckets = {
    healthy: [],
    cooling: [],
    expiring: [],
    expired: [],
    quarantined: [],
  };
  const items = [];
  const accountById = new Map(
    (concurrencySnapshot?.accounts || []).map((a) => [a.connectionId, a])
  );
  const openCircuits = concurrencySnapshot?.openCircuits || [];

  for (const conn of connections || []) {
    if (!conn || !conn.id) continue;
    const qEntry = readQuarantineEntry(quarantineMap, conn.id);
    const expiresAtMs = parseTimestamp(conn.expiresAt);
    const isQuarantined = Boolean(qEntry?.quarantined);
    const hasValidExpiry = expiresAtMs !== null && expiresAtMs > 0;
    const isExpired = hasValidExpiry && expiresAtMs <= now;
    const isExpiring = hasValidExpiry && expiresAtMs > now && expiresAtMs - now <= EXPIRING_SOON_MS;
    const isCooling = isCoolingConnection(conn, openCircuits, now);

    let status = "healthy";
    if (isQuarantined) status = "quarantined";
    else if (isExpired) status = "expired";
    else if (isCooling) status = "cooling";
    else if (isExpiring) status = "expiring";

    const concurrency = accountById.get(conn.id);
    const nextProbeAt = qEntry?.nextProbeAt ?? null;
    const item = {
      id: conn.id,
      provider: conn.provider || "unknown",
      name: conn.name || conn.displayName || null,
      email: conn.email || null,
      authType: conn.authType || null,
      isActive: conn.isActive !== false,
      testStatus: conn.testStatus || null,
      priority: conn.priority ?? null,
      expiresAt: conn.expiresAt ?? null,
      rateLimitedUntil: conn.rateLimitedUntil ?? null,
      status,
      expired: isExpired,
      strikes: Number(qEntry?.strikes || 0),
      quarantined: isQuarantined,
      quarantinedAt: qEntry?.quarantinedAt ?? null,
      nextProbeAt,
      probeReady: Boolean(isQuarantined && nextProbeAt !== null && now >= nextProbeAt),
      activeSlots: concurrency?.active ?? 0,
      effectiveLimit: concurrency?.effectiveLimit ?? null,
    };

    buckets[status].push(item);
    items.push(item);
  }

  return {
    generatedAt: now,
    summary: {
      total: items.length,
      healthy: buckets.healthy.length,
      cooling: buckets.cooling.length,
      expiring: buckets.expiring.length,
      expired: buckets.expired.length,
      quarantined: buckets.quarantined.length,
    },
    buckets,
    items,
  };
}
