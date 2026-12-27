const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const SCENARIOS = [
  "empty-sse",
  "429-cooldown",
  "mid-stream-drop",
  "taint-guard",
  "sqlite-check",
];

const ALL_SCENARIOS = [...SCENARIOS, "dst-replay"];

const PACKAGE_ROOTS = [
  path.resolve(__dirname, "../../../.."),
  path.resolve(__dirname, "../../../app"),
];

function resolvePackageFile(relPath) {
  for (const root of PACKAGE_ROOTS) {
    const candidate = path.join(root, relPath);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function importRepoEsm(relPath) {
  const target = resolvePackageFile(relPath);
  if (!target) {
    const err = new Error(`Module unavailable in bundle: ${relPath}`);
    err.code = "CHAOS_MODULE_UNAVAILABLE";
    throw err;
  }
  return import(pathToFileURL(target).href);
}

function makeStreamFromChunks(chunks, { failAfterFirst = false } = {}) {
  const encoder = new TextEncoder();
  let idx = 0;
  return new ReadableStream({
    pull(controller) {
      if (idx < chunks.length) {
        const chunk = chunks[idx];
        idx += 1;
        controller.enqueue(encoder.encode(chunk));
        if (failAfterFirst && idx === 1) {
          controller.error(new Error("simulated mid-stream drop"));
        }
        return;
      }
      controller.close();
    },
  });
}

async function runEmptySseScenario() {
  const { peekStreamForContent } = await importRepoEsm("open-sse/services/emptyFailover.js");
  const stream = makeStreamFromChunks([
    'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n",
  ]);
  const res = await peekStreamForContent(stream, { deadlineMs: 250 });
  try {
    await res.reader.cancel();
  } catch {}
  if (res.outcome !== "empty") {
    return { id: "empty-sse", status: "FAIL", summary: `Expected empty, got ${res.outcome}` };
  }
  return { id: "empty-sse", status: "PASS", summary: "Empty SSE stream flagged for failover" };
}

async function run429CooldownScenario() {
  const {
    isDetailFreeAntigravity429,
    fingerprintAntigravityRequestBody,
    rememberAntigravityContentRefusal,
    getActiveAntigravityRefusal,
  } = await importRepoEsm("open-sse/services/antigravity429Guard.js");

  const flagged = isDetailFreeAntigravity429(429, "RESOURCE_EXHAUSTED");
  const fp = fingerprintAntigravityRequestBody("antigravity", "gemini-2.5-pro", {
    messages: [{ role: "user", content: "chaos-429-check" }],
  });
  const now = Date.now();
  rememberAntigravityContentRefusal(fp, now);
  const active = getActiveAntigravityRefusal(fp, now + 1000);
  if (!flagged || !active || active.remainingMs <= 0) {
    return { id: "429-cooldown", status: "FAIL", summary: "429 cooldown guard did not activate" };
  }
  return {
    id: "429-cooldown",
    status: "PASS",
    summary: `Cooldown active (${active.strikes} strike, ${active.remainingMs}ms remaining)`,
  };
}

async function runMidStreamDropScenario() {
  const { peekStreamForContent, reconstructStream } = await importRepoEsm(
    "open-sse/services/emptyFailover.js"
  );
  const stream = makeStreamFromChunks(
    ['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'],
    { failAfterFirst: true }
  );
  const res = await peekStreamForContent(stream, { deadlineMs: 250 });
  const rebuilt = reconstructStream(res.head, res.reader, res.pendingRead);
  const reader = rebuilt.getReader();
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
    }
  } catch {}
  try {
    await reader.cancel();
  } catch {}
  if (res.outcome !== "content" || bytes === 0) {
    return {
      id: "mid-stream-drop",
      status: "FAIL",
      summary: `Expected content replay, got outcome=${res.outcome}, bytes=${bytes}`,
    };
  }
  return {
    id: "mid-stream-drop",
    status: "PASS",
    summary: `Replayed ${bytes} head bytes after simulated drop`,
  };
}

