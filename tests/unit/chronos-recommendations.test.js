import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockAuthorizeAdminRequest = vi.fn();

vi.mock("@/lib/auth/nativeAdminGuard", () => ({
  NO_STORE_HEADERS: { "Cache-Control": "no-store" },
  jsonResponse: (body, status = 200) =>
    NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } }),
  authorizeAdminRequest: (...args) => mockAuthorizeAdminRequest(...args),
}));

import {
  applyChronosComboWeights,
  closeAgentBoardDb,
  getChronosRecommendations,
  isChronosAutoRouteEnabled,
  recordChronosFeedback,
  registerAgent,
} from "@/lib/agents/agentBoard";
import * as routeModule from "@/app/api/flight-recorder/recommendations/route";

function makeRequest(url) {
  return new Request(url, { method: "GET" });
}

describe("Chronos routing recommendations", () => {
  let tempDir;
  let dbPath;
  let prevBoardDb;
  let prevChronos;
  let prevAutoRoute;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronos-rec-test-"));
    dbPath = path.join(tempDir, "agent-board.db");
    prevBoardDb = process.env.AGENT_BOARD_DB;
    prevChronos = process.env.CHRONOS_ENABLED;
    prevAutoRoute = process.env.CHRONOS_AUTO_ROUTE;
    process.env.AGENT_BOARD_DB = dbPath;
    process.env.CHRONOS_ENABLED = "1";
    delete process.env.CHRONOS_AUTO_ROUTE;
    mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
  });

  afterEach(async () => {
    await closeAgentBoardDb({ dbPath });
    if (prevBoardDb === undefined) delete process.env.AGENT_BOARD_DB;
    else process.env.AGENT_BOARD_DB = prevBoardDb;
    if (prevChronos === undefined) delete process.env.CHRONOS_ENABLED;
    else process.env.CHRONOS_ENABLED = prevChronos;
    if (prevAutoRoute === undefined) delete process.env.CHRONOS_AUTO_ROUTE;
    else process.env.CHRONOS_AUTO_ROUTE = prevAutoRoute;
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("exposes read-only GET gated by admin auth, CHRONOS_ENABLED, and no-store", async () => {
    expect(routeModule.POST).toBeUndefined();
    expect(routeModule.PUT).toBeUndefined();
    expect(routeModule.DELETE).toBeUndefined();

    mockAuthorizeAdminRequest.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json(
        { error: "Dashboard authentication required" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      ),
    });
    const unauth = await routeModule.GET(makeRequest("http://localhost:20128/api/flight-recorder/recommendations"));
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("cache-control")).toBe("no-store");

    delete process.env.CHRONOS_ENABLED;
    const disabled = await routeModule.GET(makeRequest("http://localhost:20128/api/flight-recorder/recommendations"));
    expect(disabled.status).toBe(503);
    expect(disabled.headers.get("cache-control")).toBe("no-store");
    expect((await disabled.json()).unavailable).toBe(true);

    const directDisabled = await getChronosRecommendations();
    expect(directDisabled.unavailable).toBe(true);
    expect(directDisabled.recommendedModel).toBeNull();
  });

  it("allows no recommendation when feedback is empty or below minimum distinct sessions", async () => {
    const emptyRes = await routeModule.GET(makeRequest("http://localhost:20128/api/flight-recorder/recommendations"));
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.headers.get("cache-control")).toBe("no-store");
    const emptyBody = await emptyRes.json();
    expect(emptyBody.recommendedModel).toBeNull();
    expect(emptyBody.status).toBe("no_recommendation");
    expect(emptyBody.reason).toBe("no_feedback");
    expect(emptyBody.isAggregate).toBe(true);

    for (let i = 0; i < 5; i += 1) {
      await recordChronosFeedback({
        sessionId: "dup-session",
        model: "openai/gpt-4o",
        verifiedResult: "pass",
        ts: 1000 + i,
      });
    }

    const dupRes = await routeModule.GET(makeRequest("http://localhost:20128/api/flight-recorder/recommendations"));
    const dupBody = await dupRes.json();
    expect(dupBody.recommendedModel).toBeNull();
    expect(dupBody.reason).toBe("insufficient_distinct_sessions");
    expect(dupBody.totalDistinctSessions).toBe(1);
    expect(dupBody.candidates[0]).toMatchObject({
      model: "openai/gpt-4o",
      distinctSessions: 1,
      passCount: 1,
      eligible: false,
    });
  });

  it("uses latest explicit verified feedback per session and ignores rewind as failure", async () => {
    await recordChronosFeedback({ sessionId: "s1", model: "anthropic/claude-sonnet-4", verifiedResult: "fail", ts: 100 });
    await recordChronosFeedback({ sessionId: "s1", model: "anthropic/claude-sonnet-4", verifiedResult: "pass", rewind: true, ts: 200 });
    await recordChronosFeedback({ sessionId: "s2", model: "anthropic/claude-sonnet-4", verifiedResult: "pass", rewind: true, ts: 300 });
    await recordChronosFeedback({ sessionId: "s3", model: "anthropic/claude-sonnet-4", verifiedResult: "pass", rewind: true, ts: 400 });

    await recordChronosFeedback({ sessionId: "s1", model: "openai/gpt-4o", verifiedResult: "fail", rewind: false, ts: 150 });
    await recordChronosFeedback({ sessionId: "s2", model: "openai/gpt-4o", verifiedResult: "partial", rewind: false, ts: 250 });
    await recordChronosFeedback({ sessionId: "s3", model: "openai/gpt-4o", verifiedResult: "fail", rewind: false, ts: 350 });

    const res = await routeModule.GET(makeRequest("http://localhost:20128/api/flight-recorder/recommendations"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.advisoryOnly).toBe(true);
    expect(body.status).toBe("recommended");
    expect(body.recommendedModel).toBe("anthropic/claude-sonnet-4");
    expect(body.candidates[0]).toMatchObject({
      model: "anthropic/claude-sonnet-4",
      distinctSessions: 3,
      passCount: 3,
      failCount: 0,
      score: 1,
      eligible: true,
    });
  });

  it("compares only same task context when specified and labels unfiltered queries as aggregate", async () => {
    for (const sid of ["c1", "c2", "c3"]) {
      await recordChronosFeedback({ sessionId: sid, model: "model/a", verifiedResult: "pass", taskContext: "Code Review" });
      await recordChronosFeedback({ sessionId: sid, model: "model/b", verifiedResult: "fail", taskContext: "Code Review" });
    }
    for (const sid of ["b1", "b2", "b3"]) {
      await recordChronosFeedback({ sessionId: sid, model: "model/b", verifiedResult: "pass", taskContext: "bugfix" });
      await recordChronosFeedback({ sessionId: sid, model: "model/a", verifiedResult: "fail", taskContext: "bugfix" });
    }

    const scopedRes = await routeModule.GET(
      makeRequest("http://localhost:20128/api/flight-recorder/recommendations?taskContext=code-review")
    );
    const scoped = await scopedRes.json();
    expect(scoped.scope).toBe("task_context");
    expect(scoped.isAggregate).toBe(false);
    expect(scoped.taskContext).toBe("code-review");
    expect(scoped.recommendedModel).toBe("model/a");

    const aggRes = await routeModule.GET(makeRequest("http://localhost:20128/api/flight-recorder/recommendations"));
    const agg = await aggRes.json();
    expect(agg.scope).toBe("aggregate");
    expect(agg.isAggregate).toBe(true);
    expect(agg.taskContext).toBeNull();
    expect(agg.recommendedModel).toBeNull();
    expect(agg.reason).toBe("tie_between_top_candidates");
  });

  it("allows no recommendation when all eligible candidates fail", async () => {
    for (const sid of ["f1", "f2", "f3"]) {
      await recordChronosFeedback({ sessionId: sid, model: "model/bad", verifiedResult: "fail" });
    }
    const res = await routeModule.GET(makeRequest("http://localhost:20128/api/flight-recorder/recommendations"));
    const body = await res.json();
    expect(body.recommendedModel).toBeNull();
    expect(body.status).toBe("no_recommendation");
    expect(body.reason).toBe("no_passing_candidate");
  });

  it("bounds candidate list, validates query params, and omits private metadata", async () => {
    await registerAgent({
      sessionId: "priv-1",
      harness: "claude",
      model: "model/one",
      cwd: "/home/secret-user/private-repo",
      projectRoot: "/home/secret-user/private-repo",
      branch: "secret-branch-name",
      task: "Fix token sk-proj-1234567890abcdef1234567890",
    });
    for (const sid of ["priv-1", "priv-2", "priv-3"]) {
      await recordChronosFeedback({ sessionId: sid, model: "model/one", verifiedResult: "pass" });
      await recordChronosFeedback({ sessionId: sid, model: "model/two", verifiedResult: "partial" });
      await recordChronosFeedback({ sessionId: sid, model: "model/three", verifiedResult: "fail" });
    }

    const boundedRes = await routeModule.GET(
      makeRequest("http://localhost:20128/api/flight-recorder/recommendations?limit=2&minSessions=3")
    );
    expect(boundedRes.status).toBe(200);
    const bounded = await boundedRes.json();
    expect(bounded.candidates).toHaveLength(2);
    expect(bounded.totalCandidates).toBe(3);
    expect(bounded.truncated).toBe(true);

    const serialized = JSON.stringify(bounded);
    expect(serialized).not.toContain("priv-1");
    expect(serialized).not.toContain("secret-user");
    expect(serialized).not.toContain("secret-branch-name");
    expect(serialized).not.toContain("sk-proj-");

    const badLimit = await routeModule.GET(
      makeRequest("http://localhost:20128/api/flight-recorder/recommendations?limit=999")
    );
    expect(badLimit.status).toBe(400);

    const badMin = await routeModule.GET(
      makeRequest("http://localhost:20128/api/flight-recorder/recommendations?minSessions=0")
    );
    expect(badMin.status).toBe(400);
  });

  it("reorders combo models by Chronos weights when auto-route is enabled and preserves all fallbacks", async () => {
    for (const sid of ["r1", "r2", "r3"]) {
      await recordChronosFeedback({ sessionId: sid, model: "claude/claude-sonnet-4", verifiedResult: "pass" });
      await recordChronosFeedback({ sessionId: sid, model: "antigravity/gemini-2.5-pro", verifiedResult: sid === "r1" ? "pass" : "partial" });
    }

    const input = ["unmatched/model-x", "ag/gemini-2.5-pro", "cc/claude-sonnet-4", "unmatched/model-y"];

    expect(isChronosAutoRouteEnabled()).toBe(false);
    const disabledOrder = await applyChronosComboWeights(input);
    expect(disabledOrder).toEqual(input);

    process.env.CHRONOS_AUTO_ROUTE = "1";
    expect(isChronosAutoRouteEnabled()).toBe(true);
    const reordered = await applyChronosComboWeights(input);
    expect(reordered).toEqual([
      "cc/claude-sonnet-4",
      "ag/gemini-2.5-pro",
      "unmatched/model-x",
      "unmatched/model-y",
    ]);
    expect(reordered).toHaveLength(input.length);
  });

  it("never promotes net-failing or ineligible models and fails open on errors", async () => {
    process.env.CHRONOS_AUTO_ROUTE = "1";
    await recordChronosFeedback({ sessionId: "n1", model: "model/failing", verifiedResult: "pass" });
    await recordChronosFeedback({ sessionId: "n2", model: "model/failing", verifiedResult: "fail" });
    await recordChronosFeedback({ sessionId: "n3", model: "model/failing", verifiedResult: "fail" });
    await recordChronosFeedback({ sessionId: "n1", model: "model/ineligible", verifiedResult: "pass" });
    for (const sid of ["n1", "n2", "n3"]) {
      await recordChronosFeedback({ sessionId: sid, model: "model/passing", verifiedResult: "pass" });
    }

    const input = ["model/failing", "model/ineligible", "model/unseen", "model/passing"];
    const reordered = await applyChronosComboWeights(input);
    expect(reordered).toEqual([
      "model/passing",
      "model/failing",
      "model/ineligible",
      "model/unseen",
    ]);

    const onlyFailing = ["model/unseen", "model/failing"];
    expect(await applyChronosComboWeights(onlyFailing)).toEqual(onlyFailing);

    const failOpenBadParam = await applyChronosComboWeights(input, { minSessions: 0 });
    expect(failOpenBadParam).toEqual(input);

    delete process.env.CHRONOS_ENABLED;
    expect(await applyChronosComboWeights(input, {}, { autoRoute: true })).toEqual(input);
  });

  it("exposes autoRouteEnabled and optional reorderedModels preview in GET /api/flight-recorder/recommendations", async () => {
    for (const sid of ["p1", "p2", "p3"]) {
      await recordChronosFeedback({ sessionId: sid, model: "model/alpha", verifiedResult: "fail" });
      await recordChronosFeedback({ sessionId: sid, model: "model/beta", verifiedResult: "pass" });
    }

    const offRes = await routeModule.GET(
      makeRequest("http://localhost:20128/api/flight-recorder/recommendations?models=model/alpha,model/beta,model/gamma")
    );
    expect(offRes.status).toBe(200);
    const offBody = await offRes.json();
    expect(offBody.autoRouteEnabled).toBe(false);
    expect(offBody.reorderedModels).toEqual(["model/alpha", "model/beta", "model/gamma"]);

    process.env.CHRONOS_AUTO_ROUTE = "1";
    const onRes = await routeModule.GET(
      makeRequest("http://localhost:20128/api/flight-recorder/recommendations?models=model/alpha,model/beta,model/gamma")
    );
    expect(onRes.status).toBe(200);
    const onBody = await onRes.json();
    expect(onBody.autoRouteEnabled).toBe(true);
    expect(onBody.reorderedModels).toEqual(["model/beta", "model/alpha", "model/gamma"]);
  });
});
