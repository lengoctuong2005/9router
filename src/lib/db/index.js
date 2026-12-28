// Public API barrel — all DB functions
import fs from "node:fs";
import { getAdapter } from "./driver.js";
import { stringifyJson, parseJson } from "./helpers/jsonCol.js";
import { keyAccessToColumns, validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { validateKeyLimitInput } from "@/shared/utils/keyLimits.js";
import { decryptConnectionSecrets, encryptConnectionSecrets } from "../security/credentialVault.js";

import { invalidateSettingsCache } from "./repos/settingsRepo.js";
import { invalidateProviderNodesCache } from "./repos/nodesRepo.js";
import { limitToColumns, rowToKey } from "./repos/apiKeysRepo.js";

// Settings
export {
  getSettings, updateSettings, isCloudEnabled, getCloudUrl, exportSettings, invalidateSettingsCache,
} from "./repos/settingsRepo.js";

// Provider connections
export {
  getProviderConnections, getProviderConnectionById, hasActiveProviderConnection,
  createProviderConnection, updateProviderConnection,
  deleteProviderConnection, deleteProviderConnectionsByProvider,
  reorderProviderConnections, cleanupProviderConnections,
  acquireProviderRefreshLease, releaseProviderRefreshLease,
} from "./repos/connectionsRepo.js";

// Provider nodes
export {
  getProviderNodes, getProviderNodeById, invalidateProviderNodesCache,
  createProviderNode, updateProviderNode, deleteProviderNode,
} from "./repos/nodesRepo.js";

// Proxy pools
export {
  getProxyPools, getProxyPoolById,
  createProxyPool, updateProxyPool, deleteProxyPool,
} from "./repos/proxyPoolsRepo.js";

// API keys
export {
  getApiKeys, getApiKeyById, getApiKeyByKey, createApiKey, updateApiKey, deleteApiKey, validateApiKey, getApiKeyPeriodUsage,
} from "./repos/apiKeysRepo.js";

// Combos
export {
  getCombos, getComboById, getComboByName,
  createCombo, updateCombo, deleteCombo,
} from "./repos/combosRepo.js";

// Aliases (model + custom + mitm)
export {
  getModelAliases, setModelAlias, deleteModelAlias,
  getCustomModels, addCustomModel, deleteCustomModel,
  getMitmAlias, setMitmAliasAll,
} from "./repos/aliasRepo.js";

// Pricing
export {
  getPricing, getPricingForModel, updatePricing, resetPricing, resetAllPricing,
} from "./repos/pricingRepo.js";

// Disabled models
export {
  getDisabledModels, getDisabledByProvider, disableModels, enableModels,
} from "./repos/disabledModelsRepo.js";

// Usage
export {
  statsEmitter, trackPendingRequest, getActiveRequests, getActiveProviders,
  saveRequestUsage, getUsageHistory, getUsageStats, getKeyUsage, getChartData,
  appendRequestLog, getRecentLogs,
} from "./repos/usageRepo.js";

// Request details
export {
  saveRequestDetail, getRequestDetails, getRequestDetailById, getDistinctProviders,
} from "./repos/requestDetailsRepo.js";

// Export/import full DB
export async function exportDb() {
  const db = await getAdapter();
  const { exportSettings } = await import("./repos/settingsRepo.js");

  const out = {
    settings: await exportSettings(),
    providerConnections: db.all(`SELECT * FROM providerConnections`).map((r) =>
      decryptConnectionSecrets(
        { ...parseJson(r.data, {}), id: r.id, provider: r.provider, authType: r.authType, name: r.name, email: r.email, priority: r.priority, isActive: r.isActive === 1, createdAt: r.createdAt, updatedAt: r.updatedAt },
        { failOpen: true }
      )
    ),
    providerNodes: db.all(`SELECT * FROM providerNodes`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, type: r.type, name: r.name, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    proxyPools: db.all(`SELECT * FROM proxyPools`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, isActive: r.isActive === 1, testStatus: r.testStatus, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    apiKeys: db.all(`SELECT * FROM apiKeys`).map(rowToKey),
    combos: db.all(`SELECT * FROM combos`).map((r) => ({ id: r.id, name: r.name, kind: r.kind, models: parseJson(r.models, []), createdAt: r.createdAt, updatedAt: r.updatedAt })),
    modelAliases: {},
    customModels: [],
    mitmAlias: {},
    pricing: {},
  };

  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'modelAliases'`)) out.modelAliases[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'customModels'`)) out.customModels.push(parseJson(r.value));
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'mitmAlias'`)) out.mitmAlias[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'pricing'`)) out.pricing[r.key] = parseJson(r.value);

  return out;
}

