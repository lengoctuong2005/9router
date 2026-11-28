import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockAuthorizeAdminRequest = vi.fn();
vi.hoisted(() => {
  const mod = process.getBuiltinModule("node:fs");
  const osMod = process.getBuiltinModule("node:os");
  const pathMod = process.getBuiltinModule("node:path");
  const root = mod.mkdtempSync(pathMod.join(osMod.tmpdir(), "chronos-api-hoisted-"));
  process.env.HOME = root;
  process.env.DATA_DIR = pathMod.join(root, "data");
});

vi.mock("@/lib/auth/nativeAdminGuard", () => ({
  NO_STORE_HEADERS: { "Cache-Control": "no-store" },
  jsonResponse: (body, status = 200) =>
    NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } }),
  authorizeAdminRequest: (...args) => mockAuthorizeAdminRequest(...args),
}));

import {
  addClaims,
  closeAgentBoardDb,
  recordAudit,
  recordChronosFeedback,
  recordFileEvent,
  registerAgent,
} from "@/lib/agents/agentBoard";
import { orderModelsByChoice } from "open-sse/services/systemoneRouter.js";
import { runSafeArenaComparison } from "@/sse/services/systemoneRouter";
import { GET as getFlightRecorder, POST as postFlightRecorder } from "@/app/api/flight-recorder/route";
import { GET as getFlightRecorderBundle } from "@/app/api/flight-recorder/bundle/route";
import { POST as postFlightRecorderArena } from "@/app/api/flight-recorder/arena/route";
import { POST as postFlightRestore } from "@/app/api/flight-recorder/restore/route";

function makeDummySecret() {
  return ["sk", "mocktest1234567890"].join("-");
}

function makeRequest(url, { method = "GET", body = undefined, headers = {}, signal = undefined } = {}) {
  const reqHeaders = new Headers(headers);
  if (body !== undefined && !reqHeaders.has("content-type")) {
    reqHeaders.set("content-type", "application/json");
  }
  return new Request(url, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });
}

