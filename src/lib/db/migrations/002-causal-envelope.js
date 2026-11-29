const CAUSAL_COLUMNS = [
  ["session_id", "TEXT"],
  ["trace_id", "TEXT"],
  ["turn_seq", "INTEGER"],
  ["causal_parent_id", "TEXT"],
];

const TABLE_INDEXES = {
  usageHistory: [
    "CREATE INDEX IF NOT EXISTS idx_uh_session_trace ON usageHistory(session_id, trace_id)",
    "CREATE INDEX IF NOT EXISTS idx_uh_causal_parent ON usageHistory(causal_parent_id)",
  ],
  requestDetails: [
    "CREATE INDEX IF NOT EXISTS idx_rd_session_trace ON requestDetails(session_id, trace_id)",
    "CREATE INDEX IF NOT EXISTS idx_rd_causal_parent ON requestDetails(causal_parent_id)",
  ],
};

function ensureCausalColumns(db, tableName) {
  const cols = db.all(`PRAGMA table_info(${tableName})`);
  if (!cols || cols.length === 0) return false;
  const existing = new Set(cols.map((c) => c.name));
  for (const [colName, colType] of CAUSAL_COLUMNS) {
    if (!existing.has(colName)) {
      db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colType}`);
    }
  }
  for (const idx of TABLE_INDEXES[tableName] || []) {
    db.exec(idx);
  }
  return true;
}

const migration = {
  version: 2,
  name: "causal-envelope",
  up(db) {
    ensureCausalColumns(db, "usageHistory");
    ensureCausalColumns(db, "requestDetails");
  },
};

export default migration;