export async function importDb(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid database payload");
  }
  const db = await getAdapter();

  db.transaction(() => {
    // Wipe all tables (keep _meta)
    db.run(`DELETE FROM settings`);
    db.run(`DELETE FROM providerConnections`);
    db.run(`DELETE FROM providerNodes`);
    db.run(`DELETE FROM proxyPools`);
    db.run(`DELETE FROM apiKeys`);
    db.run(`DELETE FROM combos`);
    db.run(`DELETE FROM kv WHERE scope IN ('modelAliases', 'customModels', 'mitmAlias', 'pricing', 'providerModels')`);

    // Settings
    if (payload.settings) {
      db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, [stringifyJson(payload.settings)]);
    }

    for (const c of payload.providerConnections || []) {
      const encrypted = encryptConnectionSecrets(c);
      const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = encrypted;
      db.run(
        `INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, provider, authType || "oauth", name || null, email || null, priority || null, isActive === false ? 0 : 1, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const n of payload.providerNodes || []) {
      const { id, type, name, createdAt, updatedAt, ...rest } = n;
      db.run(
        `INSERT OR REPLACE INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, type || null, name || null, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const p of payload.proxyPools || []) {
      const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
      db.run(
        `INSERT OR REPLACE INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const k of payload.apiKeys || []) {
      // Per-key access: a backup without `access` (older version) restores
      // unrestricted, exactly as before; a malformed `access` is refused.
      let access = KEY_ACCESS_UNRESTRICTED;
      if (k.access !== undefined) {
        const checked = validateKeyAccessInput(k.access);
        if (!checked.ok) throw new Error(`apiKeys ${k.id}: ${checked.error}`);
        access = checked.value;
      }
      const cols = keyAccessToColumns(access);
      const limits = validateKeyLimitInput(k);
      if (!limits.ok) throw new Error(`apiKeys ${k.id}: ${limits.error}`);
      db.run(
        `INSERT OR REPLACE INTO apiKeys(id, key, name, note, machineId, isActive, createdAt, accessRestricted, accessAllow, limitType, limitValue, limitReset, expiresAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [k.id, k.key, k.name || null, k.note || null, k.machineId || null, k.isActive === false ? 0 : 1, k.createdAt || new Date().toISOString(), cols.accessRestricted, cols.accessAllow, ...limitToColumns(limits.value.limit), limits.value.expiresAt || null]
      );
    }
    for (const c of payload.combos || []) {
      db.run(
        `INSERT OR REPLACE INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [c.id, c.name, c.kind || null, stringifyJson(c.models || []), c.createdAt || new Date().toISOString(), c.updatedAt || new Date().toISOString()]
      );
    }
    for (const [a, m] of Object.entries(payload.modelAliases || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelAliases', ?, ?)`, [a, stringifyJson(m)]);
    }
    for (const m of payload.customModels || []) {
      const k = `${m.providerAlias}|${m.id}|${m.type || "llm"}`;
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, stringifyJson(m)]);
    }
    for (const [tool, mappings] of Object.entries(payload.mitmAlias || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('mitmAlias', ?, ?)`, [tool, stringifyJson(mappings || {})]);
    }
    for (const [provider, models] of Object.entries(payload.pricing || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('pricing', ?, ?)`, [provider, stringifyJson(models || {})]);
    }
  });

  invalidateSettingsCache();
  invalidateProviderNodesCache();

  return await exportDb();
}

