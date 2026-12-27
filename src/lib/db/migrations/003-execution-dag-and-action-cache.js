import { TABLES, buildCreateTableSql } from "../schema.js";

const V3_TABLES = [
  "model_drift_overrides",
  "routing_bandit_stats",
  "execution_dag_nodes",
  "pure_action_cache",
  "taint_capability_revocations",
];

const migration = {
  version: 3,
  name: "execution-dag-and-action-cache",
  up(db) {
    for (const name of V3_TABLES) {
      const def = TABLES[name];
      if (!def) continue;
      db.exec(buildCreateTableSql(name, def));
      for (const idx of def.indexes || []) {
        db.exec(idx);
      }
    }
  },
};

export default migration;