async function runTaintGuardScenario() {
  const { redactSecretText } = await importRepoEsm("open-sse/utils/secretRedactor.js");
  const synthetic = ["sk", "chaos", "0123456789abcdef"].join("-");
  const sample = `Authorization: Bearer ${synthetic}`;
  const out = redactSecretText(sample);
  if (out.includes(synthetic) || !out.includes("[REDACTED]")) {
    return { id: "taint-guard", status: "FAIL", summary: "Secret redactor failed to scrub token" };
  }
  return { id: "taint-guard", status: "PASS", summary: "Redacted synthetic secret token" };
}

async function runSqliteCheckScenario() {
  let nodeSqlite = null;
  try {
    nodeSqlite = require("node:sqlite");
  } catch {
    return { id: "sqlite-check", status: "SKIP", summary: "node:sqlite unavailable" };
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "9r-chaos-sqlite-"));
  const dbPath = path.join(tmpRoot, "chaos.sqlite");
  let db = null;
  try {
    db = new nodeSqlite.DatabaseSync(dbPath);
    db.exec("CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY, val TEXT);");
    db.exec("INSERT INTO probe (id, val) VALUES (1, 'ok');");
    const row = db.prepare("PRAGMA integrity_check;").get();
    const ok = row && Object.values(row)[0] === "ok";
    if (!ok) {
      return { id: "sqlite-check", status: "FAIL", summary: "PRAGMA integrity_check failed" };
    }
    return { id: "sqlite-check", status: "PASS", summary: "Temp SQLite integrity_check ok" };
  } finally {
    try {
      if (db) db.close();
    } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function runDstReplayScenario(options = {}) {
  const { runDeterministicSimulation } = await importRepoEsm("src/lib/chronos/dstHarness.js");
  const seed = options.seed !== undefined ? options.seed : "chaos-dst-default";

  const execute = () =>
    runDeterministicSimulation({
      seed,
      scenarioFn: async ({ rng, clock, emit, createVcr }) => {
        const vcr = createVcr({
          fixtures: [
            { id: "chat-429", method: "POST", url: "https://mock.upstream/v1/chat", fault: "429", latencyMs: 25 },
            { id: "chat-ok", method: "POST", url: "https://mock.upstream/v1/chat", status: 200, body: { ok: true }, latencyMs: 15 },
            { id: "sse-trunc", method: "POST", url: "https://mock.upstream/v1/stream", fault: "truncated-sse" },
            { id: "conn-reset", method: "POST", url: "https://mock.upstream/v1/reset", fault: "ECONNRESET" },
          ],
        });

        const res429 = await vcr.fetch("https://mock.upstream/v1/chat", { method: "POST" });
        const jitterMs = rng.int(10, 250);
        clock.advance(jitterMs);
        emit("backoff", { status: res429.status, jitterMs });

        const resOk = await vcr.fetch("https://mock.upstream/v1/chat", { method: "POST" });
        const okJson = await resOk.json();

        const resSse = await vcr.fetch("https://mock.upstream/v1/stream", { method: "POST" });
        const sseText = await resSse.text();

        let resetCode = null;
        try {
          await vcr.fetch("https://mock.upstream/v1/reset", { method: "POST" });
        } catch (err) {
          resetCode = err && err.code ? err.code : "ERR";
          emit("caught-error", { code: resetCode });
        }

        return {
          firstStatus: res429.status,
          retryOk: okJson.ok,
          truncatedSseHasDone: sseText.includes("[DONE]"),
          resetCode,
          sampleRoll: rng.int(1, 100000),
        };
      },
    });

  const runA = await execute();
  const runB = await execute();
  const identical =
    runA.traceDigest === runB.traceDigest &&
    JSON.stringify(runA.events) === JSON.stringify(runB.events);

  if (
    !identical ||
    runA.result.firstStatus !== 429 ||
    runA.result.retryOk !== true ||
    runA.result.truncatedSseHasDone !== false ||
    runA.result.resetCode !== "ECONNRESET"
  ) {
    return {
      id: "dst-replay",
      status: "FAIL",
      summary: "Deterministic DST VCR replay check failed",
      seed: runA.seed,
      traceDigest: runA.traceDigest,
    };
  }

  return {
    id: "dst-replay",
    status: "PASS",
    summary: `Deterministic DST replay verified (seed=${runA.seed}, digest=${runA.traceDigest.slice(0, 12)})`,
    seed: runA.seed,
    traceDigest: runA.traceDigest,
    events: runA.events,
    result: runA.result,
  };
}

const SCENARIO_RUNNERS = {
  "empty-sse": runEmptySseScenario,
  "429-cooldown": run429CooldownScenario,
  "mid-stream-drop": runMidStreamDropScenario,
  "taint-guard": runTaintGuardScenario,
  "sqlite-check": runSqliteCheckScenario,
  "dst-replay": runDstReplayScenario,
};

function parseArgs(argv) {
  const opts = { scenario: "all", seed: undefined, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--scenario") {
      if (i + 1 >= argv.length) throw new Error("Option --scenario requires a value");
      opts.scenario = argv[++i];
    } else if (a.startsWith("--scenario=")) {
      const val = a.slice("--scenario=".length);
      if (!val) throw new Error("Option --scenario requires a value");
      opts.scenario = val;
    } else if (a === "--seed") {
      if (i + 1 >= argv.length) throw new Error("Option --seed requires a value");
      opts.seed = argv[++i];
    } else if (a.startsWith("--seed=")) {
      const val = a.slice("--seed=".length);
      if (!val) throw new Error("Option --seed requires a value");
      opts.seed = val;
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  if (opts.scenario !== "all" && !ALL_SCENARIOS.includes(opts.scenario)) {
    throw new Error(`Unknown scenario: ${opts.scenario}`);
  }
  return opts;
}

async function runChaos(options = {}) {
  const scenario = options.scenario || "all";
  const targets = scenario === "all" ? SCENARIOS : [scenario];
  const results = [];

  for (const id of targets) {
    const runner = SCENARIO_RUNNERS[id];
    if (!runner) {
      results.push({ id, status: "SKIP", summary: "Unknown scenario" });
      continue;
    }
    try {
      results.push(await runner({ seed: options.seed }));
    } catch (err) {
      if (err && err.code === "CHAOS_MODULE_UNAVAILABLE") {
        results.push({ id, status: "SKIP", summary: err.message });
      } else {
        results.push({
          id,
          status: "FAIL",
          summary: err && err.message ? err.message : String(err),
        });
      }
    }
  }

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const r of results) {
    if (r.status === "PASS") passed += 1;
    else if (r.status === "FAIL") failed += 1;
    else skipped += 1;
  }

  return {
    ok: failed === 0,
    scenario,
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    total: results.length,
    passed,
    failed,
    skipped,
    results,
  };
}

function printReport(report) {
  const idW = Math.max(12, ...report.results.map((r) => r.id.length));
  console.log(`9Router Chaos (${report.scenario})`);
  for (const r of report.results) {
    console.log(`${r.status.padEnd(4)}  ${r.id.padEnd(idW)}  ${r.summary}`);
  }
  console.log(`Summary: ${report.passed} pass, ${report.failed} fail, ${report.skipped} skip`);
}

async function run(argv = []) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(
      "Usage: 9router chaos [--scenario <all|empty-sse|429-cooldown|mid-stream-drop|taint-guard|sqlite-check|dst-replay>] [--seed <value>] [--json] [--help]"
    );
    return 0;
  }
  const report = await runChaos(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }
  return report.failed === 0 ? 0 : 1;
}

module.exports = { run, runChaos, parseArgs, SCENARIOS, ALL_SCENARIOS };
