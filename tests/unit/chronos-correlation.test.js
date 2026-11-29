import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/agents/agentBoard", () => ({
  listAgents: vi.fn().mockResolvedValue([]),
}));

const sessionManager = await import("../../open-sse/utils/sessionManager.js");
const vault = await import("@/lib/prompts/promptVault");
const { __test__: repoTest } = await import("@/lib/db/repos/requestDetailsRepo.js");

describe("Chronos correlation", () => {
  let tmpDir;
  let dbPath;
  let spoolPath;
  let disabledPath;

  const origChronos = process.env.CHRONOS_ENABLED;
  const origCapturePrompts = process.env.CHRONOS_CAPTURE_PROMPTS;
  const origDb = process.env.NINEROUTER_PROMPT_DB_PATH;
  const origSpool = process.env.NINEROUTER_PROMPT_SPOOL_PATH;
  const origDisabled = process.env.NINEROUTER_PROMPT_DISABLED_PATH;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-chronos-"));
    dbPath = path.join(tmpDir, "prompt-history.sqlite");
    spoolPath = path.join(tmpDir, "prompt-spool.jsonl");
    disabledPath = path.join(tmpDir, "prompt-vault.disabled");
    process.env.NINEROUTER_PROMPT_DB_PATH = dbPath;
    process.env.NINEROUTER_PROMPT_SPOOL_PATH = spoolPath;
    process.env.NINEROUTER_PROMPT_DISABLED_PATH = disabledPath;
    delete process.env.CHRONOS_ENABLED;
    delete process.env.CHRONOS_CAPTURE_PROMPTS;
    sessionManager.clearSessionStore();
  });

  afterEach(() => {
    vault.closePromptVaultDb();
    if (origChronos === undefined) delete process.env.CHRONOS_ENABLED;
    else process.env.CHRONOS_ENABLED = origChronos;
    if (origCapturePrompts === undefined) delete process.env.CHRONOS_CAPTURE_PROMPTS;
    else process.env.CHRONOS_CAPTURE_PROMPTS = origCapturePrompts;
    if (origDb === undefined) delete process.env.NINEROUTER_PROMPT_DB_PATH;
    else process.env.NINEROUTER_PROMPT_DB_PATH = origDb;
    if (origSpool === undefined) delete process.env.NINEROUTER_PROMPT_SPOOL_PATH;
    else process.env.NINEROUTER_PROMPT_SPOOL_PATH = origSpool;
    if (origDisabled === undefined) delete process.env.NINEROUTER_PROMPT_DISABLED_PATH;
    else process.env.NINEROUTER_PROMPT_DISABLED_PATH = origDisabled;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("stays off by default when CHRONOS_ENABLED is absent", () => {
    expect(sessionManager.isChronosEnabled()).toBe(false);
    expect(sessionManager.createChronosTraceContext({ sessionId: "sess-1" })).toBeNull();
    expect(
      vault.recordChronosCorrelation({
        traceId: "tr-1",
        sessionId: "sess-1",
        turnSeq: 1,
        turnKnown: true,
      })
    ).toEqual({ skipped: true, reason: "chronos_disabled" });
    expect(
      repoTest.sanitizeChronosMeta({
        traceId: "tr-1",
        chronos: { traceId: "tr-1", sessionId: "sess-1", turnSeq: 1, turnKnown: true },
      })
    ).toBeUndefined();
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it("issues opaque per-request traceIds and never fabricates turn ordering", () => {
    process.env.CHRONOS_ENABLED = "1";
    const c1 = sessionManager.createChronosTraceContext({
      headers: { "x-session-id": "sess-a", "x-client-request-id": "client-forged" },
      body: { messages: [{ role: "user", content: "hello" }] },
    });
    const c2 = sessionManager.createChronosTraceContext({
      headers: { "x-session-id": "sess-a", "x-client-request-id": "client-forged" },
      body: { messages: [{ role: "user", content: "hello" }] },
    });

    expect(c1.traceId).toBeTruthy();
    expect(c2.traceId).toBeTruthy();
    expect(c1.traceId).not.toBe(c2.traceId);
    expect(c1.traceId).not.toBe("client-forged");
    expect(c1.sessionId).toBe("sess-a");
    expect(c1.turnSeq).toBeNull();
    expect(c1.turnKnown).toBe(false);
  });

  it("correlates multiple requests and retries from one user turn to existing session/seq across restarts", () => {
    process.env.CHRONOS_ENABLED = "1";
    process.env.CHRONOS_CAPTURE_PROMPTS = "1";
    const sessionId = "sess-turn-1";

    const t1 = sessionManager.createChronosTraceContext({ sessionId });
    const p1 = vault.capturePromptFromChat({
      client: "api",
      sessionId,
      model: "openai/gpt-5",
      body: { messages: [{ role: "user", content: "Inspect repository layout" }] },
    });
    expect(p1.inserted).toBe(true);
    expect(p1.seq).toBe(1);

    vault.recordChronosCorrelation({
      traceId: t1.traceId,
      sessionId: p1.sessionId,
      turnSeq: p1.seq,
      turnEntryId: p1.id,
      turnKnown: true,
      client: "api",
      model: "openai/gpt-5",
    });

    const t2 = sessionManager.createChronosTraceContext({ sessionId });
    const p2 = vault.capturePromptFromChat({
      client: "api",
      sessionId,
      model: "openai/gpt-5",
      body: {
        messages: [
          { role: "user", content: "Inspect repository layout" },
          { role: "assistant", content: [{ type: "tool_use", id: "tool_1", name: "ls", input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "tool_1", content: "src/" }] },
        ],
      },
    });
    expect(p2.inserted).toBe(false);
    expect(p2.deduped).toBe(true);
    expect(p2.seq).toBe(1);
    expect(p2.id).toBe(p1.id);

    vault.recordChronosCorrelation({
      traceId: t2.traceId,
      sessionId: p2.sessionId,
      turnSeq: p2.seq,
      turnEntryId: p2.id,
      turnKnown: true,
      client: "api",
      model: "openai/gpt-5",
      isRetry: false,
    });

    const tRetry = sessionManager.createChronosTraceContext({ sessionId, isRetry: true });
    vault.recordChronosCorrelation({
      traceId: tRetry.traceId,
      sessionId: p2.sessionId,
      turnSeq: p2.seq,
      turnEntryId: p2.id,
      turnKnown: true,
      client: "api",
      model: "openai/gpt-5",
      isRetry: true,
    });

    vault.closePromptVaultDb();

    const t3 = sessionManager.createChronosTraceContext({ sessionId });
    const p3 = vault.capturePromptFromChat({
      client: "api",
      sessionId,
      model: "openai/gpt-5",
      body: {
        messages: [
          { role: "user", content: "Inspect repository layout" },
          { role: "user", content: "Now summarize the findings" },
        ],
      },
    });
    expect(p3.inserted).toBe(true);
    expect(p3.seq).toBe(2);

    vault.recordChronosCorrelation({
      traceId: t3.traceId,
      sessionId: p3.sessionId,
      turnSeq: p3.seq,
      turnEntryId: p3.id,
      turnKnown: true,
      client: "api",
      model: "openai/gpt-5",
    });

    const turn1Traces = vault.listChronosTracesForTurn({ sessionId, turnSeq: 1 });
    expect(turn1Traces.map((r) => r.traceId)).toEqual([t1.traceId, t2.traceId, tRetry.traceId]);
    expect(turn1Traces[2].isRetry).toBe(true);
    expect(vault.getChronosTrace(t3.traceId)?.turnSeq).toBe(2);
  });

  it("keeps unknown turns unknown and resolves existing turns read-only", () => {
    process.env.CHRONOS_ENABLED = "1";
    const sessionId = "sess-hook";

    const missing = vault.findExistingPromptTurn({
      sessionId,
      body: { messages: [{ role: "user", content: "Not recorded yet" }] },
    });
    expect(missing).toBeNull();

    const unknownTrace = sessionManager.createChronosTraceContext({ sessionId });
    const recordedUnknown = vault.recordChronosCorrelation({
      traceId: unknownTrace.traceId,
      sessionId,
      turnSeq: null,
      turnKnown: false,
      client: "claude",
    });
    expect(recordedUnknown.turnKnown).toBe(false);
    expect(recordedUnknown.turnSeq).toBeNull();
    expect(vault.getChronosTrace(unknownTrace.traceId)).toMatchObject({
      traceId: unknownTrace.traceId,
      sessionId,
      turnSeq: null,
      turnKnown: false,
    });

    vault.recordPrompt({
      sessionId,
      client: "claude",
      promptText: "Hook captured prompt",
    });
    const found = vault.findExistingPromptTurn({
      sessionId,
      body: { messages: [{ role: "user", content: "Hook captured prompt" }] },
    });
    expect(found).toMatchObject({ sessionId, seq: 1 });
  });

  it("sanitizes Chronos metadata in requestDetailsRepo without copying sensitive fields", () => {
    process.env.CHRONOS_ENABLED = "1";
    const sanitized = repoTest.sanitizeChronosMeta({
      chronos: {
        traceId: "tr-safe-1",
        causalParentId: "tr-parent-1",
        sessionId: "sess-1",
        turnSeq: 2,
        turnKnown: true,
        isRetry: false,
        headers: { authorization: "Bearer secret" },
        promptText: "secret prompt",
        reasoning: "internal chain",
        messages: [{ role: "user", content: "secret" }],
      },
    });
    expect(sanitized).toEqual({
      traceId: "tr-safe-1",
      causalParentId: "tr-parent-1",
      sessionId: "sess-1",
      turnSeq: 2,
      turnKnown: true,
      isRetry: false,
    });
  });
});