describe("Chronos flight-recorder API & safe arena", () => {
  let tempDir;
  let dbPath;
  let prevBoardDb;
  let prevChronos;
  let prevAllowlist;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronos-api-test-"));
    dbPath = path.join(tempDir, "agent-board.db");
    prevBoardDb = process.env.AGENT_BOARD_DB;
    prevChronos = process.env.CHRONOS_ENABLED;
    prevAllowlist = process.env.CHRONOS_ARENA_ALLOWLIST;
    process.env.AGENT_BOARD_DB = dbPath;
    process.env.CHRONOS_ENABLED = "1";
    delete process.env.CHRONOS_ARENA_ALLOWLIST;
    mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
  });

  afterEach(async () => {
    await closeAgentBoardDb({ dbPath });
    if (prevBoardDb === undefined) delete process.env.AGENT_BOARD_DB;
    else process.env.AGENT_BOARD_DB = prevBoardDb;
    if (prevChronos === undefined) delete process.env.CHRONOS_ENABLED;
    else process.env.CHRONOS_ENABLED = prevChronos;
    if (prevAllowlist === undefined) delete process.env.CHRONOS_ARENA_ALLOWLIST;
    else process.env.CHRONOS_ARENA_ALLOWLIST = prevAllowlist;
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("keeps web restore preview-only and rejects caller-selected destinations", async () => {
    const post = (body) => postFlightRestore(makeRequest("http://localhost/api/flight-recorder/restore", { method: "POST", body }));
    expect((await post({ mode: "apply", ownerAction: true })).status).toBe(409);
    expect((await post({ id: "1234567890abcdef", workspaceRoot: tempDir })).status).toBe(400);
    expect((await post({ mode: "preview", casEntries: [] })).status).toBe(400);
    expect(mockAuthorizeAdminRequest).toHaveBeenCalledTimes(3);
  });

  it("fails closed on all endpoints when CHRONOS_ENABLED is absent", async () => {
    delete process.env.CHRONOS_ENABLED;

    const r1 = await getFlightRecorder(makeRequest("http://localhost:20128/api/flight-recorder"));
    expect(r1.status).toBe(503);
    expect(r1.headers.get("cache-control")).toBe("no-store");

    const r2 = await getFlightRecorderBundle(makeRequest("http://localhost:20128/api/flight-recorder/bundle?sessionId=s1"));
    expect(r2.status).toBe(503);
    expect(r2.headers.get("cache-control")).toBe("no-store");

    const r3 = await postFlightRecorderArena(
      makeRequest("http://localhost:20128/api/flight-recorder/arena", {
        method: "POST",
        body: { prompt: "hi", models: ["openai/gpt-4o", "anthropic/claude-sonnet-4"], consentEgress: true },
      })
    );
    expect(r3.status).toBe(503);
    expect(r3.headers.get("cache-control")).toBe("no-store");

    const fb = await recordChronosFeedback({ sessionId: "s1", model: "openai/gpt-4o", verifiedResult: "pass" });
    expect(fb).toEqual({ recorded: false, reason: "chronos_disabled" });
  });

  it("enforces admin-only access on all endpoints", async () => {
    mockAuthorizeAdminRequest.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Dashboard authentication required" }, { status: 401, headers: { "Cache-Control": "no-store" } }),
    });

    const r1 = await getFlightRecorder(makeRequest("http://localhost:20128/api/flight-recorder"));
    expect(r1.status).toBe(401);

    const r2 = await getFlightRecorderBundle(makeRequest("http://localhost:20128/api/flight-recorder/bundle?sessionId=s1"));
    expect(r2.status).toBe(401);

    const r3 = await postFlightRecorderArena(
      makeRequest("http://localhost:20128/api/flight-recorder/arena", {
        method: "POST",
        body: { prompt: "hi", models: ["a/1", "b/2"], consentEgress: true },
      })
    );
    expect(r3.status).toBe(401);
  });

  it("lists sanitized session summaries and validates bounded pagination", async () => {
    await registerAgent({
      sessionId: "sess-alpha",
      harness: "claude",
      model: "claude-sonnet",
      cwd: tempDir,
      projectRoot: tempDir,
      task: `secret ${makeDummySecret()} task`,
      now: 1000,
    });
    await recordFileEvent(
      {
        sessionId: "sess-alpha",
        path: path.join(tempDir, "src/index.js"),
        op: "edit",
        linesChanged: 12,
        ts: 1100,
        turnSeq: 1,
        traceId: "trace-1",
      },
      { env: process.env }
    );

    const res = await getFlightRecorder(makeRequest("http://localhost:20128/api/flight-recorder?limit=10&offset=0"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const json = await res.json();
    expect(json.sessions).toHaveLength(1);
    expect(json.sessions[0].sessionId).toBe("sess-alpha");
    expect(json.sessions[0].eventCount).toBe(1);
    expect(json.sessions[0].task).toBeUndefined();
    expect(json.sessions[0].cwd).toBeUndefined();

    const badLimit = await getFlightRecorder(makeRequest("http://localhost:20128/api/flight-recorder?limit=999"));
    expect(badLimit.status).toBe(400);

    const badOffset = await getFlightRecorder(makeRequest("http://localhost:20128/api/flight-recorder?offset=-1"));
    expect(badOffset.status).toBe(400);
  });

  it("returns sanitized timeline with explicit missing evidence and 404 for unknown session", async () => {
    await registerAgent({
      sessionId: "sess-timeline",
      harness: "gemini",
      model: "gemini-3.8-flash",
      cwd: tempDir,
      projectRoot: tempDir,
      now: 2000,
    });
    await recordFileEvent(
      {
        sessionId: "sess-timeline",
        path: path.join(tempDir, "app.js"),
        op: "write",
        linesChanged: 5,
        ts: 2100,
        turnSeq: 1,
        traceId: "tr-abc",
      },
      { env: process.env }
    );
    await recordAudit({ action: "takeover", sessionId: "sess-timeline", details: { token: makeDummySecret() }, ts: 2200 });

    const res = await getFlightRecorder(makeRequest("http://localhost:20128/api/flight-recorder?sessionId=sess-timeline"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.sessionId).toBe("sess-timeline");
    expect(data.events).toHaveLength(2);
    expect(data.events[0]).toMatchObject({
      kind: "file_write",
      ts: 2100,
      turnSeq: 1,
      traceId: "tr-abc",
      linesChanged: 5,
    });
    expect(data.events[1]).toEqual({
      kind: "audit_takeover",
      ts: 2200,
      turnSeq: null,
      traceId: null,
    });
    expect(data.partial).toBe(true);
    expect(data.missingEvidence).toContain("turn_seq");
    expect(data.missingEvidence).toContain("trace_id");

    const missing = await getFlightRecorder(makeRequest("http://localhost:20128/api/flight-recorder?sessionId=does-not-exist"));
    expect(missing.status).toBe(404);
    const missingJson = await missing.json();
    expect(missingJson.missingEvidence).toContain("session_not_found");
  });

  it("returns metadata-only allowlisted bundle without arbitrary disk reads", async () => {
    await registerAgent({
      sessionId: "sess-bundle",
      harness: "claude",
      model: "claude-sonnet",
      cwd: tempDir,
      projectRoot: tempDir,
      now: 3000,
    });
    const ghostFile = path.join(tempDir, "nonexistent-on-disk.js");
    await addClaims("sess-bundle", [ghostFile], { kind: "editing", intent: `secret ${makeDummySecret()}`, now: 3050 });
    await recordFileEvent(
      {
        sessionId: "sess-bundle",
        path: ghostFile,
        op: "edit",
        linesChanged: 3,
        ts: 3100,
        turnSeq: 2,
        traceId: "tr-bundle",
      },
      { env: process.env }
    );

    const res = await getFlightRecorderBundle(makeRequest("http://localhost:20128/api/flight-recorder/bundle?sessionId=sess-bundle"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const bundle = await res.json();
    expect(bundle.redacted).toBe(true);
    expect(bundle.sessionId).toBe("sess-bundle");
    expect(bundle.claims).toHaveLength(1);
    expect(bundle.claims[0].intent).toBeUndefined();
    expect(bundle.events).toHaveLength(1);
    expect(bundle.partial).toBe(false);
    expect(bundle.missingEvidence).toEqual([]);

    const noId = await getFlightRecorderBundle(makeRequest("http://localhost:20128/api/flight-recorder/bundle"));
    expect(noId.status).toBe(400);
  });

  it("enforces consent, transcript rejection, model bounds, and fail-closed routing on arena", async () => {
    const noConsent = await postFlightRecorderArena(
      makeRequest("http://localhost:20128/api/flight-recorder/arena", {
        method: "POST",
        body: { prompt: "Compare models", models: ["openai/gpt-4o", "anthropic/claude-sonnet-4"] },
      })
    );
    expect(noConsent.status).toBe(403);
    const noConsentJson = await noConsent.json();
    expect(noConsentJson.code).toBe("EGRESS_CONSENT_REQUIRED");

    const withTranscript = await postFlightRecorderArena(
      makeRequest("http://localhost:20128/api/flight-recorder/arena", {
        method: "POST",
        body: {
          prompt: "Compare models",
          models: ["openai/gpt-4o", "anthropic/claude-sonnet-4"],
          messages: [{ role: "user", content: "raw transcript" }],
          consentEgress: true,
        },
      })
    );
    expect(withTranscript.status).toBe(400);

    const tooFew = await postFlightRecorderArena(
      makeRequest("http://localhost:20128/api/flight-recorder/arena", {
        method: "POST",
        body: { prompt: "Compare", models: ["openai/gpt-4o"], consentEgress: true },
      })
    );
    expect(tooFew.status).toBe(400);

    const tooMany = await postFlightRecorderArena(
      makeRequest("http://localhost:20128/api/flight-recorder/arena", {
        method: "POST",
        body: { prompt: "Compare", models: ["a/1", "b/2", "c/3", "d/4", "e/5"], consentEgress: true },
      })
    );
    expect(tooMany.status).toBe(400);

    const missingAllowlist = await runSafeArenaComparison({
      prompt: `Test ${makeDummySecret()}`,
      models: ["openai/gpt-4o", "anthropic/claude-sonnet-4"],
      consentEgress: true,
      resolveModel: async (m) => ({ provider: m.split("/")[0], model: m.split("/")[1] }),
      getCredentials: async () => null,
      getDisabled: async () => ({}),
      env: { CHRONOS_ENABLED: "1" },
    });
    expect(missingAllowlist.ok).toBe(false);
    expect(missingAllowlist.status).toBe(403);
    expect(missingAllowlist.code).toBe("MODEL_NOT_ALLOWLISTED");

    const noCreds = await runSafeArenaComparison({
      prompt: `Test ${makeDummySecret()}`,
      models: ["openai/gpt-4o", "anthropic/claude-sonnet-4"],
      consentEgress: true,
      resolveModel: async (m) => ({ provider: m.split("/")[0], model: m.split("/")[1] }),
      getCredentials: async () => null,
      getDisabled: async () => ({}),
      env: { CHRONOS_ENABLED: "1", CHRONOS_ARENA_ALLOWLIST: "openai/gpt-4o,anthropic/claude-sonnet-4" },
    });
    expect(noCreds.ok).toBe(false);
    expect(noCreds.status).toBe(503);
    expect(noCreds.unavailable).toBe(true);
  });

  it("runs bounded safe arena comparison with mocked dispatcher and supports deadline/cancellation", async () => {
    const secretVal = makeDummySecret();
    const dispatchMock = vi.fn(async ({ model, prompt, maxTokens }) => ({
      success: true,
      output: `reply from ${model} (${maxTokens}): ${prompt}`,
    }));

    const okRes = await runSafeArenaComparison({
      prompt: `Summarize diff with ${secretVal}`,
      models: ["openai/gpt-4o", "anthropic/claude-sonnet-4"],
      maxTokens: 128,
      timeoutMs: 2000,
      consentEgress: true,
      dispatchModel: dispatchMock,
      resolveModel: async (m) => ({ provider: m.split("/")[0], model: m.split("/")[1] }),
      getCredentials: async () => ({ connectionId: "fixture-account" }),
      getDisabled: async () => ({}),
      env: { CHRONOS_ENABLED: "1", CHRONOS_ARENA_ALLOWLIST: "openai/gpt-4o,anthropic/claude-sonnet-4" },
    });

    expect(okRes.ok).toBe(true);
    expect(okRes.results).toHaveLength(2);
    expect(okRes.results[0].ok).toBe(true);
    expect(okRes.results[0].output).not.toContain(secretVal);
    expect(dispatchMock).toHaveBeenCalledTimes(2);

    const controller = new AbortController();
    const slowDispatch = vi.fn(
      ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve({ success: false }), { once: true });
        })
    );
    setTimeout(() => controller.abort("user_cancel"), 20);

    const cancelledRes = await runSafeArenaComparison({
      prompt: "Cancel test",
      models: ["openai/gpt-4o", "anthropic/claude-sonnet-4"],
      timeoutMs: 5000,
      consentEgress: true,
      signal: controller.signal,
      dispatchModel: slowDispatch,
      resolveModel: async (m) => ({ provider: m.split("/")[0], model: m.split("/")[1] }),
      getCredentials: async () => ({ connectionId: "fixture-account" }),
      getDisabled: async () => ({}),
      env: { CHRONOS_ENABLED: "1", CHRONOS_ARENA_ALLOWLIST: "openai/gpt-4o,anthropic/claude-sonnet-4" },
    });

    expect(cancelledRes.cancelled).toBe(true);
    expect(cancelledRes.results.every((r) => r.cancelled === true)).toBe(true);
  });

  it("rejects rewind-only feedback and preserves default model ordering", async () => {
    const rewindOnly = await postFlightRecorder(
      makeRequest("http://localhost:20128/api/flight-recorder", {
        method: "POST",
        body: { sessionId: "sess-fb", model: "openai/gpt-4o", rewind: true },
      })
    );
    expect(rewindOnly.status).toBe(400);

    const verified = await postFlightRecorder(
      makeRequest("http://localhost:20128/api/flight-recorder", {
        method: "POST",
        body: { sessionId: "sess-fb", model: "openai/gpt-4o", verifiedResult: "fail", rewind: true },
      })
    );
    expect(verified.status).toBe(200);
    const verifiedJson = await verified.json();
    expect(verifiedJson.recorded).toBe(true);
    expect(verifiedJson.verifiedResult).toBe("fail");
    expect(verifiedJson.rewindObserved).toBe(true);

    const ordered = orderModelsByChoice(["openai/gpt-4o", "anthropic/claude-sonnet-4"], null);
    expect(ordered).toEqual(["openai/gpt-4o", "anthropic/claude-sonnet-4"]);
  });
});
