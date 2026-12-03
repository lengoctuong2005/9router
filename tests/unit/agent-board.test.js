import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addClaims,
  checkConflicts,
  closeAgentBoardDb,
  endAgent,
  getAgentBoardDb,
  getPlannedVsActual,
  getSettings,
  heartbeat,
  listAgents,
  listEvents,
  markStale,
  normalizeBoardPath,
  readAntigravityLeases,
  recordFileEvent,
  registerAgent,
  releaseClaims,
  setSettings,
} from "@/lib/agents/agentBoard.js";

const require = createRequire(import.meta.url);

describe("agentBoard", () => {
  let tmpDir;
  let dbPath;
  let projectDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-board-test-"));
    dbPath = path.join(tmpDir, "agent-board.db");
    projectDir = path.join(tmpDir, "repo");
    fs.mkdirSync(projectDir, { recursive: true });
    process.env.AGENT_BOARD_DB = dbPath;
  });

  afterEach(async () => {
    await closeAgentBoardDb({ dbPath });
    delete process.env.AGENT_BOARD_DB;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("opens SQLite DB in WAL mode with 0600 permissions", async () => {
    const db = await getAgentBoardDb();
    expect(db).toBeTruthy();
    expect(fs.existsSync(dbPath)).toBe(true);
    const stat = fs.statSync(dbPath);
    expect(stat.mode & 0o777).toBe(0o600);
    const modeRow = db.get("PRAGMA journal_mode");
    expect(String(modeRow.journal_mode).toLowerCase()).toBe("wal");
  });

  it("normalizes existing files, non-existent files under symlinked dirs, and rejects NUL", () => {
    const realTargetDir = path.join(tmpDir, "real-src");
    const linkDir = path.join(tmpDir, "link-src");
    fs.mkdirSync(realTargetDir, { recursive: true });
    fs.symlinkSync(realTargetDir, linkDir);

    const existingFile = path.join(realTargetDir, "a.js");
    fs.writeFileSync(existingFile, "export const a = 1;\n");

    expect(normalizeBoardPath(path.join(linkDir, "a.js"))).toBe(fs.realpathSync(existingFile));
    expect(normalizeBoardPath(path.join(linkDir, "sub", "..", "new.js"))).toBe(
      path.join(fs.realpathSync(realTargetDir), "new.js")
    );
    expect(() => normalizeBoardPath("/tmp/bad\0file.js")).toThrow(/NUL/i);
    expect(() => normalizeBoardPath("")).toThrow();
  });

  it("registers agents, redacts secrets in task, heartbeats, extends leases, and marks stale", async () => {
    const t0 = 1_700_000_000_000;
    const agent = await registerAgent({
      sessionId: "sess-1",
      harness: "claude",
      model: "claude-sonnet",
      cwd: projectDir,
      projectRoot: projectDir,
      task: "Fix auth with sk-1234567890abcdef",
      now: t0,
    });
    expect(agent.session_id).toBe("sess-1");
    expect(agent.task).not.toContain("sk-1234567890abcdef");
    expect(agent.task).toContain("[REDACTED]");

    const fileA = path.join(projectDir, "auth.js");
    fs.writeFileSync(fileA, "");
    const [claim] = await addClaims("sess-1", [fileA], {
      kind: "planned",
      intent: "Refactor login",
      leaseMinutes: 10,
      now: t0,
    });
    expect(claim.expires_at).toBe(t0 + 10 * 60_000);

    const t1 = t0 + 5 * 60_000;
    const beat = await heartbeat("sess-1", { extendLeaseMinutes: 20, now: t1 });
    expect(beat.last_heartbeat).toBe(t1);

    const agents = await listAgents({ projectRoot: projectDir, now: t1 });
    expect(agents).toHaveLength(1);
    expect(agents[0].claims[0].expires_at).toBe(t1 + 20 * 60_000);

    const tStale = t1 + 15 * 60_000;
    const staleRes = await markStale({ projectRoot: projectDir, staleMinutes: 10, now: tStale });
    expect(staleRes.markedCount).toBe(1);
    expect(staleRes.staleSessions).toEqual(["sess-1"]);

    await heartbeat("sess-1", { now: tStale + 1000 });
    const revived = await listAgents({ projectRoot: projectDir, now: tStale + 1000 });
    expect(revived[0].status).toBe("active");

    await endAgent("sess-1", { now: tStale + 2000 });
    const activeOnly = await listAgents({ projectRoot: projectDir, includeDone: false, now: tStale + 2000 });
    expect(activeOnly).toHaveLength(0);
  });

  it("detects claimed, symlink-aliased, delete_on_claimed, and recently_edited conflicts, while ignoring expired leases", async () => {
    const t0 = 1_700_000_000_000;
    const fileA = path.join(projectDir, "core.js");
    const linkA = path.join(projectDir, "core-link.js");
    fs.writeFileSync(fileA, "export default 1;\n");
    fs.symlinkSync(fileA, linkA);

    await registerAgent({ sessionId: "s1", harness: "claude", cwd: projectDir, projectRoot: projectDir, task: "Edit core", now: t0 });
    await registerAgent({ sessionId: "s2", harness: "gemini", cwd: projectDir, projectRoot: projectDir, task: "Cleanup", now: t0 });

    await addClaims("s1", [fileA], { kind: "editing", intent: "Update core", leaseMinutes: 30, now: t0 });

    const editConflicts = await checkConflicts({
      sessionId: "s2",
      paths: [linkA],
      op: "edit",
      now: t0 + 1000,
    });
    expect(editConflicts).toHaveLength(1);
    expect(editConflicts[0]).toMatchObject({
      path: fs.realpathSync(fileA),
      otherSessionId: "s1",
      otherHarness: "claude",
      otherTask: "Edit core",
      reason: "claimed",
      severity: "high",
    });

    const delConflicts = await checkConflicts({
      sessionId: "s2",
      paths: [fileA],
      op: "bash_rm",
      now: t0 + 1000,
    });
    expect(delConflicts).toHaveLength(1);
    expect(delConflicts[0].reason).toBe("delete_on_claimed");
    expect(delConflicts[0].severity).toBe("high");

    const afterExpiry = t0 + 31 * 60_000;
    const expiredConflicts = await checkConflicts({
      sessionId: "s2",
      paths: [fileA],
      op: "edit",
      now: afterExpiry,
    });
    expect(expiredConflicts).toHaveLength(0);

    await recordFileEvent({
      sessionId: "s1",
      path: fileA,
      op: "edit",
      tool: "Edit",
      ts: afterExpiry + 1000,
    });
    const recentConflicts = await checkConflicts({
      sessionId: "s2",
      paths: [fileA],
      op: "edit",
      now: afterExpiry + 60_000,
    });
    expect(recentConflicts).toHaveLength(1);
    expect(recentConflicts[0].reason).toBe("recently_edited");
  });

  it("tracks planned vs actual edits and releases claims", async () => {
    const t0 = 1_700_000_000_000;
    const f1 = path.join(projectDir, "f1.js");
    const f2 = path.join(projectDir, "f2.js");
    const f3 = path.join(projectDir, "f3.js");
    fs.writeFileSync(f1, "");
    fs.writeFileSync(f2, "");
    fs.writeFileSync(f3, "");

    await registerAgent({ sessionId: "s1", harness: "codex", cwd: projectDir, projectRoot: projectDir, now: t0 });
    await addClaims("s1", [f1, f2], { kind: "planned", now: t0 });
    await recordFileEvent({ sessionId: "s1", path: f1, op: "edit", tool: "Edit", ts: t0 + 1000 });
    await recordFileEvent({ sessionId: "s1", path: f3, op: "write", tool: "Write", ts: t0 + 2000 });

    const diff = await getPlannedVsActual({ sessionId: "s1" });
    expect(diff.matched).toEqual([fs.realpathSync(f1)]);
    expect(diff.untouchedPlanned).toEqual([fs.realpathSync(f2)]);
    expect(diff.unplannedEdits).toEqual([fs.realpathSync(f3)]);

    const events = await listEvents({ sessionId: "s1" });
    expect(events).toHaveLength(2);

    const rel = await releaseClaims("s1", [f2]);
    expect(rel.releasedCount).toBe(1);
  });

  it("persists per-project settings with defaults and validation", async () => {
    const defaults = await getSettings(projectDir);
    expect(defaults.conflict_policy).toBe("warn");
    expect(defaults.lease_minutes).toBe(30);
    expect(defaults.stale_minutes).toBe(10);
    expect(defaults.protect_deletes).toBe(true);

    const updated = await setSettings(projectDir, {
      conflict_policy: "block",
      lease_minutes: 45,
      stale_minutes: 15,
      protect_deletes: false,
    });
    expect(updated.conflict_policy).toBe("block");
    expect(updated.lease_minutes).toBe(45);
    expect(updated.stale_minutes).toBe(15);
    expect(updated.protect_deletes).toBe(false);

    await expect(setSettings(projectDir, { conflict_policy: "invalid" })).rejects.toThrow();
  });

  it("reads Antigravity resource_leases read-only without mutating turn_queue.db", () => {
    const missing = readAntigravityLeases(path.join(tmpDir, "missing.db"));
    expect(missing.exists).toBe(false);
    expect(missing.leases).toEqual([]);

    const tqPath = path.join(tmpDir, "turn_queue.db");
    const { DatabaseSync } = require("node:sqlite");
    const tq = new DatabaseSync(tqPath);
    tq.exec(`
      CREATE TABLE resource_leases (
        resource_id TEXT PRIMARY KEY,
        holder_agent_id TEXT,
        priority_tier INTEGER,
        fencing_token INTEGER,
        acquired_at INTEGER,
        expires_at INTEGER
      );
      INSERT INTO resource_leases VALUES ('src/app.js', 'ag-worker-1', 1, 7, 1000, 2000);
    `);
    tq.close();

    const res = readAntigravityLeases(tqPath);
    expect(res.exists).toBe(true);
    expect(res.leases).toHaveLength(1);
    expect(res.leases[0]).toMatchObject({
      resourceId: "src/app.js",
      holderAgentId: "ag-worker-1",
      priorityTier: 1,
      fencingToken: 7,
    });
  });

  it("supports optional sessionId in checkConflicts, global '' settings with camelCase keys, string getPlannedVsActual, and cwd/pid updates", async () => {
    const t0 = 1_700_000_000_000;
    const otherProject = path.join(tmpDir, "other-repo");
    fs.mkdirSync(otherProject, { recursive: true });
    const fileA = path.join(projectDir, "shared.js");
    const fileB = path.join(otherProject, "other.js");
    fs.writeFileSync(fileA, "");
    fs.writeFileSync(fileB, "");

    await registerAgent({ sessionId: "s1", harness: "claude", cwd: projectDir, projectRoot: projectDir, now: t0 });
    await registerAgent({ sessionId: "s2", harness: "gemini", cwd: projectDir, projectRoot: projectDir, now: t0 });
    await registerAgent({ sessionId: "s3", harness: "codex", cwd: otherProject, projectRoot: otherProject, now: t0 });

    await addClaims("s1", ["shared.js"], { kind: "editing", cwd: projectDir, now: t0 });
    await addClaims("s2", ["shared.js"], { kind: "planned", cwd: projectDir, now: t0 });
    await addClaims("s3", ["other.js"], { kind: "planned", cwd: otherProject, now: t0 });

    const byPathNoSession = await checkConflicts({ paths: ["shared.js"], cwd: projectDir, now: t0 + 100 });
    expect(byPathNoSession).toHaveLength(2);

    const overviewAll = await checkConflicts({ now: t0 + 100 });
    expect(overviewAll).toHaveLength(1);
    expect(overviewAll[0]).toMatchObject({
      path: fs.realpathSync(fileA),
      reason: "claimed",
      severity: "high",
    });

    const overviewOther = await checkConflicts({ projectRoot: otherProject, now: t0 + 100 });
    expect(overviewOther).toHaveLength(0);

    const globalUpdated = await setSettings("", {
      conflictPolicy: "block",
      leaseMinutes: 25,
      staleMinutes: 12,
      protectDeletes: false,
      recentEditMinutes: 8,
    });
    expect(globalUpdated).toMatchObject({
      project_root: "",
      conflict_policy: "block",
      lease_minutes: 25,
      stale_minutes: 12,
      protect_deletes: false,
      recent_edit_minutes: 8,
    });
    const globalRead = await getSettings("");
    expect(globalRead.conflict_policy).toBe("block");

    await recordFileEvent({ sessionId: "s1", path: "shared.js", op: "edit", cwd: projectDir, ts: t0 + 200 });
    const bySessionStr = await getPlannedVsActual("s1");
    expect(bySessionStr.matched).toEqual([fs.realpathSync(fileA)]);
    const byRootStr = await getPlannedVsActual(projectDir);
    expect(byRootStr.matched).toEqual([fs.realpathSync(fileA)]);

    const subDir = path.join(projectDir, "sub");
    fs.mkdirSync(subDir, { recursive: true });
    const hb = await heartbeat("s1", { cwd: subDir, projectRoot: projectDir, pid: 4242, now: t0 + 300 });
    expect(hb.cwd).toBe(fs.realpathSync(subDir));
    expect(hb.pid).toBe(4242);
  });

  it("endAgent preserves user-created linked worktrees outside .worktrees/", async () => {
    const { execFileSync } = require("node:child_process");
    const repoDir = path.join(tmpDir, "git-repo");
    const userWorktree = path.join(tmpDir, "user-linked-wt");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["worktree", "add", userWorktree, "-b", "feat/user-wt"], { cwd: repoDir, stdio: "ignore" });

    await registerAgent({
      sessionId: "s-user-wt",
      harness: "claude",
      cwd: userWorktree,
      projectRoot: repoDir,
      repoRoot: repoDir,
      worktreeRoot: userWorktree,
      branch: "feat/user-wt",
    });

    await endAgent("s-user-wt", { worktreePath: userWorktree });
    expect(fs.existsSync(userWorktree)).toBe(true);
    expect(fs.existsSync(path.join(userWorktree, "README.md"))).toBe(true);
  });
});
