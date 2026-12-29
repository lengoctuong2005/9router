import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addClaims,
  checkConflicts,
  closeAgentBoardDb,
  endAgent,
  getAgentBoardDb,
  heartbeat,
  listAgents,
  registerAgent,
} from "@/lib/agents/agentBoard.js";
import { resolveGitContext } from "@/lib/agents/gitContext.js";
import * as meetingRoom from "@/lib/agents/meetingRoom.js";
import {
  PORT_POOL_MAX,
  PORT_POOL_MIN,
  acquireBuildLock,
  acquirePortLease,
  enqueueMerge,
  ensureAgentWorktree,
  getBuildLockStatus,
  listMergeQueue,
  listPortLeases,
  listRemoteAlerts,
  prioritizeConflict,
  processMergeQueue,
  raiseRemoteAlert,
  releaseBuildLock,
  releasePortLease,
  resolveRemoteAlert,
} from "@/lib/agents/orchestrator.js";
import { selectAffectedTests } from "@/lib/agents/testSmart.js";
import {
  buildBeamGeometry,
  computeOfficeScene,
  deriveContextTelemetry,
} from "@/app/(dashboard)/dashboard/agents/components/officeLayout.js";

function initGitRepo(dir) {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "init\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

describe("agent orchestration v2", () => {
  let tmpDir;
  let dbPath;
  let repoDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-orch-v2-"));
    dbPath = path.join(tmpDir, "agent-board.db");
    repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
  });

  afterEach(async () => {
    await closeAgentBoardDb(dbPath);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("derives context-rot telemetry thresholds and curved beam geometry clearing middle desks", () => {
    expect(deriveContextTelemetry({ context_pct: 40 })).toMatchObject({
      contextPct: 40,
      contextTone: "#10b981",
    });
    expect(deriveContextTelemetry({ context_tokens: 130000, context_limit: 200000 })).toMatchObject({
      contextPct: 65,
      contextTone: "#f59e0b",
    });
    expect(deriveContextTelemetry({ context_pct: 82, spend_usd: 1.25, cache_hit_pct: 74 })).toMatchObject({
      contextPct: 82,
      contextTone: "#ef4444",
      spendUsd: 1.25,
      cacheHitPct: 74,
    });

    const beam = buildBeamGeometry(
      { x: 184, y: 146, zone: "desk" },
      { x: 472, y: 146, zone: "desk" }
    );
    expect(beam.controlY).toBeGreaterThan(220);
    expect(beam.labelY).toBeGreaterThan(190);

    const scene = computeOfficeScene({
      agents: [
        { session_id: "s1", harness: "claude", status: "active", context_pct: 80, project_root: repoDir },
        { session_id: "s2", harness: "gemini", status: "active", context_pct: 30, project_root: repoDir },
        { session_id: "s3", harness: "codex", status: "active", context_pct: 60, project_root: repoDir },
      ],
      claims: [],
      events: [],
      conflicts: [{ sessionId: "s1", otherSessionId: "s3", path: "src/app/page.js", severity: "high" }],
      rooms: [],
      now: Date.now(),
    });
    expect(scene.counts.conflict).toBe(2);
    expect(scene.counts.conflictPairs).toBe(1);
    expect(scene.conflictBeams[0].labelY).not.toBe(146);
  });

  it("returns WAIT_OR_NEGOTIATE metadata and auto-summons conflict-resolution room on core files or >= 60s", async () => {
    const opts = { dbPath };
    const t0 = 1_700_000_000_000;
    await registerAgent(
      { sessionId: "s-alpha", harness: "claude", projectRoot: repoDir, task: "Update chat core", pid: process.pid, now: t0 },
      opts
    );
    await registerAgent(
      { sessionId: "s-beta", harness: "gemini", projectRoot: repoDir, task: "Refactor chat route", pid: process.pid, now: t0 },
      opts
    );
    await addClaims(
      "s-alpha",
      ["open-sse/handlers/chatCore.js"],
      { projectRoot: repoDir, kind: "editing", now: t0 },
      opts
    );

    const conflicts = await checkConflicts(
      { sessionId: "s-beta", projectRoot: repoDir, paths: ["open-sse/handlers/chatCore.js"], now: t0 + 70_000 },
      opts
    );
    expect(conflicts.length).toBe(1);
    expect(conflicts[0]).toMatchObject({
      queueStatus: "WAIT_OR_NEGOTIATE",
      waitOrNegotiate: true,
      holderSessionId: "s-alpha",
      holderTask: "Update chat core",
      isCoreFile: true,
    });
    expect(conflicts[0].waitDurationMs).toBeGreaterThanOrEqual(60_000);
    expect(conflicts[0].conflictRoomId).toBeTruthy();

    const rooms = await meetingRoom.listRooms({ projectRoot: repoDir }, opts);
    expect(rooms.some((r) => r.mode === "conflict-resolution")).toBe(true);

    const alerts = await listRemoteAlerts({ status: "open" }, opts);
    expect(alerts.some((a) => a.kind === "conflict" && a.title.includes("chatCore.js"))).toBe(true);
  });

  it("persists heartbeat telemetry, enforces build mutex, port pool 21000-21999, and conflict prioritization", async () => {
    const opts = { dbPath };
    await registerAgent({ sessionId: "s1", harness: "claude", projectRoot: repoDir, pid: process.pid }, opts);
    await registerAgent({ sessionId: "s2", harness: "gemini", projectRoot: repoDir, pid: process.pid }, opts);
    await addClaims("s2", ["src/a.js"], { projectRoot: repoDir, kind: "editing" }, opts);

    await heartbeat(
      "s1",
      {
        model: "claude-sonnet-4-5",
        contextTokens: 156000,
        contextLimit: 200000,
        spendUsd: 0.42,
        cacheHitPct: 81.5,
      },
      opts
    );
    const agents = await listAgents({ projectRoot: repoDir }, opts);
    const s1 = agents.find((a) => a.session_id === "s1");
    expect(s1.model).toBe("claude-sonnet-4-5");
    expect(s1.context_pct).toBe(78);
    expect(s1.spend_usd).toBeCloseTo(0.42);

    const lock1 = await acquireBuildLock({ sessionId: "s1", lockKey: "next-build", pid: process.pid }, opts);
    expect(lock1.ok).toBe(true);
    const lock2 = await acquireBuildLock({ sessionId: "s2", lockKey: "next-build", pid: process.pid }, opts);
    expect(lock2.ok).toBe(false);
    expect(lock2.status).toBe("LOCKED");
    await releaseBuildLock({ sessionId: "s1", lockKey: "next-build" }, opts);
    expect((await getBuildLockStatus(opts)).length).toBe(0);

    const db = await getAgentBoardDb(opts);
    db.run(
      "INSERT INTO build_locks (lock_key, session_id, pid, command, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      ["stale-lock", "dead-s", 99999999, "npm run build", Date.now() - 1000, Date.now() + 60_000]
    );
    expect((await getBuildLockStatus(opts)).length).toBe(0);

    const p1 = await acquirePortLease({ sessionId: "s1", purpose: "staging", pid: process.pid }, opts);
    const p2 = await acquirePortLease({ sessionId: "s2", purpose: "preview", pid: process.pid }, opts);
    expect(p1.ok).toBe(true);
    expect(p2.ok).toBe(true);
    expect(p1.lease.port).toBeGreaterThanOrEqual(PORT_POOL_MIN);
    expect(p2.lease.port).toBeLessThanOrEqual(PORT_POOL_MAX);
    expect(p1.lease.port).not.toBe(p2.lease.port);
    expect((await listPortLeases(opts)).length).toBe(2);
    await releasePortLease({ sessionId: "s1" }, opts);
    expect((await listPortLeases(opts)).length).toBe(1);

    const alert = await raiseRemoteAlert(
      { kind: "conflict", severity: "high", sessionId: "s2", title: "Conflict on src/a.js", payload: { path: path.join(repoDir, "src/a.js") } },
      opts
    );
    await prioritizeConflict(
      { winnerSessionId: "s1", loserSessionId: "s2", filePath: path.join(repoDir, "src/a.js") },
      opts
    );
    const updatedAgents = await listAgents({ projectRoot: repoDir }, opts);
    expect(updatedAgents.find((a) => a.session_id === "s2").status).toBe("waiting");
    const openAlerts = await listRemoteAlerts({ status: "open" }, opts);
    expect(openAlerts.find((a) => a.id === alert.id)).toBeUndefined();
    await resolveRemoteAlert(alert.id, "done", opts);
  });

  it("creates isolated git worktrees, fails closed on dirty target, and merges clean queue sequentially", async () => {
    const opts = { dbPath };
    const wt = await ensureAgentWorktree({ sessionId: "wt-1", repoRoot: repoDir, baseBranch: "main" }, opts);
    expect(wt.ok).toBe(true);
    expect(fs.existsSync(wt.worktreeRoot)).toBe(true);

    fs.writeFileSync(path.join(wt.worktreeRoot, "feature.txt"), "hello worktree\n");
    execFileSync("git", ["add", "feature.txt"], { cwd: wt.worktreeRoot, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feat: worktree commit"], { cwd: wt.worktreeRoot, stdio: "ignore" });

    await enqueueMerge(
      {
        sessionId: "wt-1",
        repoRoot: repoDir,
        worktreeRoot: wt.worktreeRoot,
        branch: wt.branch,
        targetBranch: "main",
        summary: "Add feature.txt",
      },
      opts
    );

    fs.writeFileSync(path.join(repoDir, "untracked.tmp"), "dirty\n");
    const dirtyRes = await processMergeQueue({ repoRoot: repoDir }, opts);
    expect(dirtyRes.ok).toBe(false);
    expect(dirtyRes.status).toBe("TARGET_DIRTY");
    fs.rmSync(path.join(repoDir, "untracked.tmp"));

    const mergeRes = await processMergeQueue({ repoRoot: repoDir }, opts);
    expect(mergeRes.ok).toBe(true);
    expect(mergeRes.status).toBe("MERGED");
    expect(fs.existsSync(path.join(repoDir, "feature.txt"))).toBe(true);
    expect(fs.existsSync(wt.worktreeRoot)).toBe(false);
    const branchList = execFileSync("git", ["branch", "--list", wt.branch], { cwd: repoDir, encoding: "utf8" }).trim();
    expect(branchList).toBe("");
    const queue = await listMergeQueue({ repoRoot: repoDir }, opts);
    expect(queue[0].status).toBe("merged");
  });

  it("switches to targetBranch, runs default verify_fast_cmd unless skipVerify, cleans up on endAgent, and caps gitContextCache", async () => {
    const opts = { dbPath };
    execFileSync("git", ["checkout", "-b", "other"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, ".9router.json"), JSON.stringify({ verify_fast_cmd: "node -e process.exit(1)" }));
    execFileSync("git", ["add", ".9router.json"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "chore: add failing verify_fast_cmd"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["checkout", "main"], { cwd: repoDir, stdio: "ignore" });

    const wtFail = await ensureAgentWorktree({ sessionId: "wt-verify-fail", repoRoot: repoDir, baseBranch: "other" }, opts);
    fs.writeFileSync(path.join(wtFail.worktreeRoot, "a.txt"), "a\n");
    execFileSync("git", ["add", "a.txt"], { cwd: wtFail.worktreeRoot, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feat: a"], { cwd: wtFail.worktreeRoot, stdio: "ignore" });
    await enqueueMerge(
      { sessionId: "wt-verify-fail", repoRoot: repoDir, worktreeRoot: wtFail.worktreeRoot, branch: wtFail.branch, targetBranch: "other" },
      opts
    );

    const failRes = await processMergeQueue({ repoRoot: repoDir }, opts);
    expect(failRes.ok).toBe(false);
    expect(failRes.status).toBe("VERIFY_FAILED");

    await enqueueMerge(
      { sessionId: "wt-verify-fail-skip", repoRoot: repoDir, worktreeRoot: wtFail.worktreeRoot, branch: wtFail.branch, targetBranch: "other" },
      opts
    );
    const skipRes = await processMergeQueue({ repoRoot: repoDir, skipVerify: true }, opts);
    expect(skipRes.ok).toBe(true);
    expect(skipRes.status).toBe("MERGED");
    expect(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim()).toBe("other");
    expect(fs.existsSync(wtFail.worktreeRoot)).toBe(false);

    const wtEnd = await ensureAgentWorktree({ sessionId: "wt-end-clean", repoRoot: repoDir, baseBranch: "main" }, opts);
    expect(fs.existsSync(wtEnd.worktreeRoot)).toBe(true);
    await registerAgent({ sessionId: "s-end-wt", harness: "claude", cwd: wtEnd.worktreeRoot, projectRoot: repoDir, pid: process.pid }, opts);
    await endAgent("s-end-wt", { status: "done", worktreePath: wtEnd.worktreeRoot }, opts);
    expect(fs.existsSync(wtEnd.worktreeRoot)).toBe(false);

    for (let i = 0; i < 270; i += 1) {
      resolveGitContext(path.join(tmpDir, `non-git-${i}`));
    }
    const ctx = resolveGitContext(repoDir);
    expect(ctx.repo_root).toBeTruthy();
  });

  it("maps changed source files to affected unit tests via reverse import graph", () => {
    const res = selectAffectedTests({
      repoRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."),
      files: ["./src/app/(dashboard)/dashboard/agents/components/officeLayout.js"],
    });
    expect(res.selectedTests).toContain("tests/unit/agent-office-layout.test.js");
  });

  it("rejects git option injection in worktree, merge queue, and testSmart diffBase, and releases claims on done heartbeat", async () => {
    const opts = { dbPath };
    await expect(
      ensureAgentWorktree({ sessionId: "bad-wt", repoRoot: repoDir, baseBranch: "--orphan" }, opts)
    ).rejects.toThrow();
    await expect(
      ensureAgentWorktree({ sessionId: "missing", repoRoot: path.join(tmpDir, "missing-repo") }, opts)
    ).rejects.toThrow();

    const wt = await ensureAgentWorktree({ sessionId: "wt-sec", repoRoot: repoDir, baseBranch: "main" }, opts);
    await expect(
      enqueueMerge(
        {
          sessionId: "wt-sec",
          repoRoot: repoDir,
          worktreeRoot: wt.worktreeRoot,
          branch: wt.branch,
          targetBranch: "--exec=touch /tmp/pwn",
        },
        opts
      )
    ).rejects.toThrow();
    await expect(
      enqueueMerge(
        {
          sessionId: "wt-sec",
          repoRoot: repoDir,
          worktreeRoot: tmpDir,
          branch: wt.branch,
          targetBranch: "main",
        },
        opts
      )
    ).rejects.toThrow();
    execFileSync("git", ["worktree", "remove", "--force", wt.worktreeRoot], { cwd: repoDir, stdio: "ignore" });

    expect(() => selectAffectedTests({ repoRoot: repoDir, diffBase: "--output=/tmp/evil" })).toThrow();

    await registerAgent({ sessionId: "s-done", harness: "claude", projectRoot: repoDir, pid: process.pid }, opts);
    await addClaims("s-done", ["src/done.js"], { projectRoot: repoDir, kind: "editing" }, opts);
    await heartbeat("s-done", { status: "done" }, opts);
    const db = await getAgentBoardDb(opts);
    const activeAfterDone = db.all(
      "SELECT * FROM file_claims WHERE session_id = 's-done' AND kind IN ('planned', 'editing')"
    );
    expect(activeAfterDone.length).toBe(0);
  });
});
