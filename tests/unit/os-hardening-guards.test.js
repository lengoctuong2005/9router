import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { createIsolatedTestEnv } from "../../scripts/run-isolated-tests.mjs";
import { FORMATS } from "../../open-sse/translator/formats.js";
import "../translator/registerAll.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { PRAGMA_SQL } from "../../src/lib/db/schema.js";
import { createNodeSqliteAdapter } from "../../src/lib/db/adapters/nodeSqliteAdapter.js";
import { scrubChildEnv } from "../../open-sse/utils/secretRedactor.js";
import {
  assertExternalAccessHardened,
  isExternalAccessHardened,
} from "../../src/lib/tunnel/shared/state.js";
import { cleanupStaleGitLock, execGitWithLockRetry } from "../../open-sse/services/fusionAgentic.js";
import { createSSEStream } from "../../open-sse/utils/stream.js";
import { openaiToClaudeResponse } from "../../open-sse/translator/response/openai-to-claude.js";
import { claudeToOpenAIResponse } from "../../open-sse/translator/response/claude-to-openai.js";
import { openaiToOpenAIResponsesResponse, openaiResponsesToOpenAIResponse } from "../../open-sse/translator/response/openai-responses.js";
import {
  detectTruncatedNonStreamingTools,
  translateNonStreamingResponse,
} from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import {
  computeResourceBudget,
  pruneReleaseSnapshots,
  pruneUnreferencedCasBlobs,
  reapStaleAgentProcessGroups,
  rotateOversizedLogs,
  runHousekeepingPass,
} from "../../src/lib/workers/housekeeper.js";

const require = createRequire(import.meta.url);
const { assertExternalBindAllowed } = require("../../custom-server.js");
const { runDoctor } = require("../../cli/src/cli/commands/doctor.js");

const mockTunnelSettings = { value: { requireLogin: false, requireApiKey: false } };

vi.mock("@/lib/localDb", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getSettings: async () => mockTunnelSettings.value,
  };
});