// Eager init helper (optional)
export async function initDb() {
  await getAdapter();
}

function isSqliteDriverUnavailable(err) {
  const code = err?.code || "";
  const msg = String(err?.message || "");
  return (
    code === "ERR_UNKNOWN_BUILTIN_MODULE" ||
    code === "ERR_MODULE_NOT_FOUND" ||
    code === "MODULE_NOT_FOUND" ||
    msg.includes("No such built-in module") ||
    msg.includes("Cannot find module") ||
    msg.includes("Cannot find package")
  );
}

function formatQuickCheck(vals) {
  const ok = vals.length === 1 && vals[0] === "ok";
  return { ok, result: vals.join("; ") || "unknown" };
}

export async function checkSqliteIntegrity(dbOrPath) {
  if (typeof dbOrPath === "string") {
    if (!fs.existsSync(dbOrPath)) {
      return { ok: false, result: "Database file not found" };
    }
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(dbOrPath, { readOnly: true });
      try {
        const rows = db.prepare("PRAGMA quick_check").all();
        const vals = rows.map((r) => r?.quick_check ?? Object.values(r || {})[0]).filter(Boolean);
        return formatQuickCheck(vals);
      } finally {
        try { db.close(); } catch {}
      }
    } catch (err) {
      if (!isSqliteDriverUnavailable(err)) {
        return { ok: false, result: err?.message || String(err) };
      }
    }

    const nodeMajor = Number(String(process.versions.node || "0").split(".")[0]);
    if (nodeMajor < 24) {
      try {
        const mod = await import("better-sqlite3");
        const BetterSqlite3 = mod.default || mod;
        const db = new BetterSqlite3(dbOrPath, { readonly: true, fileMustExist: true });
        try {
          const rows = db.prepare("PRAGMA quick_check").all();
          const vals = rows.map((r) => r?.quick_check ?? Object.values(r || {})[0]).filter(Boolean);
          return formatQuickCheck(vals);
        } finally {
          try { db.close(); } catch {}
        }
      } catch (err) {
        if (!isSqliteDriverUnavailable(err)) {
          return { ok: false, result: err?.message || String(err) };
        }
      }
    }

    try {
      const mod = await import("sql.js");
      const initSqlJs = mod.default || mod;
      const SQL = await initSqlJs();
      const db = new SQL.Database(fs.readFileSync(dbOrPath));
      try {
        const res = db.exec("PRAGMA quick_check");
        const vals = (res[0]?.values || []).flat().filter(Boolean);
        return formatQuickCheck(vals);
      } finally {
        try { db.close(); } catch {}
      }
    } catch (err) {
      return { ok: false, result: err?.message || String(err) };
    }
  }

  if (dbOrPath && typeof dbOrPath === "object") {
    try {
      let rows = [];
      if (typeof dbOrPath.all === "function") {
        rows = dbOrPath.all("PRAGMA quick_check");
      } else if (typeof dbOrPath.get === "function") {
        const row = dbOrPath.get("PRAGMA quick_check");
        rows = row ? [row] : [];
      } else if (typeof dbOrPath.prepare === "function") {
        rows = dbOrPath.prepare("PRAGMA quick_check").all();
      } else {
        return { ok: false, result: "Unsupported database handle" };
      }
      const vals = rows.map((r) => r?.quick_check ?? Object.values(r || {})[0]).filter(Boolean);
      const ok = vals.length === 1 && vals[0] === "ok";
      return { ok, result: vals.join("; ") || "unknown" };
    } catch (err) {
      return { ok: false, result: err?.message || String(err) };
    }
  }

  return { ok: false, result: "Invalid database argument" };
}
