// Built-in node:sqlite adapter — available in Node >= 22.5.0.
// No native build, no npm install. API mirrors betterSqliteAdapter.
import fs from "node:fs";
import { PRAGMA_SQL } from "../schema.js";

const CHECKPOINT_INTERVAL_MS = 60 * 1000;

const EMIT_PATCHED = Symbol.for("9router.nodeSqlite.emitPatched");

export async function createNodeSqliteAdapter(filePath) {
  if (!globalThis[EMIT_PATCHED]) {
    globalThis[EMIT_PATCHED] = true;
    const origEmit = process.emit;
    process.emit = function (name, data, ...rest) {
      if (name === "warning" && data?.name === "ExperimentalWarning" && /SQLite/i.test(data.message || "")) {
        return false;
      }
      return origEmit.call(process, name, data, ...rest);
    };
  }

  // Dynamic import — fails on Node < 22.5 → driver.js falls back to sql.js
  const sqlite = await import("node:sqlite");
  const Database = sqlite.DatabaseSync;
  const db = new Database(filePath);
  if (process.platform !== "win32") {
    try { fs.chmodSync(filePath, 0o600); } catch {}
  }

  db.exec(PRAGMA_SQL);

  const stmtCache = new Map();
  function prepare(sql) {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  const checkpointTimer = setInterval(() => {
    try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch {}
  }, CHECKPOINT_INTERVAL_MS);
  if (typeof checkpointTimer.unref === "function") checkpointTimer.unref();

  let closed = false;
  function gracefulClose() {
    if (closed) return;
    closed = true;
    clearInterval(checkpointTimer);
    process.off("beforeExit", onBeforeExit);
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
    try { stmtCache.clear(); } catch {}
    try { db.close(); } catch {}
  }

  const onBeforeExit = () => gracefulClose();
  const onSigint = () => gracefulClose();
  const onSigterm = () => gracefulClose();
  process.once("beforeExit", onBeforeExit);
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  let txDepth = 0;
  return {
    driver: "node:sqlite",
    run(sql, params = []) {
      const r = prepare(sql).run(...params);
      return { changes: Number(r.changes ?? 0), lastInsertRowid: Number(r.lastInsertRowid ?? 0) };
    },
    get(sql, params = []) {
      return prepare(sql).get(...params);
    },
    all(sql, params = []) {
      return prepare(sql).all(...params);
    },
    exec(sql) { return db.exec(sql); },
    transaction(fn) {
      if (txDepth === 0) {
        let startedImmediate = false;
        try {
          db.exec("BEGIN IMMEDIATE");
          startedImmediate = true;
        } catch (err) {
          if (!String(err?.message || "").toLowerCase().includes("within a transaction")) throw err;
        }
        if (startedImmediate) {
          txDepth++;
          try {
            const r = fn();
            db.exec("COMMIT");
            return r;
          } catch (e) {
            try { db.exec("ROLLBACK"); } catch {}
            throw e;
          } finally {
            txDepth--;
          }
        }
      }
      const sp = `sp_${Math.random().toString(36).slice(2)}`;
      db.exec(`SAVEPOINT ${sp}`);
      txDepth++;
      try {
        const r = fn();
        db.exec(`RELEASE ${sp}`);
        return r;
      } catch (e) {
        try { db.exec(`ROLLBACK TO ${sp}`); db.exec(`RELEASE ${sp}`); } catch {}
        throw e;
      } finally {
        txDepth--;
      }
    },
    checkpoint() { try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {} },
    close() {
      gracefulClose();
    },
    raw: db,
  };
}
