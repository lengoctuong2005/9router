// ⚠️ AGENT/DEV: Bump this by +1 EVERY TIME you change the schema below
// (add/remove/alter a table, column, or index in TABLES). It drives the
// pre-change safety backup in migrate.js: when the stored version is lower,
// one lightweight DB backup is taken before applying schema changes. Forgetting
// to bump only skips that backup — it does NOT break the additive auto-sync.
export const SCHEMA_VERSION = 4;

export const PRAGMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 30000000;
PRAGMA cache_size = -64000;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA wal_autocheckpoint = 1000;
`;

// Declarative current schema. Used by syncSchemaFromTables() to
// auto-add missing tables/columns/indexes after versioned migrations.
// For destructive changes (drop/rename/type-change), write a migration file.
export const TABLES = {
  _meta: {
    columns: {
      key: "TEXT PRIMARY KEY",
      value: "TEXT NOT NULL",
    },
  },
  settings: {
    columns: {
      id: "INTEGER PRIMARY KEY CHECK (id = 1)",
      data: "TEXT NOT NULL",
    },
  },
  providerConnections: {
    columns: {
      id: "TEXT PRIMARY KEY",
      provider: "TEXT NOT NULL",
      authType: "TEXT NOT NULL",
      name: "TEXT",
      email: "TEXT",
      priority: "INTEGER",
      isActive: "INTEGER DEFAULT 1",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pc_provider ON providerConnections(provider)",
      "CREATE INDEX IF NOT EXISTS idx_pc_provider_active ON providerConnections(provider, isActive)",
      "CREATE INDEX IF NOT EXISTS idx_pc_priority ON providerConnections(provider, priority)",
    ],
  },
  providerNodes: {
    columns: {
      id: "TEXT PRIMARY KEY",
      type: "TEXT",
      name: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_pn_type ON providerNodes(type)"],
  },
  proxyPools: {
    columns: {
      id: "TEXT PRIMARY KEY",
      isActive: "INTEGER DEFAULT 1",
      testStatus: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pp_active ON proxyPools(isActive)",
      "CREATE INDEX IF NOT EXISTS idx_pp_status ON proxyPools(testStatus)",
    ],
  },
  apiKeys: {
    columns: {
      id: "TEXT PRIMARY KEY",
      key: "TEXT UNIQUE NOT NULL",
      name: "TEXT",
      machineId: "TEXT",
      isActive: "INTEGER DEFAULT 1",
      createdAt: "TEXT NOT NULL",
      // Per-key access control. Additive columns, picked up by
      // syncSchemaFromTables() on boot; existing rows read as unrestricted (0).
      accessRestricted: "INTEGER DEFAULT 0",
      accessAllow: "TEXT",
      note: "TEXT",
      // Per-key usage limit (USD or tokens per reset period) + expiry; null = none.
      limitType: "TEXT",
      limitValue: "REAL",
      limitReset: "TEXT",
      expiresAt: "TEXT",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_ak_key ON apiKeys(key)"],
  },
  combos: {
    columns: {
      id: "TEXT PRIMARY KEY",
      name: "TEXT UNIQUE NOT NULL",
      kind: "TEXT",
      models: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_combo_name ON combos(name)"],
  },
  kv: {
    columns: {
      scope: "TEXT NOT NULL",
      key: "TEXT NOT NULL",
      value: "TEXT NOT NULL",
    },
    primaryKey: "PRIMARY KEY (scope, key)",
    indexes: ["CREATE INDEX IF NOT EXISTS idx_kv_scope ON kv(scope)"],
  },
  thinkingCache: {
    columns: {
      key: "TEXT PRIMARY KEY",
      kind: "TEXT NOT NULL",
      expiresAt: "INTEGER NOT NULL",
      sizeBytes: "INTEGER NOT NULL",
      payload: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_thinking_expiry ON thinkingCache(expiresAt, sizeBytes)"],
  },
  usageHistory: {
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      apiKey: "TEXT",
      endpoint: "TEXT",
      promptTokens: "INTEGER DEFAULT 0",
      completionTokens: "INTEGER DEFAULT 0",
      cost: "REAL DEFAULT 0",
      status: "TEXT",
      tokens: "TEXT",
      meta: "TEXT",
      session_id: "TEXT",
      trace_id: "TEXT",
      turn_seq: "INTEGER",
      causal_parent_id: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_uh_ts ON usageHistory(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_uh_ts_metrics ON usageHistory(timestamp, promptTokens, completionTokens, cost)",
      "CREATE INDEX IF NOT EXISTS idx_uh_provider ON usageHistory(provider)",
      "CREATE INDEX IF NOT EXISTS idx_uh_model ON usageHistory(model)",
      "CREATE INDEX IF NOT EXISTS idx_uh_conn ON usageHistory(connectionId)",
      "CREATE INDEX IF NOT EXISTS idx_uh_session_trace ON usageHistory(session_id, trace_id)",
      "CREATE INDEX IF NOT EXISTS idx_uh_causal_parent ON usageHistory(causal_parent_id)",
      "CREATE INDEX IF NOT EXISTS idx_uh_key_ts ON usageHistory(apiKey, timestamp)",
    ],
  },
  usageDaily: {
    columns: {
      dateKey: "TEXT PRIMARY KEY",
      data: "TEXT NOT NULL",
    },
  },
  requestDetails: {
    columns: {
      id: "TEXT PRIMARY KEY",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      status: "TEXT",
      data: "TEXT NOT NULL",
      session_id: "TEXT",
      trace_id: "TEXT",
      turn_seq: "INTEGER",
      causal_parent_id: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rd_ts ON requestDetails(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_rd_provider ON requestDetails(provider)",
      "CREATE INDEX IF NOT EXISTS idx_rd_model ON requestDetails(model)",
      "CREATE INDEX IF NOT EXISTS idx_rd_conn ON requestDetails(connectionId)",
      "CREATE INDEX IF NOT EXISTS idx_rd_session_trace ON requestDetails(session_id, trace_id)",
      "CREATE INDEX IF NOT EXISTS idx_rd_causal_parent ON requestDetails(causal_parent_id)",
    ],
  },
  atomic_budget_reservations: {
    columns: {
      id: "TEXT PRIMARY KEY",
      dateKey: "TEXT NOT NULL",
      keyId: "TEXT NOT NULL",
      sessionId: "TEXT",
      reservedCostUsd: "REAL NOT NULL",
      createdAt: "INTEGER NOT NULL",
      expiresAt: "INTEGER NOT NULL",
      pid: "INTEGER",
    },
  },
  atomic_budget_ledger: {
    columns: {
      dateKey: "TEXT NOT NULL",
      scope: "TEXT NOT NULL",
      key: "TEXT NOT NULL",
      costUsd: "REAL NOT NULL",
    },
    primaryKey: "PRIMARY KEY (dateKey, scope, key)",
  },
  atomic_budget_settled: {
    columns: {
      reservationId: "TEXT PRIMARY KEY",
      dateKey: "TEXT NOT NULL",
      keyId: "TEXT NOT NULL",
      sessionId: "TEXT",
      costUsd: "REAL NOT NULL",
      usageSynced: "INTEGER NOT NULL DEFAULT 0",
      createdAt: "INTEGER NOT NULL",
    },
  },
  provider_quarantine: {
    columns: {
      connection_id: "TEXT PRIMARY KEY",
      provider: "TEXT",
      email: "TEXT",
      strikes: "INTEGER NOT NULL DEFAULT 0",
      quarantined: "INTEGER NOT NULL DEFAULT 0",
      last_status: "INTEGER",
      last_error_at: "INTEGER",
      quarantined_at: "INTEGER",
      next_probe_at: "INTEGER",
      updated_at: "INTEGER NOT NULL",
    },
  },
  model_drift_overrides: {
    columns: {
      key: "TEXT PRIMARY KEY",
      provider: "TEXT NOT NULL",
      model: "TEXT NOT NULL",
      override_json: "TEXT NOT NULL",
      hits: "INTEGER DEFAULT 1",
      updated_at: "INTEGER NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_mdo_provider_model ON model_drift_overrides(provider, model)",
    ],
  },
  routing_bandit_stats: {
    columns: {
      arm_key: "TEXT PRIMARY KEY",
      context_bucket: "TEXT NOT NULL",
      model: "TEXT NOT NULL",
      alpha: "REAL DEFAULT 1.0",
      beta: "REAL DEFAULT 1.0",
      avg_latency_ms: "REAL DEFAULT 0",
      avg_cost_usd: "REAL DEFAULT 0",
      brier_sum: "REAL DEFAULT 0",
      brier_count: "INTEGER DEFAULT 0",
      updated_at: "INTEGER NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rbs_context ON routing_bandit_stats(context_bucket)",
    ],
  },
  execution_dag_nodes: {
    columns: {
      node_id: "TEXT PRIMARY KEY",
      parent_id: "TEXT",
      session_id: "TEXT NOT NULL",
      step_index: "INTEGER NOT NULL",
      context_hash: "TEXT NOT NULL",
      tool_io_hash: "TEXT NOT NULL",
      git_tree_hash: "TEXT",
      oracle_verdict: "TEXT",
      model: "TEXT",
      meta_json: "TEXT",
      created_at: "INTEGER NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_edn_session_step ON execution_dag_nodes(session_id, step_index)",
      "CREATE INDEX IF NOT EXISTS idx_edn_parent ON execution_dag_nodes(parent_id)",
    ],
  },
  pure_action_cache: {
    columns: {
      action_key: "TEXT PRIMARY KEY",
      tool_name: "TEXT NOT NULL",
      input_hash: "TEXT NOT NULL",
      subtree_hash: "TEXT",
      seed: "TEXT",
      result_json: "TEXT NOT NULL",
      proof_digest: "TEXT NOT NULL",
      created_at: "INTEGER NOT NULL",
      expires_at: "INTEGER",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pac_expires ON pure_action_cache(expires_at)",
    ],
  },
  taint_capability_revocations: {
    columns: {
      token_id: "TEXT PRIMARY KEY",
      reason: "TEXT",
      revoked_at: "INTEGER NOT NULL",
    },
  },
};

export function buildCreateTableSql(name, def) {
  const cols = Object.entries(def.columns).map(([k, v]) => `${k} ${v}`);
  if (def.primaryKey) cols.push(def.primaryKey);
  return `CREATE TABLE IF NOT EXISTS ${name} (${cols.join(", ")})`;
}
