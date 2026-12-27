const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const MAX_TRACE_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_CHRONOS_LIMIT = 200;

const PACKAGE_ROOTS = [
  path.resolve(__dirname, "../../../.."),
  path.resolve(__dirname, "../../../app"),
];

const registeredRoots = new Set();

function resolvePackageTarget(relPath) {
  for (const root of PACKAGE_ROOTS) {
    const candidate = path.join(root, relPath);
    if (fs.existsSync(candidate)) {
      return { root, target: candidate };
    }
  }
  return null;
}

function ensureEsmAliasLoader(rootDir) {
  if (registeredRoots.has(rootDir)) return;
  let registerFn = null;
  try {
    registerFn = require("node:module").register;
  } catch {}
  if (typeof registerFn !== "function") return;

  const loaderSource = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'import { fileURLToPath, pathToFileURL } from "node:url";',
    'let rootDir = "";',
    "export function initialize(data) { rootDir = data && data.rootDir ? data.rootDir : \"\"; }",
    "function resolveCandidate(basePath) {",
    '  for (const cand of [basePath, `${basePath}.js`, `${basePath}.mjs`, path.join(basePath, "index.js")]) {',
    "    try { if (fs.statSync(cand).isFile()) return pathToFileURL(cand).href; } catch {}",
    "  }",
    "  return null;",
    "}",
    "export async function resolve(specifier, context, nextResolve) {",
    '  if (rootDir && specifier.startsWith("@/")) {',
    '    const hit = resolveCandidate(path.join(rootDir, "src", specifier.slice(2)));',
    "    if (hit) return { url: hit, shortCircuit: true };",
    "  }",
    '  if (rootDir && (specifier.startsWith("open-sse/") || specifier === "open-sse")) {',
    "    const hit = resolveCandidate(path.join(rootDir, specifier));",
    "    if (hit) return { url: hit, shortCircuit: true };",
    "  }",
    "  try {",
    "    return await nextResolve(specifier, context);",
    "  } catch (err) {",
    "    if (",
    "      err &&",
    '      err.code === "ERR_MODULE_NOT_FOUND" &&',
    '      (specifier.startsWith("./") || specifier.startsWith("../")) &&',
    "      context.parentURL &&",
    '      context.parentURL.startsWith("file://") &&',
    '      !context.parentURL.includes("/node_modules/")',
    "    ) {",
    "      const parentDir = path.dirname(fileURLToPath(context.parentURL));",
    "      const hit = resolveCandidate(path.resolve(parentDir, specifier));",
    "      if (hit) return { url: hit, shortCircuit: true };",
    "    }",
    "    throw err;",
    "  }",
    "}",
  ].join("\n");

  registerFn(`data:text/javascript,${encodeURIComponent(loaderSource)}`, {
    parentURL: pathToFileURL(__filename).href,
    data: { rootDir },
  });
  registeredRoots.add(rootDir);
}

async function importRepoEsm(relPath) {
  const resolved = resolvePackageTarget(relPath);
  if (!resolved) {
    const err = new Error(`Module unavailable in bundle: ${relPath}`);
    err.code = "SLEEP_COMPUTE_MODULE_UNAVAILABLE";
    throw err;
  }
  ensureEsmAliasLoader(resolved.root);
  return import(pathToFileURL(resolved.target).href);
}

function getDefaultDataDir(env = process.env) {
  if (env.DATA_DIR) return path.resolve(env.DATA_DIR);
  const homeDir = env.HOME || env.USERPROFILE || os.homedir();
  if (process.platform === "win32") {
    return path.join(env.APPDATA || path.join(homeDir, "AppData", "Roaming"), "9router");
  }
  return path.join(homeDir, ".9router");
}

