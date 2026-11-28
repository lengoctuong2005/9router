import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.hoisted(() => {
  const mod = process.getBuiltinModule("node:fs");
  const osMod = process.getBuiltinModule("node:os");
  const pathMod = process.getBuiltinModule("node:path");
  const root = mod.mkdtempSync(pathMod.join(osMod.tmpdir(), "chronos-e2e-hoisted-"));
  process.env.HOME = root;
  process.env.DATA_DIR = pathMod.join(root, "data");
});
import { applyRestore, backup, previewRestore, putCasBlob } from "@/lib/agents/shadowBackup.js";
import { resetAccountConcurrency, acquireAccountSlot } from "@/sse/services/accountConcurrency.js";
import { runSafeArenaComparison } from "@/sse/services/systemoneRouter.js";
import { buildRequestDetail } from "../../open-sse/handlers/chatCore/requestDetail.js";
import { closeAgentBoardDb, getFlightRecorderTimeline, listFlightRecorderSessions, registerAgent } from "@/lib/agents/agentBoard.js";
import * as vault from "@/lib/prompts/promptVault.js";

describe("Chronos E2E integration & security hardening", () => {
  let tmpDir;
  let fakeHome;
  let workDir;
  let enabledEnv;
  const origChronos = process.env.CHRONOS_ENABLED;
  const origAllowlist = process.env.CHRONOS_ARENA_ALLOWLIST;
  const origPromptDb = process.env.NINEROUTER_PROMPT_DB_PATH;
  const origPromptDisabled = process.env.NINEROUTER_PROMPT_DISABLED_PATH;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronos-e2e-"));
    fakeHome = path.join(tmpDir, "home");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    enabledEnv = { HOME: fakeHome, NATIVE_CONTROL_HOME: fakeHome, CHRONOS_ENABLED: "1" };
    resetAccountConcurrency();
  });

  afterEach(async () => {
    await closeAgentBoardDb();
    vault.closePromptVaultDb();
    resetAccountConcurrency();
    if (origChronos === undefined) delete process.env.CHRONOS_ENABLED;
    else process.env.CHRONOS_ENABLED = origChronos;
    if (origAllowlist === undefined) delete process.env.CHRONOS_ARENA_ALLOWLIST;
    else process.env.CHRONOS_ARENA_ALLOWLIST = origAllowlist;
    if (origPromptDb === undefined) delete process.env.NINEROUTER_PROMPT_DB_PATH;
    else process.env.NINEROUTER_PROMPT_DB_PATH = origPromptDb;
    if (origPromptDisabled === undefined) delete process.env.NINEROUTER_PROMPT_DISABLED_PATH;
    else process.env.NINEROUTER_PROMPT_DISABLED_PATH = origPromptDisabled;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("blocks ancestor symlink escapes and restores via CAS entries", () => {
    const outsideDir = path.join(tmpDir, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(outsideFile, "do-not-touch");

    const subDir = path.join(workDir, "sub");
    fs.mkdirSync(subDir, { recursive: true });
    const nestedFile = path.join(subDir, "target.txt");
    fs.writeFileSync(nestedFile, "v1\n");

    const bk = backup([nestedFile], { env: enabledEnv, now: 1_700_000_000_000 });
    fs.rmSync(subDir, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, subDir);

    const preview = previewRestore(bk.id, { env: enabledEnv, workspaceRoot: workDir });
    expect(preview.canApply).toBe(false);
    expect(preview.entries[0].status).toBe("conflict");
    expect(preview.entries[0].reason).toBe("symlink_target");

    const appliedEsc = applyRestore(bk.id, { env: enabledEnv, workspaceRoot: workDir, ownerAction: true });
    expect(appliedEsc.ok).toBe(false);
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("do-not-touch");

    const realFile = path.join(workDir, "cas-file.txt");
    const v1 = Buffer.from("cas-v1\n");
    const v2 = Buffer.from("cas-v2\n");
    fs.writeFileSync(realFile, v2);
    const casRes = putCasBlob(v1, enabledEnv);
    const v2Sha = crypto.createHash("sha256").update(v2).digest("hex");

    const casApply = applyRestore("cas", {
      env: enabledEnv,
      workspaceRoot: workDir,
      ownerAction: "restore_cas",
      casEntries: [{ path: realFile, sha256: casRes.sha256, expectedCurrentSha256: v2Sha }],
    });
    expect(casApply.ok).toBe(true);
    expect(fs.readFileSync(realFile, "utf8")).toBe("cas-v1\n");
  });

  it("enforces gateway concurrency, circuit breaker, and refreshToken cancellation in Arena", async () => {
    const slot = acquireAccountSlot("conn-1", 1);
    expect(slot.acquired).toBe(true);

    const concRes = await runSafeArenaComparison({
      prompt: "Check concurrency",
      models: ["openai/gpt-4o", "anthropic/claude-sonnet-4"],
      consentEgress: true,
      dispatchModel: async () => ({ success: true, output: "ok" }),
      resolveModel: async (m) => ({ provider: m.split("/")[0], model: m.split("/")[1] }),
      getCredentials: async (p) => ({ connectionId: p === "openai" ? "conn-1" : "conn-2" }),
      getDisabled: async () => ({}),
      env: {
        CHRONOS_ENABLED: "1",
        CHRONOS_ARENA_ALLOWLIST: "openai/gpt-4o,anthropic/claude-sonnet-4",
        MAX_CONCURRENT_PER_ACCOUNT: "1",
      },
    });
    slot.release();
    expect(concRes.ok).toBe(true);
    expect(concRes.results.find((r) => r.model === "openai/gpt-4o")?.status).toBe(429);
    expect(concRes.results.find((r) => r.model === "anthropic/claude-sonnet-4")?.ok).toBe(true);

    const slowRefreshRes = await runSafeArenaComparison({
      prompt: "Check refresh timeout",
      models: ["openai/gpt-4o", "anthropic/claude-sonnet-4"],
      timeoutMs: 500,
      consentEgress: true,
      refreshToken: () => new Promise(() => {}),
      dispatchModel: async () => ({ success: true, output: "never" }),
      resolveModel: async (m) => ({ provider: m.split("/")[0], model: m.split("/")[1] }),
      getCredentials: async () => ({ connectionId: "conn-timeout" }),
      getDisabled: async () => ({}),
      env: {
        CHRONOS_ENABLED: "1",
        CHRONOS_ARENA_ALLOWLIST: "openai/gpt-4o,anthropic/claude-sonnet-4",
      },
    });
    expect(slowRefreshRes.cancelled).toBe(true);
    expect(slowRefreshRes.results.every((r) => r.cancelled === true)).toBe(true);
  });

  it("preserves chronos trace in buildRequestDetail and merges hook JSONL in Flight Recorder timeline", async () => {
    const detail = buildRequestDetail(
      { provider: "openai", model: "gpt-4o", request: { model: "gpt-4o" } },
      { clientRawRequest: { headers: {}, chronos: { traceId: "tr-123", sessionId: "sess-1", turnSeq: 2, turnKnown: true } } }
    );
    expect(detail.chronos).toEqual({
      traceId: "tr-123",
      sessionId: "sess-1",
      turnSeq: 2,
      turnKnown: true,
    });

    const dbPath = path.join(tmpDir, "agent-board.sqlite");
    const eventsPath = path.join(tmpDir, "chronos-events.jsonl");
    await registerAgent(
      { sessionId: "sess-hook", harness: "claude", model: "claude-sonnet", status: "active" },
      { dbPath, now: 1_700_000_000_000 }
    );
    fs.writeFileSync(
      eventsPath,
      `${JSON.stringify({
        ts: "2026-11-29T00:00:00.000Z",
        harness: "claude",
        sessionId: "sess-hook",
        tool: "Edit",
        op: "edit",
        targets: ["src/app.js"],
        casSnapshots: [{ path: "src/app.js", sha256: "a".repeat(64) }],
      })}\n`
    );

    const sessions = await listFlightRecorderSessions({}, { dbPath, chronosEventsPath: eventsPath, env: enabledEnv });
    expect(sessions.sessions[0].hookEventCount).toBe(1);

    const timeline = await getFlightRecorderTimeline(
      { sessionId: "sess-hook" },
      { dbPath, chronosEventsPath: eventsPath, env: enabledEnv }
    );
    expect(timeline.exists).toBe(true);
    expect(timeline.events.some((e) => e.kind === "hook_edit" && e.source === "hook")).toBe(true);
  });

  it("shows gateway metadata on the session timeline even when the prompt vault is disabled", async () => {
    process.env.CHRONOS_ENABLED = "1";
    process.env.NINEROUTER_PROMPT_DB_PATH = path.join(tmpDir, "prompts.sqlite");
    process.env.NINEROUTER_PROMPT_DISABLED_PATH = path.join(tmpDir, "prompt-vault.disabled");
    fs.writeFileSync(process.env.NINEROUTER_PROMPT_DISABLED_PATH, "disabled\n");

    const skippedCapture = vault.capturePromptFromChat({
      client: "api",
      sessionId: "sess-meta",
      model: "openai/gpt-4o",
      body: { input: [{ role: "user", content: "sensitive prompt body" }] },
    });
    expect(skippedCapture).toEqual({ skipped: true, reason: "disabled" });

    const corr = vault.recordChronosCorrelation({
      traceId: "tr-meta-only",
      sessionId: "sess-meta",
      turnSeq: null,
      turnKnown: false,
      client: "api",
      model: "openai/gpt-4o",
    });
    expect(corr.recorded).toBe(true);
    expect(vault.getChronosTrace("tr-meta-only")?.traceId).toBe("tr-meta-only");
    const timeline = await getFlightRecorderTimeline({ sessionId: "sess-meta" }, {
      dbPath: path.join(tmpDir, "board.sqlite"),
      env: { ...enabledEnv, NINEROUTER_PROMPT_DB_PATH: process.env.NINEROUTER_PROMPT_DB_PATH },
    });
    expect(timeline.events).toContainEqual(expect.objectContaining({ source: "gateway", traceId: "tr-meta-only", turnSeq: null }));
    expect(JSON.stringify(timeline)).not.toContain("sensitive prompt body");
  });
});
