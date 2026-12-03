import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addClaims,
  checkConflicts,
  checkPidAlive,
  closeAgentBoardDb,
  detectOrphans,
  endAgent,
  exportAudit,
  forceReleaseClaims,
  getDriftReport,
  getSettings,
  listAgents,
  listAudit,
  listEvents,
  markStale,
  recordAudit,
  recordFileEvent,
  registerAgent,
  setSettings,
  takeoverStaleAgent,
  writeLocalSnapshot,
} from "@/lib/agents/agentBoard.js";
import { clearGitContextCache, resolveGitContext } from "@/lib/agents/gitContext.js";
import {
  exportSettingsJson,
  importSettingsJson,
  listPresets,
  resolveSettings,
} from "@/lib/agents/presets.js";
import { backup, listBackups, prune, restore } from "@/lib/agents/shadowBackup.js";

function initGitRepo(dir) {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "init\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

describe("agentBoard v2", () => {
  let tmpDir;
  let dbPath;
  let repoDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-board-v2-"));
    dbPath = path.join(tmpDir, "agent-board.db");
    repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    process.env.AGENT_BOARD_DB = dbPath;
    clearGitContextCache();
  });

  afterEach(async () => {
    await closeAgentBoardDb({ dbPath });
    delete process.env.AGENT_BOARD_DB;
    clearGitContextCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("resolves git context, caches per cwd, returns null outside git, and isolates conflicts by worktree", async () => {
    const outsideDir = path.join(tmpDir, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    expect(resolveGitContext(outsideDir)).toBeNull();

    initGitRepo(repoDir);
    const wt2Dir = path.join(tmpDir, "repo-wt2");
    execFileSync("git", ["worktree", "add", "-b", "feat-b", wt2Dir], { cwd: repoDir, stdio: "ignore" });

    const ctx1 = resolveGitContext(repoDir);
    const ctx2 = resolveGitContext(wt2Dir);
    expect(ctx1).toBeTruthy();
    expect(ctx2).toBeTruthy();
    expect(ctx1.repo_root).toBe(ctx2.repo_root);
    expect(ctx1.worktree_root).not.toBe(ctx2.worktree_root);
    expect(ctx1.branch).toBe("main");
    expect(ctx2.branch).toBe("feat-b");

    const fileWt1 = path.join(repoDir, "shared.js");
    const fileWt2 = path.join(wt2Dir, "shared.js");
    fs.writeFileSync(fileWt1, "export const v = 1;\n");
    fs.writeFileSync(fileWt2, "export const v = 2;\n");

    const t0 = 1_700_000_000_000;
    const a1 = await registerAgent({ sessionId: "s-wt1", harness: "claude", cwd: repoDir, projectRoot: repoDir, now: t0 });
    const a2 = await registerAgent({ sessionId: "s-wt2", harness: "gemini", cwd: wt2Dir, projectRoot: wt2Dir, now: t0 });
    expect(a1.repo_root).toBe(ctx1.repo_root);
    expect(a1.worktree_root).toBe(ctx1.worktree_root);
    expect(a2.worktree_root).toBe(ctx2.worktree_root);

    await addClaims("s-wt1", [fileWt1], { kind: "editing", now: t0 });

    const crossWorktreeConflicts = await checkConflicts({
      sessionId: "s-wt2",
      paths: [fileWt2],
      cwd: wt2Dir,
      op: "edit",
      now: t0 + 1000,
    });
    expect(crossWorktreeConflicts).toEqual([]);

    await registerAgent({ sessionId: "s-wt1-b", harness: "codex", cwd: repoDir, projectRoot: repoDir, now: t0 });
    const sameWorktreeConflicts = await checkConflicts({
      sessionId: "s-wt1-b",
      paths: [fileWt1],
      cwd: repoDir,
      op: "edit",
      now: t0 + 1000,
    });
    expect(sameWorktreeConflicts).toHaveLength(1);
    expect(sameWorktreeConflicts[0].reason).toBe("claimed");

    const switchConflict = await checkConflicts({
      sessionId: "s-wt1-b",
      cwd: repoDir,
      command: "git switch feat-b",
      now: t0 + 1000,
    });
    expect(switchConflict).toHaveLength(1);
    expect(switchConflict[0]).toMatchObject({
      otherSessionId: "s-wt1",
      reason: "worktree_destructive",
      op: "git_switch",
      severity: "high",
    });

    const switchOtherWt = await checkConflicts({
      sessionId: "s-wt2",
      cwd: wt2Dir,
      command: "git switch main",
      now: t0 + 1000,
    });
    expect(switchOtherWt).toEqual([]);
  });

  it("handles orphan detection with dead PID, grace period, advisory downgrade, and stale takeover", async () => {
    const t0 = 1_700_000_000_000;
    const f1 = path.join(repoDir, "orphan.js");
    fs.writeFileSync(f1, "export const x = 1;\n");

    expect(checkPidAlive(process.pid)).toBe(true);
    expect(checkPidAlive(999_999_999)).toBe(false);

    await registerAgent({ sessionId: "s-dead", harness: "claude", cwd: repoDir, projectRoot: repoDir, pid: 999_999_999, now: t0 });
    await registerAgent({ sessionId: "s-live", harness: "gemini", cwd: repoDir, projectRoot: repoDir, pid: process.pid, now: t0 });
    await addClaims("s-dead", [f1], { kind: "editing", now: t0 });

    const beforeGrace = await detectOrphans({ projectRoot: repoDir, now: t0 + 5000 });
    expect(beforeGrace.orphanedCount).toBe(0);

    const afterGrace = await detectOrphans({ projectRoot: repoDir, now: t0 + 20_000 });
    expect(afterGrace.orphanedCount).toBe(1);
    expect(afterGrace.orphanedSessions).toEqual(["s-dead"]);

    const conflictsAfterOrphan = await checkConflicts({ sessionId: "s-live", paths: [f1], cwd: repoDir, now: t0 + 21_000 });
    expect(conflictsAfterOrphan).toEqual([]);

    const takeoverRes = await takeoverStaleAgent("s-dead", "s-live", { now: t0 + 22_000 });
    expect(takeoverRes.transferredCount).toBe(1);

    const agents = await listAgents({ projectRoot: repoDir, includeDone: true, markStaleFirst: false, now: t0 + 22_000 });
    const deadRow = agents.find((a) => a.session_id === "s-dead");
    const liveRow = agents.find((a) => a.session_id === "s-live");
    expect(deadRow.status).toBe("completed");
    expect(liveRow.claims).toHaveLength(1);

    await setSettings(repoDir, { preset: "strict-refactor" }, { now: t0 + 23_000 });
    await markStale({ projectRoot: repoDir, staleMinutes: 1, now: t0 + 120_000 });
    await expect(takeoverStaleAgent("s-live", "s-dead", { now: t0 + 121_000 })).rejects.toThrow(/disabled/i);
  });

  it("supports glob/repo-lock scopes, shared-write/read-pin modes, and emits read_pin_stale on edit", async () => {
    const t0 = 1_700_000_000_000;
    const srcDir = path.join(repoDir, "src");
    fs.mkdirSync(srcDir, { recursive: true });
    const aJs = path.join(srcDir, "a.js");
    const bJs = path.join(srcDir, "b.js");
    fs.writeFileSync(aJs, "const a = 1;\n");
    fs.writeFileSync(bJs, "const b = 2;\n");

    await registerAgent({ sessionId: "s1", harness: "claude", cwd: repoDir, projectRoot: repoDir, now: t0 });
    await registerAgent({ sessionId: "s2", harness: "gemini", cwd: repoDir, projectRoot: repoDir, now: t0 });

    const [globClaim] = await addClaims("s1", ["src/*.js"], { scope: "glob", mode: "shared-write", now: t0 });
    expect(globClaim.scope).toBe("glob");
    expect(globClaim.mode).toBe("shared-write");

    const sharedOk = await checkConflicts({ sessionId: "s2", paths: [aJs], mode: "shared-write", cwd: repoDir, now: t0 + 100 });
    expect(sharedOk).toEqual([]);

    const exclusiveConflict = await checkConflicts({ sessionId: "s2", paths: [aJs], mode: "exclusive", cwd: repoDir, now: t0 + 100 });
    expect(exclusiveConflict).toHaveLength(1);

    await addClaims("s2", [bJs], { scope: "file", mode: "read-pin", now: t0 + 200 });
    const pinEditOk = await checkConflicts({ sessionId: "s1", paths: [bJs], cwd: repoDir, now: t0 + 300 });
    expect(pinEditOk).toEqual([]);

    const ev = await recordFileEvent({ sessionId: "s1", path: bJs, op: "edit", tool: "Edit", ts: t0 + 400 });
    expect(ev.readPinAlerts).toHaveLength(1);
    expect(ev.readPinAlerts[0]).toMatchObject({
      type: "read_pin_stale",
      sessionId: "s2",
      editedBy: "s1",
      path: fs.realpathSync(bJs),
    });

    const staleRows = await listEvents({ sessionId: "s2", eventType: "read_pin_stale" });
    expect(staleRows).toHaveLength(1);
    expect(staleRows[0].path).toBe(fs.realpathSync(bJs));
  });

  it("classifies drift: unclaimed_edit, phantom_claim, external_collision (human_edited), scope_creep, ignore_patterns, tool_generated", async () => {
    const t0 = 1_700_000_000_000;
    const fClaimed = path.join(repoDir, "claimed.js");
    const fPhantom = path.join(repoDir, "phantom.js");
    const fUnclaimed = path.join(repoDir, "unclaimed.js");
    const fLock = path.join(repoDir, "package-lock.json");
    const fFmt = path.join(repoDir, "formatted.js");
    fs.writeFileSync(fClaimed, "v1\n");
    fs.writeFileSync(fPhantom, "v1\n");
    fs.writeFileSync(fUnclaimed, "v1\n");
    fs.writeFileSync(fLock, "{}\n");
    fs.writeFileSync(fFmt, "v1\n");

    const baseHash = crypto.createHash("sha256").update("v1\n").digest("hex");
    const humanHash = crypto.createHash("sha256").update("human-edit\n").digest("hex");

    await registerAgent({ sessionId: "s1", harness: "claude", cwd: repoDir, projectRoot: repoDir, now: t0 });
    const [c1] = await addClaims("s1", [fClaimed, fPhantom], { kind: "planned", now: t0 });
    expect(c1.base_hash).toBe(baseHash);

    await recordFileEvent({ sessionId: "s1", path: fClaimed, op: "edit", tool: "Edit", shaBefore: humanHash, ts: t0 + 1000 });
    await recordFileEvent({ sessionId: "s1", path: fUnclaimed, op: "edit", tool: "Edit", ts: t0 + 2000 });
    await recordFileEvent({ sessionId: "s1", path: fLock, op: "write", tool: "Bash", ts: t0 + 3000 });
    await recordFileEvent({ sessionId: "s1", path: fFmt, op: "edit", tool: "Bash", command: "npx prettier --write formatted.js", ts: t0 + 4000 });

    const completed = await endAgent("s1", { status: "completed", includeDrift: true, now: t0 + 5000 });
    expect(completed.status).toBe("completed");
    const drift = completed.drift;
    expect(drift.phantom_claim).toEqual([fs.realpathSync(fPhantom)]);
    expect(drift.unclaimed_edit).toEqual([fs.realpathSync(fUnclaimed)]);
    expect(drift.tool_generated).toEqual([fs.realpathSync(fFmt)]);
    expect(drift.actual).not.toContain(fs.realpathSync(fLock));
    expect(drift.external_collision).toHaveLength(1);
    expect(drift.external_collision[0]).toMatchObject({
      path: fs.realpathSync(fClaimed),
      human_edited: true,
    });
    expect(drift.scope_creep).toBe(true);
    expect(drift.scopeCreepPercent).toBe(50);

    const directReport = await getDriftReport({ sessionId: "s1" });
    expect(directReport.scope_creep).toBe(true);
  });

  it("resolves presets, enforces strict-refactor failsafe, exports/imports JSON, and logs audit_events", async () => {
    expect(listPresets().map((p) => p.preset)).toEqual([
      "solo-fast",
      "parallel-dev",
      "strict-refactor",
      "autonomous-swarm",
    ]);

    const merged = resolveSettings({
      preset: "solo-fast",
      overrides: { lease_minutes: 90 },
    });
    expect(merged.conflict_policy).toBe("advisory");
    expect(merged.lease_minutes).toBe(90);
    expect(merged.failsafe_on_timeout).toBe("fail-open");

    expect(() =>
      resolveSettings({ preset: "parallel-dev", failsafe_on_timeout: "fail-closed-on-delete-only" }, { strict: true })
    ).toThrow();

    const strict = await setSettings(repoDir, { preset: "strict-refactor" }, { actor: "admin", now: 1000 });
    expect(strict.failsafe_on_timeout).toBe("fail-closed-on-delete-only");

    const exported = exportSettingsJson(strict);
    const reimported = importSettingsJson(exported);
    expect(reimported.preset).toBe("strict-refactor");
    expect(reimported.failsafe_on_timeout).toBe("fail-closed-on-delete-only");

    await registerAgent({ sessionId: "s-audit", harness: "claude", cwd: repoDir, projectRoot: repoDir, now: 1000 });
    await addClaims("s-audit", [path.join(repoDir, "x.js")], { now: 1000 });
    await forceReleaseClaims("s-audit", "moderator", { now: 2000 });
    await recordAudit({ action: "override", actor: "human", sessionId: "s-audit", projectRoot: repoDir, details: { cmd: "rm x.js", cookie: "synthetic-cookie-value", nested: { authorization: "synthetic-auth-value" } }, ts: 3000 });

    const audits = await listAudit({ projectRoot: repoDir });
    expect(audits.map((a) => a.action)).toEqual(["override", "force_release", "settings_change"]);
    expect(audits[0].details_json).not.toContain("synthetic-cookie-value");
    expect(audits[0].details_json).not.toContain("synthetic-auth-value");
    const exportedAudit = await exportAudit({ projectRoot: repoDir });
    expect(exportedAudit.count).toBe(3);
  });

  it("writes local AGENT_BOARD.md and updates .git/info/exclude only when write_local_markdown is true", async () => {
    initGitRepo(repoDir);
    const disabled = await writeLocalSnapshot(repoDir);
    expect(disabled.written).toBe(false);
    expect(fs.existsSync(path.join(repoDir, ".9router", "AGENT_BOARD.md"))).toBe(false);

    await setSettings(repoDir, { write_local_markdown: true });
    await registerAgent({ sessionId: "s-snap", harness: "claude", cwd: repoDir, projectRoot: repoDir, task: "Snapshot test" });

    const res1 = await writeLocalSnapshot(repoDir);
    expect(res1.written).toBe(true);
    expect(fs.existsSync(res1.path)).toBe(true);
    expect(fs.readFileSync(res1.path, "utf8")).toContain("s-snap");

    const excludePath = path.join(repoDir, ".git", "info", "exclude");
    const excludeText1 = fs.readFileSync(excludePath, "utf8");
    expect(excludeText1.split(/\r?\n/).filter((l) => l.trim() === ".9router/")).toHaveLength(1);

    await writeLocalSnapshot(repoDir);
    const excludeText2 = fs.readFileSync(excludePath, "utf8");
    expect(excludeText2.split(/\r?\n/).filter((l) => l.trim() === ".9router/")).toHaveLength(1);
  });

  it("creates shadow backups with 0700, restores safely without overwriting newer files unless forced, and prunes expired", () => {
    const fakeHome = path.join(tmpDir, "home");
    fs.mkdirSync(fakeHome, { recursive: true });
    const env = { HOME: fakeHome, NATIVE_CONTROL_HOME: fakeHome };

    const targetFile = path.join(repoDir, "important.txt");
    fs.writeFileSync(targetFile, "original-v1\n");

    const t0 = 1_700_000_000_000;
    const b1 = backup([targetFile], { env, now: t0 });
    expect(b1.files).toHaveLength(1);
    expect(fs.statSync(b1.dir).mode & 0o777).toBe(0o700);
    expect(listBackups(env)).toHaveLength(1);

    fs.writeFileSync(targetFile, "newer-v2\n");
    const newerTime = new Date(t0 + 5000);
    fs.utimesSync(targetFile, newerTime, newerTime);

    const noForceRes = restore(b1.id, { env });
    expect(noForceRes.restored).toEqual([]);
    expect(noForceRes.skipped).toHaveLength(1);
    expect(noForceRes.skipped[0].reason).toBe("newer_file_exists");
    expect(fs.readFileSync(targetFile, "utf8")).toBe("newer-v2\n");

    const forceRes = restore(b1.id, { env, force: true });
    expect(forceRes.restored).toEqual([fs.realpathSync(targetFile)]);
    expect(fs.readFileSync(targetFile, "utf8")).toBe("original-v1\n");

    expect(() => restore(b1.id, { env, onlyPaths: [path.join(repoDir, "other.txt")] })).toThrow(/outside/i);
    expect(() => restore(b1.id, { env, targetPath: "/tmp/evil" })).toThrow(/outside/i);

    const b2 = backup([targetFile], { env, now: t0 + 30 * 3_600_000 });
    const pruned = prune(24, { env, now: t0 + 30 * 3_600_000 + 1000 });
    expect(pruned.prunedIds).toEqual([b1.id]);
    expect(listBackups(env).map((b) => b.id)).toEqual([b2.id]);
  });

  it("enforces workspace confinement, symlink rejection, and non-repeating last restore", () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "shadow-confine-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "shadow-confine-repo-"));
    const outsideFile = path.join(os.tmpdir(), `shadow-outside-${Date.now()}.txt`);
    fs.writeFileSync(outsideFile, "secret\n");
    const env = { HOME: fakeHome, NATIVE_CONTROL_HOME: fakeHome };
    try {
      const f = path.join(repoDir, "app.js");
      fs.writeFileSync(f, "v1\n");
      const c1 = backup([f], { env, baseDir: repoDir, sessionId: "s-last", now: 1_700_000_000_000 });
      fs.writeFileSync(f, "v2\n");
      const c2 = backup([f], { env, baseDir: repoDir, sessionId: "s-last", now: 1_700_000_001_000 });
      fs.writeFileSync(f, "v3\n");

      const r1 = restore("last", { env, cwd: repoDir, sessionId: "s-last", force: true });
      expect(r1.id).toBe(c2.id);
      expect(fs.readFileSync(f, "utf8")).toBe("v2\n");

      const r2 = restore("last", { env, cwd: repoDir, sessionId: "s-last", force: true });
      expect(r2.id).toBe(c1.id);
      expect(fs.readFileSync(f, "utf8")).toBe("v1\n");

      const linkPath = path.join(repoDir, "link.txt");
      fs.symlinkSync(outsideFile, linkPath);
      expect(() => backup([linkPath], { env, baseDir: repoDir })).toThrow(/symlink/i);
      expect(() => backup([outsideFile], { env, baseDir: repoDir })).toThrow(/escape/i);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(outsideFile, { force: true });
    }
  });
});