describe("os hardening guards", () => {
  it("rounds Kiro context timestamps to UTC hour for stable prompt cache prefixes", () => {
    const claudeBody = {
      system: "Be concise.",
      messages: [{ role: "user", content: "hello" }],
    };
    const openaiBody = {
      messages: [
        { role: "system", content: "Be concise." },
        { role: "user", content: "hello" },
      ],
    };
    const outClaudeA = translateRequest(FORMATS.CLAUDE, FORMATS.KIRO, "claude-sonnet-4-5", claudeBody, true, { connectionId: "c1" }, "kiro");
    const outClaudeB = translateRequest(FORMATS.CLAUDE, FORMATS.KIRO, "claude-sonnet-4-5", claudeBody, true, { connectionId: "c2" }, "kiro");
    const outOpenai = translateRequest(FORMATS.OPENAI, FORMATS.KIRO, "claude-sonnet-4-5", openaiBody, true, { connectionId: "c3" }, "kiro");

    const textA = outClaudeA?.conversationState?.currentMessage?.userInputMessage?.content || "";
    const textB = outClaudeB?.conversationState?.currentMessage?.userInputMessage?.content || "";
    const textO = outOpenai?.conversationState?.currentMessage?.userInputMessage?.content || "";

    const matchA = textA.match(/\[Context: Current time is ([^\]]+)\]/);
    const matchB = textB.match(/\[Context: Current time is ([^\]]+)\]/);
    const matchO = textO.match(/\[Context: Current time is ([^\]]+)\]/);

    expect(matchA?.[1]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/);
    expect(matchB?.[1]).toBe(matchA?.[1]);
    expect(matchO?.[1]).toBe(matchA?.[1]);
  });

  it("enforces WAL, busy_timeout >= 5000, synchronous = NORMAL, and wal_autocheckpoint = 1000", async () => {
    expect(PRAGMA_SQL).toMatch(/PRAGMA\s+wal_autocheckpoint\s*=\s*1000/i);
    expect(PRAGMA_SQL).toMatch(/PRAGMA\s+busy_timeout\s*=\s*5000/i);
    expect(PRAGMA_SQL).toMatch(/PRAGMA\s+synchronous\s*=\s*NORMAL/i);

    const iso = createIsolatedTestEnv("db-concurrency-guard-");
    try {
      const dbPath = path.join(iso.env.DATA_DIR, "db", "guard-check.sqlite");
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const adapter = await createNodeSqliteAdapter(dbPath);
      try {
        expect(adapter.get("PRAGMA journal_mode")?.journal_mode).toBe("wal");
        expect(adapter.get("PRAGMA busy_timeout")?.timeout).toBeGreaterThanOrEqual(5000);
        expect(adapter.get("PRAGMA synchronous")?.synchronous).toBe(1);
        expect(adapter.get("PRAGMA wal_autocheckpoint")?.wal_autocheckpoint).toBe(1000);
      } finally {
        adapter.close();
      }
    } finally {
      iso.cleanup();
    }
  });

  it("scrubs secret-bearing env vars from child environments while keeping runtime essentials", () => {
    const sampleEnv = {
      PATH: "/usr/bin",
      HOME: "/tmp/h",
      TERM: "xterm-256color",
      LANG: "C.UTF-8",
      DATA_DIR: "/tmp/d",
      XAUTHORITY: "/tmp/xauth",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
      OPENAI_API_KEY: "v1",
      TELEGRAM_BOT_TOKEN: "v2",
      "9R_VAULT_KEY": "v3",
      JWT_SECRET: "v4",
      INITIAL_PASSWORD: "v5",
      TAILSCALE_AUTHKEY: "v6",
      NINEROUTER_CONTROL_PROXY_TOKEN: "v7",
    };

    const scrubbed = scrubChildEnv(sampleEnv);
    expect(scrubbed.PATH).toBe("/usr/bin");
    expect(scrubbed.HOME).toBe("/tmp/h");
    expect(scrubbed.XAUTHORITY).toBe("/tmp/xauth");
    expect(scrubbed.SSH_AUTH_SOCK).toBe("/tmp/ssh.sock");
    expect(scrubbed.OPENAI_API_KEY).toBeUndefined();
    expect(scrubbed.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(scrubbed["9R_VAULT_KEY"]).toBeUndefined();
    expect(scrubbed.JWT_SECRET).toBeUndefined();
    expect(scrubbed.INITIAL_PASSWORD).toBeUndefined();
    expect(scrubbed.TAILSCALE_AUTHKEY).toBeUndefined();
    expect(scrubbed.NINEROUTER_CONTROL_PROXY_TOKEN).toBeUndefined();

    const withExtra = scrubChildEnv(sampleEnv, ["TAILSCALE_AUTHKEY"]);
    expect(withExtra.TAILSCALE_AUTHKEY).toBe("v6");
    expect(withExtra.OPENAI_API_KEY).toBeUndefined();
  });

  it("blocks external bind, tunnel enablement, and hook build drift cleanly", async () => {
    expect(isExternalAccessHardened({ requireLogin: false, requireApiKey: false })).toBe(false);
    expect(isExternalAccessHardened({ requireLogin: true, requireApiKey: false })).toBe(false);
    expect(isExternalAccessHardened({ requireLogin: true, requireApiKey: true })).toBe(true);
    expect(() => assertExternalAccessHardened({ requireLogin: true, requireApiKey: false })).toThrow(/requireLogin and requireApiKey/);

    const { enableTunnel } = await import("../../src/lib/tunnel/cloudflare/manager.js");
    const { enableTailscale } = await import("../../src/lib/tunnel/tailscale/manager.js");
    const { POST: postCloudflare } = await import("../../src/app/api/tunnel/enable/route.js");
    const { POST: postTailscale } = await import("../../src/app/api/tunnel/tailscale-enable/route.js");

    mockTunnelSettings.value = { requireLogin: false, requireApiKey: false };
    await expect(enableTunnel(20128)).rejects.toMatchObject({ code: "EXTERNAL_AUTH_REQUIRED" });
    await expect(enableTailscale(20128)).rejects.toMatchObject({ code: "EXTERNAL_AUTH_REQUIRED" });

    const cfRes = await postCloudflare();
    expect(cfRes.status).toBe(403);
    const tsRes = await postTailscale();
    expect(tsRes.status).toBe(403);

    const iso = createIsolatedTestEnv("deploy-safety-fuse-");
    try {
      const dbPath = path.join(iso.env.DATA_DIR, "db", "data.sqlite");
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const db = new DatabaseSync(dbPath);
      db.exec("CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);");
      db.prepare("INSERT INTO settings (id, data) VALUES (1, ?)").run(JSON.stringify({ requireLogin: false, requireApiKey: false }));
      db.close();

      expect(assertExternalBindAllowed("127.0.0.1", iso.env.DATA_DIR).ok).toBe(true);
      expect(assertExternalBindAllowed("0.0.0.0", iso.env.DATA_DIR)).toMatchObject({ ok: false, reason: "EXTERNAL_AUTH_REQUIRED" });

      const db2 = new DatabaseSync(dbPath);
      db2.prepare("UPDATE settings SET data = ? WHERE id = 1").run(JSON.stringify({ requireLogin: true, requireApiKey: true }));
      db2.close();
      expect(assertExternalBindAllowed("0.0.0.0", iso.env.DATA_DIR).ok).toBe(true);

      const corruptDir = path.join(iso.rootDir, "corrupt-data");
      fs.mkdirSync(path.join(corruptDir, "db"), { recursive: true });
      fs.writeFileSync(path.join(corruptDir, "db", "data.sqlite"), "not-a-sqlite-db");
      expect(assertExternalBindAllowed("0.0.0.0", corruptDir)).toMatchObject({ ok: false, reason: "UNVERIFIED_AUTH_SETTINGS" });

      const repoRoot = path.join(iso.rootDir, "repo");
      fs.mkdirSync(path.join(repoRoot, "scripts"), { recursive: true });
      fs.mkdirSync(path.join(repoRoot, "rust", "agent-board-hook"), { recursive: true });
      fs.writeFileSync(path.join(repoRoot, "rust", "agent-board-hook", "Cargo.toml"), "[package]\nname='x'\n");
      fs.writeFileSync(path.join(repoRoot, "scripts", "agent-board-hook.py"), "#!/usr/bin/env python3\nprint('v2')\n");

      const installedPy = path.join(iso.env.HOME, ".local", "share", "9router", "agent-board", "agent-board-hook.py");
      fs.mkdirSync(path.dirname(installedPy), { recursive: true });
      fs.writeFileSync(installedPy, "#!/usr/bin/env python3\nprint('v1')\n", { mode: 0o755 });

      const prevRepoRoot = process.env.NINEROUTER_REPO_ROOT;
      process.env.NINEROUTER_REPO_ROOT = repoRoot;
      try {
        const driftedReport = await runDoctor({ homeDir: iso.env.HOME, dataDir: iso.env.DATA_DIR, noNetwork: true });
        const hookCheck = driftedReport.checks.find((c) => c.id === "rust_hooks");
        expect(hookCheck.status).toBe("warn");
        expect(hookCheck.details.drifted.length).toBe(1);

        fs.copyFileSync(path.join(repoRoot, "scripts", "agent-board-hook.py"), installedPy);
        const syncedReport = await runDoctor({ homeDir: iso.env.HOME, dataDir: iso.env.DATA_DIR, noNetwork: true });
        const syncedCheck = syncedReport.checks.find((c) => c.id === "rust_hooks");
        expect(syncedCheck.status).toBe("pass");
        expect(syncedCheck.details.drifted.length).toBe(0);
      } finally {
        if (prevRepoRoot === undefined) delete process.env.NINEROUTER_REPO_ROOT;
        else process.env.NINEROUTER_REPO_ROOT = prevRepoRoot;
      }
    } finally {
      iso.cleanup();
    }
  });

  it("retries git lock contention, skips gc.auto, sets GIT_OPTIONAL_LOCKS=0 for reads, and reaps stale lockfiles", async () => {
    const iso = createIsolatedTestEnv("git-lock-guard-");
    try {
      const repoDir = path.join(iso.rootDir, "repo");
      const gitDir = path.join(repoDir, ".git");
      fs.mkdirSync(gitDir, { recursive: true });
      const indexLock = path.join(gitDir, "index.lock");
      const packedLock = path.join(gitDir, "packed-refs.lock");
      fs.writeFileSync(indexLock, "");
      fs.writeFileSync(packedLock, "");

      const oldDate = new Date(Date.now() - 60_000);
      fs.utimesSync(indexLock, oldDate, oldDate);

      const skippedActive = cleanupStaleGitLock(repoDir, { isGitRunning: () => true });
      expect(skippedActive.removed).toEqual([]);
      expect(fs.existsSync(indexLock)).toBe(true);

      const cleaned = cleanupStaleGitLock(repoDir, { isGitRunning: () => false });
      expect(cleaned.removed).toEqual([indexLock]);
      expect(fs.existsSync(indexLock)).toBe(false);
      expect(fs.existsSync(packedLock)).toBe(true);

      const calls = [];
      let attempts = 0;
      const out = await execGitWithLockRetry(["worktree", "add", "--detach", "/tmp/x", "HEAD"], repoDir, {
        baseDelayMs: 1,
        isGitRunning: () => false,
        execFn: async (cmd, args, opts) => {
          calls.push({ cmd, args, env: opts.env });
          attempts += 1;
          if (attempts === 1) {
            const e = new Error("fatal: Unable to create '.git/index.lock': File exists.");
            e.stderr = "fatal: Unable to create '.git/index.lock': File exists.";
            throw e;
          }
          return { stdout: "ok\n" };
        },
      });
      expect(out).toBe("ok\n");
      expect(calls.length).toBe(2);
      expect(calls[0].args.slice(0, 2)).toEqual(["-c", "gc.auto=0"]);

      const readCalls = [];
      await execGitWithLockRetry(["status"], repoDir, {
        readOnly: true,
        execFn: async (cmd, args, opts) => {
          readCalls.push({ args, env: opts.env });
          return { stdout: "" };
        },
      });
      expect(readCalls[0].args).toEqual(["status"]);
      expect(readCalls[0].env.GIT_OPTIONAL_LOCKS).toBe("0");
    } finally {
      iso.cleanup();
    }
  });

  it("surfaces structured truncation errors for max_tokens/length broken tool JSON and maps length metadata", async () => {
    const o2cState = { toolCalls: new Map(), nextBlockIndex: 0 };
    openaiToClaudeResponse({
      id: "chatcmpl-trunc",
      model: "test-model",
      choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "fs_patch", arguments: '{"path":"a.js",' } }] } }],
    }, o2cState);
    const o2cFinish = openaiToClaudeResponse({
      id: "chatcmpl-trunc",
      model: "test-model",
      choices: [{ delta: {}, finish_reason: "length" }],
    }, o2cState);
    const o2cErr = o2cFinish.find((e) => e.type === "error");
    expect(o2cErr?.error?.code).toBe("tool_call_truncated");
    expect(o2cErr?.error?.message).toMatch(/fs_patch.*fs_batch/i);

    const c2oState = { toolCalls: new Map(), toolCallIndex: 0 };
    claudeToOpenAIResponse({ type: "message_start", message: { id: "msg_1", model: "claude" } }, c2oState);
    claudeToOpenAIResponse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "fs_patch" } }, c2oState);
    claudeToOpenAIResponse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"a":' } }, c2oState);
    const c2oFinish = claudeToOpenAIResponse({ type: "message_delta", delta: { stop_reason: "max_tokens" } }, c2oState);
    expect(c2oFinish[0]?.error?.code).toBe("tool_call_truncated");

    const respOut = translateNonStreamingResponse({
      id: "chatcmpl-len",
      model: "gpt-test",
      choices: [{ index: 0, message: { role: "assistant", content: "partial" }, finish_reason: "length" }],
    }, FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES);
    expect(respOut.status).toBe("incomplete");
    expect(respOut.incomplete_details).toEqual({ reason: "max_output_tokens" });

    const geminiLen = translateNonStreamingResponse({
      candidates: [{ content: { parts: [{ text: "cut" }] }, finishReason: "MAX_TOKENS" }],
    }, FORMATS.GEMINI, FORMATS.OPENAI);
    expect(geminiLen.choices[0].finish_reason).toBe("length");

    const claudeLen = translateNonStreamingResponse({
      id: "msg_cut",
      content: [{ type: "text", text: "cut" }],
      stop_reason: "max_tokens",
    }, FORMATS.CLAUDE, FORMATS.OPENAI);
    expect(claudeLen.choices[0].finish_reason).toBe("length");

    expect(detectTruncatedNonStreamingTools({
      choices: [{ finish_reason: "length", message: { tool_calls: [{ function: { name: "fs_patch", arguments: '{"x":' } }] } }],
    })).toEqual(["fs_patch"]);

    const r2oState = {};
    openaiResponsesToOpenAIResponse({ type: "response.created" }, r2oState);
    const incompleteChunk = openaiResponsesToOpenAIResponse({
      type: "response.incomplete",
      response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "function_call", name: "fs_patch", arguments: '{"broken":' }] },
    }, r2oState);
    expect(incompleteChunk?.error?.code).toBe("tool_call_truncated");

    const o2rState = {
      responseId: "resp_1",
      created: 1,
      model: "m",
      seq: 0,
      msgItemAdded: {},
      msgContentAdded: {},
      msgTextBuf: {},
      funcNames: { 0: "fs_patch" },
      funcCallIds: { 0: "call_1" },
      funcItemAdded: { 0: true },
      funcArgsBuf: { 0: '{"broken":' },
      funcArgsDone: {},
      funcItemDone: {},
    };
    const o2rEvents = openaiToOpenAIResponsesResponse({
      choices: [{ index: 0, delta: {}, finish_reason: "length" }],
    }, o2rState);
    expect(o2rEvents[0].event).toBe("response.failed");
    expect(o2rEvents[0].data.response.error.code).toBe("tool_call_truncated");

    const r2oDeltaState = {};
    openaiResponsesToOpenAIResponse({ type: "response.created" }, r2oDeltaState);
    openaiResponsesToOpenAIResponse({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", call_id: "call_delta", name: "fs_patch" },
    }, r2oDeltaState);
    openaiResponsesToOpenAIResponse({
      type: "response.function_call_arguments.delta",
      output_index: 0,
      delta: '{"path":"cut.js",',
    }, r2oDeltaState);
    const incompleteDeltaChunk = openaiResponsesToOpenAIResponse({
      type: "response.incomplete",
      response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
    }, r2oDeltaState);
    expect(incompleteDeltaChunk?.error?.code).toBe("tool_call_truncated");

    const agyFlushStream = createSSEStream({ mode: "translate", targetFormat: FORMATS.OPENAI, sourceFormat: FORMATS.ANTIGRAVITY });
    const agyWriter = agyFlushStream.writable.getWriter();
    const agyReader = agyFlushStream.readable.getReader();
    const agyChunks = [];
    const readAgy = (async () => {
      while (true) {
        const { done, value } = await agyReader.read();
        if (done) break;
        agyChunks.push(new TextDecoder().decode(value));
      }
    })();
    await agyWriter.write(new TextEncoder().encode('data: {"id":"chatcmpl-agy","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_agy","function":{"name":"fs_patch","arguments":"{\\"x\\":"}}]}}]}\n\n'));
    await agyWriter.close();
    await readAgy;
    expect(agyChunks.join("")).toContain("tool_call_truncated");

    const stream = createSSEStream({ mode: "passthrough", targetFormat: FORMATS.OPENAI, sourceFormat: FORMATS.OPENAI });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const chunks = [];
    const readAll = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(new TextDecoder().decode(value));
      }
    })();
    await writer.write(new TextEncoder().encode('data: {"id":"chatcmpl-1234","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"fs_patch","arguments":"{\\"a\\":"}}]}}]}\n\n'));
    await writer.write(new TextEncoder().encode('data: {"id":"chatcmpl-1234","choices":[{"index":0,"delta":{},"finish_reason":"length"}]}\n\n'));
    await writer.write(new TextEncoder().encode("data: [DONE]\n\n"));
    await writer.close();
    await readAll;
    const outputText = chunks.join("");
    expect(outputText).toContain("tool_call_truncated");
    expect(outputText).toContain("fs_patch");
  });

  it("housekeeps snapshots outside /tmp, old unreferenced CAS blobs, oversized logs, and exited agent PGIDs", () => {
    const iso = createIsolatedTestEnv("housekeeper-");
    try {
      const tmpIgnored = pruneReleaseSnapshots(path.join(os.tmpdir(), "9r-skip"));
      expect(tmpIgnored.skippedReason).toBe("tmp_root_ignored");

      const dataDir = iso.env.DATA_DIR;
      const snapRoot = path.join(iso.env.HOME, ".local", "share", "9router", "release-snapshots");
      for (let i = 0; i < 7; i += 1) {
        const dir = path.join(snapRoot, `snap-${i}`);
        fs.mkdirSync(dir, { recursive: true });
        const t = new Date(Date.now() - (10 - i) * 60_000);
        fs.utimesSync(dir, t, t);
      }
      const snapRes = pruneReleaseSnapshots(snapRoot, { keepCount: 5, tmpRoot: "/nonexistent-tmp-sentinel" });
      expect(snapRes.kept).toBe(5);
      expect(snapRes.removed.length).toBe(2);

      const shadowRoot = path.join(dataDir, "shadow-backup");
      const objectsDir = path.join(shadowRoot, "objects");
      const snapDateDir = path.join(shadowRoot, "20261129", "b1");
      fs.mkdirSync(objectsDir, { recursive: true });
      fs.mkdirSync(snapDateDir, { recursive: true });
      const refSha = "a".repeat(64);
      const staleSha = "b".repeat(64);
      const freshSha = "c".repeat(64);
      fs.writeFileSync(path.join(snapDateDir, "manifest.json"), JSON.stringify({ files: [{ sha256: refSha }] }));
      fs.writeFileSync(path.join(objectsDir, `${refSha}.blob`), "keep-ref");
      fs.writeFileSync(path.join(objectsDir, `${staleSha}.blob`), "drop-stale");
      fs.writeFileSync(path.join(objectsDir, `${freshSha}.blob`), "keep-fresh");
      const oldTime = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
      fs.utimesSync(path.join(objectsDir, `${refSha}.blob`), oldTime, oldTime);
      fs.utimesSync(path.join(objectsDir, `${staleSha}.blob`), oldTime, oldTime);

      const casRes = pruneUnreferencedCasBlobs(shadowRoot);
      expect(casRes.removed).toEqual([path.join(objectsDir, `${staleSha}.blob`)]);
      expect(fs.existsSync(path.join(objectsDir, `${refSha}.blob`))).toBe(true);
      expect(fs.existsSync(path.join(objectsDir, `${freshSha}.blob`))).toBe(true);

      const bigLog = path.join(dataDir, "chronos-events.jsonl");
      fs.writeFileSync(bigLog, "x".repeat(4096));
      const logRes = rotateOversizedLogs(dataDir, { maxBytes: 2048 });
      expect(logRes.rotated).toEqual([bigLog]);
      expect(fs.statSync(bigLog).size).toBe(0);
      expect(fs.statSync(`${bigLog}.1`).size).toBe(4096);

      const killedPids = [];
      const now = 1_700_000_000_000;
      const reapRes = reapStaleAgentProcessGroups([
        { pid: 40001, status: "done", last_heartbeat: now - 400_000, cmdLine: "node vitest" },
        { pid: 40002, status: "done", last_heartbeat: now - 60_000, cmdLine: "node vitest" },
        { pid: 40003, status: "active", last_heartbeat: now - 400_000, cmdLine: "node vitest" },
        { pid: 40004, status: "orphaned", orphaned_at: now - 400_000 },
      ], { now, killFn: (pid) => { killedPids.push(pid); return true; } });
      expect(reapRes.reaped).toEqual([40001]);
      expect(killedPids).toEqual([40001]);

      const pass = runHousekeepingPass({
        homeDir: iso.env.HOME,
        dataDir,
        snapshotRoot: snapRoot,
        shadowRoot,
      });
      expect(pass.resources.totalBytes).toBeGreaterThan(0);
    } finally {
      iso.cleanup();
    }
  });

  it("governs cargo/vitest/node resource budgets from /proc/meminfo and /proc/loadavg", () => {
    const healthy = computeResourceBudget({
      meminfoText: "MemTotal:       16384000 kB\nMemAvailable:    8192000 kB\n",
      loadavgText: "1.20 1.00 0.80 1/200 1234",
      cpuCount: 8,
    });
    expect(healthy.allowed).toBe(true);
    expect(healthy.vitestMaxWorkers).toBe(4);
    expect(healthy.cargoBuildJobs).toBe(4);
    expect(healthy.env.CARGO_BUILD_JOBS).toBe("4");
    expect(healthy.env.VITEST_MAX_WORKERS).toBe("4");
    expect(healthy.nodeOptions).toMatch(/^--max-old-space-size=\d+$/);

    const lowRam = computeResourceBudget({
      meminfoText: "MemTotal:       16384000 kB\nMemAvailable:    1638400 kB\n",
      loadavgText: "2.00 1.50 1.00 1/200 1234",
      cpuCount: 8,
    });
    expect(lowRam.allowed).toBe(false);
    expect(lowRam.reason).toMatch(/low_available_ram/);
    expect(lowRam.vitestMaxWorkers).toBe(1);
    expect(lowRam.cargoBuildJobs).toBe(1);

    const iso = createIsolatedTestEnv();
    try {
      expect(Number(iso.env.CARGO_BUILD_JOBS)).toBeGreaterThanOrEqual(1);
      expect(Number(iso.env.VITEST_MAX_WORKERS)).toBeGreaterThanOrEqual(1);
      expect(iso.env.NODE_OPTIONS).toContain("--max-old-space-size=");
    } finally {
      iso.cleanup();
    }
  });

  it("enforces SEC-01/SEC-10 dashboardGuard Origin/Sec-Fetch-Site/LOCAL_ONLY_PATHS, GEN5-SEC-01/02 route guards, and GEN5-BUG-03/05 cleanup", async () => {
    const { isLocalRequest, proxy } = await import("../../src/dashboardGuard.js");
    const peerToken = "guard-test-peer-token";
    const prevPeer = process.env.NINEROUTER_PEER_TOKEN;
    const prevPort = process.env.PORT;
    process.env.NINEROUTER_PEER_TOKEN = peerToken;
    process.env.PORT = "20128";
    mockTunnelSettings.value = { requireLogin: false };

    const makeGuardReq = (pathname, headers = {}) => ({
      nextUrl: { pathname, searchParams: new URL(`http://127.0.0.1:20128${pathname}`).searchParams },
      headers: new Headers({
        host: "127.0.0.1:20128",
        "x-9r-peer-token": peerToken,
        "x-9r-real-ip": "127.0.0.1",
        "x-9r-proto": "http",
        ...headers,
      }),
      cookies: { get: () => undefined },
      url: `http://127.0.0.1:20128${pathname}`,
    });

    try {
      expect(isLocalRequest(makeGuardReq("/v1/models"))).toBe(true);
      expect(isLocalRequest(makeGuardReq("/v1/models", { origin: "http://127.0.0.1:20128", "sec-fetch-site": "same-origin" }))).toBe(true);
      expect(isLocalRequest(makeGuardReq("/v1/models", { host: "localhost", origin: "http://localhost:80" }))).toBe(true);
      expect(isLocalRequest(makeGuardReq("/v1/models", { origin: "http://127.0.0.1:3000" }))).toBe(false);
      expect(isLocalRequest(makeGuardReq("/v1/models", { origin: "http://127.0.0.1:20128", "sec-fetch-site": "same-site" }))).toBe(false);
      expect(isLocalRequest(makeGuardReq("/v1/models", { "sec-fetch-site": "cross-site" }))).toBe(false);

      for (const localPath of [
        "/api/cli-tools/other",
        "/api/pxpipe/status",
        "/api/headroom/restart",
        "/api/headroom/extras",
        "/api/native-agents/auto-bisect",
        "/api/native-agents/ephemeral-state",
      ]) {
        const blocked = await proxy(makeGuardReq(localPath, { origin: "http://127.0.0.1:3000" }));
        expect(blocked.status).toBe(403);
      }

      const { spawnSync } = await import("node:child_process");
      const { POST: autoBisectPOST } = await import("../../src/app/api/native-agents/auto-bisect/route.js");
      const { POST: ephemeralPOST } = await import("../../src/app/api/native-agents/ephemeral-state/route.js");
      const { classifyFailureOrigin } = await import("../../src/lib/agents/autoBisect.js");
      const { allocateEphemeralStateSlot, reapExpiredStateSlots } = await import("../../src/lib/agents/ephemeralStateFork.js");

      const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), "9r-gen5-hardening-"));
      try {
        const gitRepo = path.join(tmpWork, "repo");
        fs.mkdirSync(gitRepo, { recursive: true });
        spawnSync("git", ["init"], { cwd: gitRepo, stdio: "ignore" });
        spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo, stdio: "ignore" });
        spawnSync("git", ["config", "user.name", "Test"], { cwd: gitRepo, stdio: "ignore" });
        fs.writeFileSync(path.join(gitRepo, "ok.test.mjs"), "import test from 'node:test'; test('ok', () => {});\n");
        spawnSync("git", ["add", "."], { cwd: gitRepo, stdio: "ignore" });
        spawnSync("git", ["commit", "-m", "init"], { cwd: gitRepo, stdio: "ignore" });

        const makeApiPost = (urlPath, body) =>
          new Request(`http://127.0.0.1:20128${urlPath}`, {
            method: "POST",
            headers: {
              host: "127.0.0.1:20128",
              origin: "http://127.0.0.1:20128",
              "x-9r-peer-token": peerToken,
              "x-9r-real-ip": "127.0.0.1",
              "x-9r-proto": "http",
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          });

        for (const badPayload of [
          { action: "classify", testCmd: "node", args: ["-e", "process.exit(0)"], cwd: gitRepo },
          { action: "classify", testCmd: "npx", args: ["--yes", "vitest", "run"], cwd: gitRepo },
          { action: "classify", testCmd: "npm", args: ["exec", "foo"], cwd: gitRepo },
          { action: "classify", testCmd: "pytest", args: ["a;rm"], cwd: gitRepo },
          { action: "classify", testCmd: "node", args: ["--test", "ok.test.mjs"], cwd: tmpWork },
        ]) {
          const res = await autoBisectPOST(makeApiPost("/api/native-agents/auto-bisect", badPayload));
          expect(res.status).toBe(400);
        }

        const okBisect = await autoBisectPOST(
          makeApiPost("/api/native-agents/auto-bisect", {
            action: "classify",
            testCmd: "node",
            args: ["--test", "ok.test.mjs"],
            cwd: gitRepo,
            reruns: 1,
          })
        );
        expect(okBisect.status).toBe(200);

        fs.writeFileSync(path.join(gitRepo, "ok.test.mjs"), "import test from 'node:test'; test('fail', () => { throw new Error('boom'); });\n");
        const batchRes = await classifyFailureOrigin({
          testCmd: "node",
          args: ["--test", "ok.test.mjs"],
          cwd: gitRepo,
          baseRef: "HEAD",
          reruns: 2,
        });
        expect(batchRes.classification).toBe("REGRESSION");
        const wtList = spawnSync("git", ["-C", gitRepo, "worktree", "list", "--porcelain"], { encoding: "utf8" });
        expect(wtList.stdout.match(/^worktree /gm)?.length).toBe(1);

        const outsideRes = await ephemeralPOST(
          makeApiPost("/api/native-agents/ephemeral-state", {
            action: "allocate",
            sessionId: "s-bad",
            rootDir: tmpWork,
          })
        );
        expect(outsideRes.status).toBe(400);

        const confinedRoot = path.join(fs.realpathSync(os.tmpdir()), "9router-ephemeral-state", `test-${Date.now()}`);
        try {
          const allocRes = await ephemeralPOST(
            makeApiPost("/api/native-agents/ephemeral-state", {
              action: "allocate",
              sessionId: "s-ok",
              rootDir: confinedRoot,
            })
          );
          expect(allocRes.status).toBe(200);
          const allocJson = await allocRes.json();

          const decoyFile = path.join(tmpWork, "decoy.txt");
          fs.writeFileSync(decoyFile, "keep");
          const relRes = await ephemeralPOST(
            makeApiPost("/api/native-agents/ephemeral-state", {
              action: "release",
              slot: allocJson.slot.slot,
              rootDir: confinedRoot,
              sessionId: "s-ok",
              lockPath: decoyFile,
              slotDir: tmpWork,
              cleanDir: true,
            })
          );
          expect(relRes.status).toBe(200);
          expect(fs.existsSync(decoyFile)).toBe(true);

          const staleSlot = allocateEphemeralStateSlot({
            sessionId: "s-stale",
            rootDir: confinedRoot,
            ttlMs: 10,
            now: 1000,
          });
          fs.writeFileSync(path.join(staleSlot.slotDir, "artifact.txt"), "stale");
          const reaped = reapExpiredStateSlots(confinedRoot, 5000);
          expect(reaped.count).toBe(1);
          expect(fs.existsSync(staleSlot.slotDir)).toBe(false);
          expect(fs.readdirSync(confinedRoot).filter((f) => f.includes(".reaping."))).toEqual([]);
        } finally {
          fs.rmSync(confinedRoot, { recursive: true, force: true });
        }
      } finally {
        fs.rmSync(tmpWork, { recursive: true, force: true });
      }
    } finally {
      if (prevPeer === undefined) delete process.env.NINEROUTER_PEER_TOKEN;
      else process.env.NINEROUTER_PEER_TOKEN = prevPeer;
      if (prevPort === undefined) delete process.env.PORT;
      else process.env.PORT = prevPort;
    }
  });
});
