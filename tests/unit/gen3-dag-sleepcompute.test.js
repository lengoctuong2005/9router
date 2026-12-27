import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createIsolatedTestEnv } from "../../scripts/run-isolated-tests.mjs";
import {
  computeEnvelopeHashes,
  forkFromDagStep,
  getDagLineage,
  recordDagNode,
  replayDagPolicy,
} from "../../src/lib/chronos/executionDag.js";
import { createNodeSqliteAdapter } from "../../src/lib/db/adapters/nodeSqliteAdapter.js";
import {
  mineFailureToPassTrajectories,
  runSleepTimeComputeCycle,
} from "../../src/lib/knowledge/sleepCompute.js";

describe("Gen3 Chronos Execution DAG and Sleep-Time Compute", () => {
  it("computes deterministic canonical envelope hashes", () => {
    const h1 = computeEnvelopeHashes({
      context: { b: 2, a: 1, nested: { z: true, y: "ok" } },
      toolIo: { tool: "read", args: ["a.js"] },
      gitTreeHash: "tree-deadbeef",
    });
    const h2 = computeEnvelopeHashes({
      context: { nested: { y: "ok", z: true }, a: 1, b: 2 },
      toolIo: { args: ["a.js"], tool: "read" },
      gitTreeHash: "tree-deadbeef",
    });
    const h3 = computeEnvelopeHashes({
      context: { a: 99, b: 2 },
      toolIo: { tool: "read", args: ["a.js"] },
      gitTreeHash: "tree-deadbeef",
    });

    expect(h1.contextHash).toBe(h2.contextHash);
    expect(h1.toolIoHash).toBe(h2.toolIoHash);
    expect(h1.envelopeHash).toBe(h2.envelopeHash);
    expect(h1.gitTreeHash).toBe("tree-deadbeef");
    expect(h1.contextHash).not.toBe(h3.contextHash);
    expect(h1.envelopeHash).not.toBe(h3.envelopeHash);
  });

  it("records DAG nodes, walks lineage, and supports time-travel fork in-memory", () => {
    const syntheticSk = ["sk", "dag", "secret987654321"].join("-");
    const n0 = recordDagNode({
      nodeId: "mem-n0",
      sessionId: "sess-mem-1",
      stepIndex: 0,
      context: { prompt: "init" },
      toolIo: { ok: true },
      gitTreeHash: "tree-0",
      oracleVerdict: "PASS",
      model: "claude-sonnet-4",
      meta: { costUsd: 0.02, api_key: syntheticSk },
    });
    const n1 = recordDagNode({
      nodeId: "mem-n1",
      parentId: n0.nodeId,
      sessionId: "sess-mem-1",
      stepIndex: 1,
      context: { prompt: "edit" },
      toolIo: { file: "a.js" },
      gitTreeHash: "tree-1",
      oracleVerdict: "PASS",
      model: "claude-sonnet-4",
      meta: { costUsd: 0.03 },
    });
    const n2 = recordDagNode({
      nodeId: "mem-n2",
      parentId: n1.nodeId,
      sessionId: "sess-mem-1",
      stepIndex: 2,
      context: { prompt: "bad branch" },
      toolIo: { exitCode: 1 },
      gitTreeHash: "tree-2",
      oracleVerdict: "FAIL",
      model: "claude-sonnet-4",
      meta: { costUsd: 0.04 },
    });

    expect(n0.meta.api_key).toBe("[REDACTED]");
    expect(JSON.stringify(n0)).not.toContain(syntheticSk);

    const fullLineage = getDagLineage({ sessionId: "sess-mem-1", tipNodeId: n2.nodeId });
    expect(fullLineage.map((n) => n.nodeId)).toEqual(["mem-n0", "mem-n1", "mem-n2"]);

    const forked = forkFromDagStep({
      sessionId: "sess-mem-1",
      targetNodeId: n1.nodeId,
      newSessionId: "sess-mem-fork",
      note: `retry with bearer ${syntheticSk}`,
    });
    expect(forked.newSessionId).toBe("sess-mem-fork");
    expect(forked.parentId).toBe(n1.nodeId);
    expect(forked.note).not.toContain(syntheticSk);

    const n2Alt = recordDagNode({
      nodeId: "mem-n2-alt",
      parentId: forked.forkNodeId,
      sessionId: "sess-mem-fork",
      context: { prompt: "fixed branch" },
      toolIo: { exitCode: 0 },
      gitTreeHash: "tree-2-alt",
      oracleVerdict: "PASS",
      model: "claude-haiku-4",
      meta: { costUsd: 0.005 },
    });

    const forkLineage = getDagLineage({ sessionId: "sess-mem-fork" });
    expect(forkLineage.map((n) => n.nodeId)).toEqual([
      "mem-n0",
      "mem-n1",
      forked.forkNodeId,
      n2Alt.nodeId,
    ]);
    expect(forkLineage.some((n) => n.nodeId === "mem-n2")).toBe(false);
  });

  it("persists DAG and forks using an injected SQLite adapter in an isolated temp dir", async () => {
    const iso = createIsolatedTestEnv();
    const dbPath = path.join(iso.env.DATA_DIR, "dag-test.sqlite");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const adapter = await createNodeSqliteAdapter(dbPath);
    try {
      const s0 = recordDagNode({
        db: adapter,
        nodeId: "sql-0",
        sessionId: "sess-sql",
        stepIndex: 0,
        context: { step: 0 },
        toolIo: { out: "ok" },
        gitTreeHash: "git-a",
        oracleVerdict: "PASS",
        model: "gpt-5",
      });
      const s1 = recordDagNode({
        db: adapter,
        nodeId: "sql-1",
        parentId: s0.nodeId,
        sessionId: "sess-sql",
        context: { step: 1 },
        toolIo: { out: "err" },
        gitTreeHash: "git-b",
        oracleVerdict: "FAIL",
        model: "gpt-5",
      });

      const lineage = getDagLineage({ db: adapter, sessionId: "sess-sql" });
      expect(lineage.map((n) => n.nodeId)).toEqual(["sql-0", "sql-1"]);

      const forked = forkFromDagStep({
        db: adapter,
        sessionId: "sess-sql",
        targetNodeId: s0.nodeId,
        newSessionId: "sess-sql-fork",
        note: "rollback to clean tree",
      });
      expect(forked.stepIndex).toBe(1);
      expect(forked.node.gitTreeHash).toBe("git-a");

      const forkLineage = getDagLineage({ db: adapter, tipNodeId: forked.forkNodeId });
      expect(forkLineage.map((n) => n.nodeId)).toEqual(["sql-0", forked.forkNodeId]);
    } finally {
      adapter.close();
      iso.cleanup();
    }
  });

  it("runs zero-cost policy replay returning winRate, cost, and per-step deltas", () => {
    const nodes = [
      { nodeId: "r0", stepIndex: 0, model: "opus", oracleVerdict: "PASS", meta: { costUsd: 0.1 } },
      { nodeId: "r1", stepIndex: 1, model: "opus", oracleVerdict: "FAIL", meta: { costUsd: 0.12 } },
      { nodeId: "r2", stepIndex: 2, model: "sonnet", oracleVerdict: "PASS", meta: { costUsd: 0.04 } },
    ];

    const replay = replayDagPolicy({
      nodes,
      selectModelFn: (node) =>
        node.oracleVerdict === "FAIL"
          ? { model: "haiku-fast", oracleVerdict: "PASS" }
          : "haiku-fast",
      costEstimatorFn: (model) => (model === "haiku-fast" ? 0.01 : 0.05),
    });

    expect(replay.totalSteps).toBe(3);
    expect(replay.baselineWinRate).toBeCloseTo(2 / 3, 3);
    expect(replay.winRate).toBe(1);
    expect(replay.baselineCostUsd).toBeCloseTo(0.26, 6);
    expect(replay.estimatedCostUsd).toBeCloseTo(0.03, 6);
    expect(replay.costDeltaUsd).toBeCloseTo(-0.23, 6);
    expect(replay.deltas).toHaveLength(3);
    expect(replay.deltas[1]).toMatchObject({
      nodeId: "r1",
      baselineModel: "opus",
      simulatedModel: "haiku-fast",
      modelChanged: true,
      baselineVerdict: "FAIL",
      simulatedVerdict: "PASS",
      verdictChanged: true,
    });
  });

  it("mines redacted FAIL->PASS trajectories and runs sleep-time compute with regression gate", async () => {
    const syntheticToken = ["ghp", "abcdef1234567890abcdef1234"].join("_");
    const syntheticKey = ["sk", "sleep", "9988776655443322"].join("-");

    const traces = [
      {
        session_id: "sess-recover",
        turn_seq: 1,
        timestamp: "2026-11-29T10:00:00.000Z",
        kind: "tool_exec",
        title: "Fix empty SSE parser",
        goal: "Recover parser after test failure",
        detail: {
          status: "FAIL",
          command: `vitest run --token=${syntheticToken}`,
          path: "open-sse/services/emptyFailover.js",
          error: `auth failed for api_key=${syntheticKey}`,
        },
      },
      {
        session_id: "sess-recover",
        turn_seq: 2,
        timestamp: "2026-11-29T10:01:00.000Z",
        kind: "file_write",
        detail: {
          status: "ok",
          action: "patch stream peek timeout",
          path: "open-sse/services/emptyFailover.js",
        },
      },
      {
        session_id: "sess-recover",
        turn_seq: 3,
        timestamp: "2026-11-29T10:02:00.000Z",
        kind: "verification",
        detail: {
          status: "PASS",
          command: "npx vitest run tests/unit/empty-failover.test.js",
        },
      },
      {
        session_id: "sess-only-fail",
        turn_seq: 1,
        timestamp: "2026-11-29T10:00:00.000Z",
        kind: "verification",
        detail: { status: "FAIL" },
      },
      {
        session_id: "sess-no-verify",
        turn_seq: 1,
        timestamp: "2026-11-29T10:00:00.000Z",
        kind: "tool_exec",
        detail: { status: "FAIL" },
      },
      {
        session_id: "sess-no-verify",
        turn_seq: 2,
        timestamp: "2026-11-29T10:01:00.000Z",
        kind: "usage",
        detail: { status: "ok" },
      },
    ];

    const mined = mineFailureToPassTrajectories(traces);
    expect(mined).toHaveLength(1);
    expect(mined[0].sessionId).toBe("sess-recover");
    expect(mined[0].failureCount).toBe(1);
    expect(mined[0].steps).toHaveLength(3);
    const minedSerialized = JSON.stringify(mined);
    expect(minedSerialized).not.toContain(syntheticToken);
    expect(minedSerialized).not.toContain(syntheticKey);
    expect(minedSerialized).toContain("[REDACTED]");

    const protectedDir = path.join(os.homedir(), ".claude", "9r-sleep-blocked-test");
    const blockedCycle = await runSleepTimeComputeCycle({
      traces,
      runRegression: false,
      draftDir: protectedDir,
    });
    expect(blockedCycle.blockedCount).toBe(1);
    expect(blockedCycle.ok).toBe(false);
    expect(fs.existsSync(protectedDir)).toBe(false);

    const protectedGeminiDir = path.join(os.homedir(), ".gemini", "9r-sleep-blocked-test");
    const blockedGemini = await runSleepTimeComputeCycle({
      traces,
      runRegression: false,
      draftDir: protectedGeminiDir,
    });
    expect(blockedGemini.blockedCount).toBe(1);
    expect(fs.existsSync(protectedGeminiDir)).toBe(false);

    const tmpDraftDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-sleep-draft-"));
    try {
      const cycle = await runSleepTimeComputeCycle({
        traces,
        runRegression: true,
        draftDir: tmpDraftDir,
      });

      expect(cycle.trajectories).toHaveLength(1);
      expect(cycle.distilledCount).toBe(1);
      expect(cycle.blockedCount).toBe(0);
      expect(cycle.drafts[0].eligible).toBe(true);
      expect(cycle.drafts[0].blocked).toBe(false);
      expect(cycle.drafts[0].markdown).not.toContain(syntheticToken);
      expect(cycle.drafts[0].markdown).not.toContain(syntheticKey);
      expect(fs.existsSync(cycle.drafts[0].filePath)).toBe(true);
      expect(cycle.regression).not.toBeNull();
      expect(cycle.regression.status).toBe("PASS");
      expect(cycle.regression.failed).toBe(0);
      expect(cycle.ok).toBe(true);
    } finally {
      fs.rmSync(tmpDraftDir, { recursive: true, force: true });
    }
  });
});