function safeJsonParse(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readRegularTextFile(filePath, maxBytes = MAX_TRACE_FILE_BYTES) {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function openReadOnlySqlite(dbPath) {
  if (!dbPath) return null;
  try {
    const stat = fs.lstatSync(dbPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
  } catch {
    return null;
  }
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
  return null;
}

function loadTracesFromFile(traceFilePath) {
  const resolved = path.resolve(traceFilePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Trace file not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Trace path is not a file: ${resolved}`);
  }
  const raw = fs.readFileSync(resolved, "utf8").trim();
  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === "object") {
      if (Array.isArray(parsed.events)) return parsed.events;
      if (Array.isArray(parsed.traces)) return parsed.traces;
      return [parsed];
    }
  } catch {}

  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const events = [];
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === "object") events.push(entry);
    } catch {
      throw new Error(`Invalid JSON/JSONL in trace file: ${resolved}`);
    }
  }
  return events;
}

function readJsonlChronosFiles(dirs, limit) {
  const events = [];
  const seen = new Set();
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of ["chronos-events.jsonl", "events.jsonl"]) {
      const candidate = path.resolve(dir, name);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      const raw = readRegularTextFile(candidate);
      if (!raw) continue;
      const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-limit);
      for (const line of lines) {
        const parsed = safeJsonParse(line);
        if (parsed && typeof parsed === "object") {
          events.push(parsed);
        }
      }
    }
  }
  return events;
}

function readSqliteChronosEvents(dataDir, env, limit) {
  const events = [];

  const boardDbPath = env.AGENT_BOARD_DB
    ? path.resolve(env.AGENT_BOARD_DB)
    : path.join(dataDir, "agent-board.db");
  const boardDb = openReadOnlySqlite(boardDbPath);
  if (boardDb) {
    try {
      const rows = boardDb
        .prepare(
          "SELECT session_id, model, verified_result, rewind_observed, task_context, ts, trace_id, turn_seq, causal_parent_id FROM chronos_feedback ORDER BY ts DESC, id DESC LIMIT ?"
        )
        .all(limit);
      for (const r of rows) {
        events.push({
          session_id: r.session_id,
          trace_id: r.trace_id || null,
          turn_seq: r.turn_seq ?? null,
          causal_parent_id: r.causal_parent_id || null,
          timestamp: r.ts,
          kind: "chronos_feedback",
          model: r.model || null,
          summary: r.task_context || null,
          detail: {
            status: r.verified_result || null,
            verdict: r.verified_result || null,
            rewind_observed: Boolean(r.rewind_observed),
          },
        });
      }
    } catch {} finally {
      try { boardDb.close(); } catch {}
    }
  }

  const promptDbPath = env.NINEROUTER_PROMPT_DB_PATH
    ? path.resolve(env.NINEROUTER_PROMPT_DB_PATH)
    : path.join(dataDir, "prompt-history.sqlite");
  const promptDb = openReadOnlySqlite(promptDbPath);
  if (promptDb) {
    try {
      const rows = promptDb
        .prepare(
          "SELECT trace_id, session_id, turn_seq, client, model, is_retry, created_at FROM chronos_traces ORDER BY created_at DESC LIMIT ?"
        )
        .all(limit);
      for (const r of rows) {
        events.push({
          session_id: r.session_id,
          trace_id: r.trace_id || null,
          turn_seq: r.turn_seq ?? null,
          timestamp: r.created_at,
          kind: "chronos_trace",
          model: r.model || null,
          detail: {
            client: r.client || null,
            is_retry: Boolean(r.is_retry),
          },
        });
      }
    } catch {} finally {
      try { promptDb.close(); } catch {}
    }
  }

  const dataDbPath = path.join(dataDir, "db", "data.sqlite");
  const dataDb = openReadOnlySqlite(dataDbPath);
  if (dataDb) {
    try {
      const rows = dataDb
        .prepare(
          "SELECT node_id, session_id, step_index, oracle_verdict, model, meta_json, created_at FROM chronos_execution_dag ORDER BY seq DESC LIMIT ?"
        )
        .all(limit);
      for (const r of rows) {
        const meta = safeJsonParse(r.meta_json) || {};
        events.push({
          session_id: r.session_id,
          stepIndex: Number(r.step_index),
          timestamp: r.created_at,
          kind: "chronos_dag",
          model: r.model || null,
          oracleVerdict: r.oracle_verdict || null,
          detail: meta,
        });
      }
    } catch {} finally {
      try { dataDb.close(); } catch {}
    }
  }

  return events;
}

function loadRecentChronosEvents({ limit = DEFAULT_CHRONOS_LIMIT, env = process.env } = {}) {
  const dataDir = getDefaultDataDir(env);
  const shadowDir = env.NINEROUTER_SHADOW_ROOT
    ? path.resolve(env.NINEROUTER_SHADOW_ROOT)
    : env.NINEROUTER_DATA_DIR
      ? path.resolve(env.NINEROUTER_DATA_DIR)
      : dataDir;
  const jsonlEvents = readJsonlChronosFiles([shadowDir, dataDir], limit);
  const sqliteEvents = readSqliteChronosEvents(dataDir, env, limit);
  return [...jsonlEvents, ...sqliteEvents];
}

function parseArgs(argv = []) {
  const opts = {
    json: false,
    noRegression: false,
    draftDir: null,
    traceFile: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") {
      opts.json = true;
    } else if (a === "--no-regression") {
      opts.noRegression = true;
    } else if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "--draft-dir") {
      if (i + 1 >= argv.length || !argv[i + 1]) {
        throw new Error("Option --draft-dir requires a value");
      }
      opts.draftDir = argv[++i];
    } else if (a.startsWith("--draft-dir=")) {
      const val = a.slice("--draft-dir=".length);
      if (!val) throw new Error("Option --draft-dir requires a value");
      opts.draftDir = val;
    } else if (a === "--trace-file") {
      if (i + 1 >= argv.length || !argv[i + 1]) {
        throw new Error("Option --trace-file requires a value");
      }
      opts.traceFile = argv[++i];
    } else if (a.startsWith("--trace-file=")) {
      const val = a.slice("--trace-file=".length);
      if (!val) throw new Error("Option --trace-file requires a value");
      opts.traceFile = val;
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }

  return opts;
}

function printReport(result, traceCount) {
  console.log("9Router Sleep-Time Compute");
  console.log(`Traces: ${traceCount}`);
  console.log(`Trajectories: ${Array.isArray(result.trajectories) ? result.trajectories.length : 0}`);
  console.log(`Drafts: ${result.distilledCount} distilled, ${result.blockedCount} blocked`);
  if (Array.isArray(result.drafts)) {
    for (const draft of result.drafts) {
      if (draft.blocked) {
        console.log(`BLOCKED  ${draft.sessionId || "-"}  ${draft.reason || "Security policy violation"}`);
      } else if (draft.eligible) {
        console.log(`DRAFT    ${draft.sessionId || "-"}  ${draft.filePath || draft.name || "in-memory"}`);
      } else {
        console.log(`SKIP     ${draft.sessionId || "-"}  ${draft.reason || "Not eligible"}`);
      }
    }
  }
  if (result.regression) {
    console.log(
      `Regression: ${result.regression.status} (${result.regression.passed}/${result.regression.total} pass, ${result.regression.failed} fail, ${result.regression.skipped} skip)`
    );
  } else {
    console.log("Regression: SKIPPED (--no-regression)");
  }
  console.log(`Status: ${result.ok ? "OK" : "FAIL"}`);
}

async function run(argv = []) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(
      "Usage: 9router sleep-compute [--trace-file <path>] [--draft-dir <path>] [--no-regression] [--json] [--help]"
    );
    return 0;
  }

  const rawTraces = opts.traceFile
    ? loadTracesFromFile(opts.traceFile)
    : loadRecentChronosEvents();

  let redactSecretsInValue = (val) => val;
  try {
    const redactor = await importRepoEsm("open-sse/utils/secretRedactor.js");
    if (typeof redactor.redactSecretsInValue === "function") {
      redactSecretsInValue = redactor.redactSecretsInValue;
    }
  } catch {}

  const traces = rawTraces.map((ev) => redactSecretsInValue(ev));
  const { runSleepTimeComputeCycle } = await importRepoEsm("src/lib/knowledge/sleepCompute.js");
  const result = await runSleepTimeComputeCycle({
    traces,
    runRegression: !opts.noRegression,
    draftDir: opts.draftDir,
  });

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printReport(result, traces.length);
  }

  return result.ok ? 0 : 1;
}

module.exports = {
  run,
  parseArgs,
  loadTracesFromFile,
  loadRecentChronosEvents,
};
