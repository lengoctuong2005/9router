import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildTaskDag,
  dirsOverlap,
  normalizeSliceDirs,
  sliceGoalByDirectories,
} from "@/lib/agents/taskDag.js";
import { hydrateWorktree } from "@/lib/agents/worktreeHydrate.js";
import {
  allocateEphemeralStateSlot,
  buildEphemeralEnv,
  reapExpiredStateSlots,
  releaseEphemeralStateSlot,
} from "@/lib/agents/ephemeralStateFork.js";
import {
  VALID_SYMBOL_RE,
  applySymbolRename,
  findSymbolRefs,
} from "@/lib/agents/symRefactor.js";
import {
  assertAdrCompliantEdit,
  checkAdrLocksForPaths,
  globToRegex,
  listAdrLocks,
  lockAdrDecision,
  releaseAdrLock,
} from "@/lib/agents/adrLock.js";
import {
  bisectAgentAttribution,
  classifyFailureOrigin,
  defaultRunCommand,
} from "@/lib/agents/autoBisect.js";
import {
  DEFAULT_BUILD_TEST_PATTERNS,
  createSilentSpinWatchdog,
  evaluateAgentActivity,
  isLegitimateLongCommand,
} from "@/lib/agents/silentSpinWatchdog.js";
import {
  DEFAULT_THRESHOLDS,
  evaluateCanarySamples,
  runCanaryWatch,
} from "../../scripts/canary-health-guard.mjs";
import { createReleaseSnapshot } from "../../scripts/release-snapshot.mjs";
import { GET as healthRouteGet } from "@/app/api/health/route.js";

function sha256Text(text) {
  return crypto.createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function getGuaranteedDeadPid() {
  const res = spawnSync(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  return res.pid;
}

describe("wave-next 8 agentic and deployment safety upgrades", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-wave-next-8-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("taskDag", () => {
    it("serializes overlapping directories, keeps disjoint waves parallel, computes CPM hints, and rejects cycles", () => {
      const root = path.join(tmpDir, "repo");
      fs.mkdirSync(path.join(root, "src/lib/agents"), { recursive: true });
      fs.mkdirSync(path.join(root, "src/app/api"), { recursive: true });
      fs.mkdirSync(path.join(root, "src/app/dashboard"), { recursive: true });

      expect(normalizeSliceDirs(["src/lib", "../outside"], root)).toEqual([
        path.join(root, "src/lib"),
      ]);
      expect(dirsOverlap(["src/lib"], ["src/lib/agents"], root)).toBe(true);
      expect(dirsOverlap(["src/app/api"], ["src/app/dashboard"], root)).toBe(false);

      const sliced = sliceGoalByDirectories(
        "Update database schema in src/lib/db and add api route in src/app/api",
        ["src/lib/db", "src/app/api", "src/app/dashboard"],
        { projectRoot: root }
      );
      expect(sliced.map((s) => s.relDir)).toEqual(["src/lib/db", "src/app/api"]);

      const dag = buildTaskDag(
        [
          { id: "core-base", layer: "core", allowedDirs: ["src/lib"], duration: 6 },
          { id: "core-sub", layer: "api", allowedDirs: ["src/lib/agents"], duration: 4 },
          { id: "ui-branch", layer: "ui", allowedDirs: ["src/app/dashboard"], duration: 2 },
          {
            id: "ui-leaf",
            layer: "test",
            allowedDirs: ["tests/unit"],
            dependsOn: ["ui-branch"],
            duration: 1,
          },
          {
            id: "window-leaf",
            layer: "ui",
            allowedDirs: ["src/components"],
            duration: 1,
            preferWindowCombo: true,
          },
        ],
        {
          projectRoot: root,
          strongestCombo: "opus-strong",
          fastCombo: "haiku-fast",
          windowCombo: "codex-5h",
          balancedCombo: "sonnet-bal",
        }
      );

      expect(dag.implicitDependencies).toEqual([
        { from: "core-base", to: "core-sub", reason: "overlapping_dirs" },
      ]);
      expect(dag.waves[0]).toEqual(["core-base", "ui-branch", "window-leaf"]);
      expect(dag.waves[1]).toEqual(["core-sub", "ui-leaf"]);
      expect(dag.makespan).toBe(10);
      expect(dag.criticalPathIds).toEqual(["core-base", "core-sub"]);
      expect(dag.slackById["core-base"]).toBe(0);
      expect(dag.slackById["core-sub"]).toBe(0);
      expect(dag.slackById["ui-branch"]).toBe(7);
      expect(dag.slackById["ui-leaf"]).toBe(7);
      expect(dag.tasksById["core-base"].routingHint).toMatchObject({
        tier: "strongest",
        combo: "opus-strong",
        warmCache: true,
      });
      expect(dag.tasksById["ui-branch"].routingHint).toMatchObject({
        tier: "balanced",
        combo: "sonnet-bal",
      });
      expect(dag.tasksById["ui-leaf"].routingHint).toMatchObject({
        tier: "fast-cheap",
        combo: "haiku-fast",
      });
      expect(dag.tasksById["window-leaf"].routingHint).toMatchObject({
        tier: "5h-window",
        combo: "codex-5h",
      });

      expect(() =>
        buildTaskDag(
          [
            { id: "a", dependsOn: ["b"] },
            { id: "b", dependsOn: ["a"] },
          ],
          { projectRoot: root }
        )
      ).toThrow(/cycle/i);

      try {
        buildTaskDag([{ id: "self", dependsOn: ["self"] }], { projectRoot: root });
        expect.unreachable("self-cycle should throw");
      } catch (err) {
        expect(err.code).toBe("ERR_TASK_CYCLE");
      }
    });
  });

  describe("worktreeHydrate", () => {
    it("creates safe symlinks, copies .env.test with 0600 mode, blocks symlink escapes, and resolves CARGO_TARGET_DIR", () => {
      const repoRoot = path.join(tmpDir, "repo");
      const worktreeRoot = path.join(tmpDir, "wt");
      const outsideDir = path.join(tmpDir, "outside");

      fs.mkdirSync(path.join(repoRoot, "node_modules", "pkg"), { recursive: true });
      fs.mkdirSync(path.join(repoRoot, "rust", "agent-board-hook", "target"), { recursive: true });
      fs.mkdirSync(worktreeRoot, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      fs.writeFileSync(path.join(repoRoot, "node_modules", "pkg", "index.js"), "export default 1;\n");
      fs.writeFileSync(path.join(repoRoot, ".env.test"), "PORT=20128\n", { mode: 0o644 });
      fs.writeFileSync(path.join(outsideDir, "outside.txt"), "outside-data\n");
      fs.symlinkSync(outsideDir, path.join(repoRoot, "escape-dir"), "dir");
      fs.symlinkSync(outsideDir, path.join(worktreeRoot, "wt-escape"), "dir");

      const res = hydrateWorktree({
        repoRoot,
        worktreeRoot,
        symlinkDirs: ["node_modules"],
        envFiles: [".env.test"],
        copyFiles: ["escape-dir/outside.txt"],
      });

      expect(res.ok).toBe(true);
      expect(res.symlinksCreated.map((s) => s.path)).toEqual(["node_modules"]);
      const linkStat = fs.lstatSync(path.join(worktreeRoot, "node_modules"));
      expect(linkStat.isSymbolicLink()).toBe(true);

      const copiedEnvPath = path.join(worktreeRoot, ".env.test");
      expect(fs.readFileSync(copiedEnvPath, "utf8")).toBe("PORT=20128\n");
      expect(fs.statSync(copiedEnvPath).mode & 0o777).toBe(0o600);

      expect(res.skipped).toContainEqual({
        path: "escape-dir/outside.txt",
        reason: "unsafe_symlink_source",
        kind: "copy",
      });
      expect(res.CARGO_TARGET_DIR).toBe(
        fs.realpathSync(path.join(repoRoot, "rust", "agent-board-hook", "target"))
      );
      expect(res.env.CARGO_TARGET_DIR).toBe(res.CARGO_TARGET_DIR);

      expect(() =>
        hydrateWorktree({
          repoRoot,
          worktreeRoot,
          symlinkDirs: ["escape-dir"],
        })
      ).toThrow(/Symlink escape blocked/i);

      expect(() =>
        hydrateWorktree({
          repoRoot,
          worktreeRoot,
          symlinkDirs: ["../outside"],
        })
      ).toThrow(/traversal/i);

      expect(() =>
        hydrateWorktree({
          repoRoot,
          worktreeRoot,
          symlinkDirs: [],
          copyFiles: ["wt-escape/evil.txt"],
        })
      ).toThrow(/Symlink escape blocked/i);

      const repoWithoutCargo = path.join(tmpDir, "repo-no-cargo");
      const wt2 = path.join(tmpDir, "wt2");
      fs.mkdirSync(repoWithoutCargo, { recursive: true });
      fs.mkdirSync(wt2, { recursive: true });
      const customCargo = hydrateWorktree({
        repoRoot: repoWithoutCargo,
        worktreeRoot: wt2,
        symlinkDirs: [],
        sharedCargoTarget: path.join(tmpDir, "shared-cargo"),
      });
      expect(customCargo.CARGO_TARGET_DIR).toBe(path.join(tmpDir, "shared-cargo"));

      const disabledCargo = hydrateWorktree({
        repoRoot: repoWithoutCargo,
        worktreeRoot: wt2,
        symlinkDirs: [],
        sharedCargoTarget: false,
      });
      expect(disabledCargo.CARGO_TARGET_DIR).toBeNull();
      expect(disabledCargo.env).toEqual({});
    });
  });

  describe("ephemeralStateFork", () => {
    it("allocates unique slots concurrently, reaps dead-PID and expired locks, and isolates env vars", async () => {
      const rootDir = path.join(tmpDir, "slots");

      const allocated = await Promise.all([
        Promise.resolve().then(() => allocateEphemeralStateSlot({ sessionId: "s1", rootDir, maxSlots: 4 })),
        Promise.resolve().then(() => allocateEphemeralStateSlot({ sessionId: "s2", rootDir, maxSlots: 4 })),
        Promise.resolve().then(() => allocateEphemeralStateSlot({ sessionId: "s3", rootDir, maxSlots: 4 })),
      ]);

      const slotNums = allocated.map((s) => s.slot);
      expect(new Set(slotNums).size).toBe(3);
      for (const s of allocated) {
        expect(s.env).toEqual(buildEphemeralEnv(s));
        expect(s.env.DATA_DIR).toBe(s.dataDir);
        expect(s.env.TMPDIR).toBe(s.tmpDir);
        expect(s.env.AGENT_BOARD_DB).toBe(s.agentBoardDb);
        expect(s.env.NINEROUTER_PROMPT_DB_PATH).toBe(s.promptDbPath);
        expect(s.env.REDIS_DB).toBe(String(s.redisDb));
        expect(fs.existsSync(s.dataDir)).toBe(true);
        expect(fs.existsSync(s.tmpDir)).toBe(true);
      }

      const deadPid = getGuaranteedDeadPid();
      const now = Date.now();
      const slot3Lock = path.join(rootDir, "slot-3.lock.json");
      fs.writeFileSync(
        slot3Lock,
        JSON.stringify({
          slot: 3,
          sessionId: "dead-session",
          pid: deadPid,
          createdAt: now - 1000,
          expiresAt: now + 600_000,
        })
      );

      const reapRes = reapExpiredStateSlots(rootDir, now);
      expect(reapRes.count).toBe(1);
      expect(reapRes.reaped[0]).toMatchObject({
        slot: 3,
        sessionId: "dead-session",
        pid: deadPid,
        reason: "dead_pid",
      });

      const slot3Realloc = allocateEphemeralStateSlot({ sessionId: "s4", rootDir, maxSlots: 4, now });
      expect(slot3Realloc.slot).toBe(3);

      expect(() => allocateEphemeralStateSlot({ sessionId: "s5", rootDir, maxSlots: 4, now })).toThrow(
        /No ephemeral state slots available/
      );

      const mismatch = releaseEphemeralStateSlot(allocated[0], { sessionId: "wrong-session" });
      expect(mismatch.released).toBe(false);
      expect(mismatch.reason).toBe("session_mismatch");

      expect(() =>
        releaseEphemeralStateSlot({
          slot: 0,
          rootDir,
          lockPath: path.join(tmpDir, "outside-lock.json"),
          slotDir: path.join(tmpDir, "outside-dir"),
          cleanDir: true,
        })
      ).toThrow(/escapes rootDir/i);

      const rel = releaseEphemeralStateSlot(allocated[0], { cleanDir: true });
      expect(rel.released).toBe(true);
      expect(fs.existsSync(allocated[0].lockPath)).toBe(false);
      expect(fs.existsSync(allocated[0].slotDir)).toBe(false);

      const expiredSlot = allocateEphemeralStateSlot({
        sessionId: "exp",
        rootDir,
        ttlMs: 100,
        maxSlots: 4,
        now: 1_000_000,
      });
      const expiredReap = reapExpiredStateSlots(rootDir, 1_000_200);
      expect(expiredReap.reaped.some((r) => r.slot === expiredSlot.slot && r.reason === "expired")).toBe(true);
    });
  });

  describe("symRefactor", () => {
    it("respects symbol boundaries, aborts on stale SHA-256 without partial writes, and renames atomically", () => {
      const root = path.join(tmpDir, "sym-repo");
      fs.mkdirSync(path.join(root, "src"), { recursive: true });
      fs.mkdirSync(path.join(root, "node_modules", "ignored"), { recursive: true });

      const fileA = path.join(root, "src", "a.js");
      const fileB = path.join(root, "src", "b.js");
      const ignoredFile = path.join(root, "node_modules", "ignored", "x.js");

      const contentA = "const foo = 1;\nconst fooBar = 2;\nconst _foo = 3;\nexport { foo };\n";
      const contentB = "import { foo } from './a.js';\nexport const out = obj.foo + foo(1);\n";
      fs.writeFileSync(fileA, contentA, { mode: 0o640 });
      fs.writeFileSync(fileB, contentB, { mode: 0o644 });
      fs.writeFileSync(ignoredFile, "const foo = 999;\n");

      expect(VALID_SYMBOL_RE.test("valid_Name$1")).toBe(true);
      expect(VALID_SYMBOL_RE.test("1bad")).toBe(false);

      const refs = findSymbolRefs({ rootDir: root, symbol: "foo" });
      expect(refs.totalMatches).toBe(5);
      expect(refs.matches.every((m) => !m.file.includes("node_modules"))).toBe(true);
      expect(Object.keys(refs.fileHashes).sort()).toEqual(["src/a.js", "src/b.js"]);

      expect(() =>
        applySymbolRename({
          rootDir: root,
          fromSymbol: "foo",
          toSymbol: "baz",
          dryRun: false,
        })
      ).toThrow(/expectedHashes is required/);

      expect(() =>
        applySymbolRename({
          rootDir: root,
          fromSymbol: "foo",
          toSymbol: "baz",
          expectedHashes: {
            "src/a.js": sha256Text(contentA),
            "src/b.js": "0".repeat(64),
          },
        })
      ).toThrow(/Hash mismatch/);

      expect(fs.readFileSync(fileA, "utf8")).toBe(contentA);
      expect(fs.readFileSync(fileB, "utf8")).toBe(contentB);

      const renamed = applySymbolRename({
        rootDir: root,
        fromSymbol: "foo",
        toSymbol: "baz",
        expectedHashes: refs.fileHashes,
      });

      expect(renamed.filesChanged).toBe(2);
      expect(renamed.totalReplacements).toBe(5);
      expect(fs.readFileSync(fileA, "utf8")).toBe(
        "const baz = 1;\nconst fooBar = 2;\nconst _foo = 3;\nexport { baz };\n"
      );
      expect(fs.readFileSync(fileB, "utf8")).toBe(
        "import { baz } from './a.js';\nexport const out = obj.baz + baz(1);\n"
      );
      expect(fs.readFileSync(ignoredFile, "utf8")).toBe("const foo = 999;\n");
      expect(fs.readdirSync(path.join(root, "src")).filter((f) => f.includes(".symtmp-"))).toEqual([]);
      expect(fs.statSync(fileA).mode & 0o777).toBe(0o640);
    });
  });

  describe("adrLock", () => {
    it("matches globs, formats [Locked Decision] context, blocks conflict keywords, and verifies override tokens", async () => {
      const dbPath = path.join(tmpDir, "adr.sqlite");

      const re = globToRegex("src/lib/**/*.{js,mjs}");
      expect(re.test("src/lib/db/index.js")).toBe(true);
      expect(re.test("src/lib/a.mjs")).toBe(true);
      expect(re.test("src/lib/a.ts")).toBe(false);

      const overridePhrase = "override-phrase-123";
      const wrongPhrase = "wrong-phrase-456";
      const lock = await lockAdrDecision(
        {
          id: "adr-001",
          glob: "src/lib/db/**",
          decision: "Keep SQLite persistence via src/lib/db/driver.js",
          reason: "Prevent regression back to db.json",
          baseCommit: "5c3f227",
          conflictKeywords: ["db.json", "lowdb"],
          overrideToken: overridePhrase,
        },
        { dbPath }
      );
      expect(lock.id).toBe("adr-001");

      await lockAdrDecision(
        {
          id: "adr-002-no-override",
          glob: "src/app/api/auth/**",
          decision: "Require admin session guard",
          conflictKeywords: ["skip-auth"],
        },
        { dbPath }
      );

      const listed = await listAdrLocks({ status: "active", path: "src/lib/db/repos/user.js" }, { dbPath });
      expect(listed.map((l) => l.id)).toEqual(["adr-001"]);

      const check = await checkAdrLocksForPaths(["src/lib/db/driver.js", "src/app/page.js"], { dbPath });
      expect(check.locked).toBe(true);
      expect(check.contextText).toContain("[Locked Decision] (src/lib/db/**)");
      expect(check.contextText).toContain("Reason: Prevent regression back to db.json (base: 5c3f227)");
      expect(check.contextText).toContain("Conflict keywords: db.json, lowdb");

      const safeEdit = await assertAdrCompliantEdit(
        { path: "src/lib/db/driver.js", proposedSummary: "Add PRAGMA busy_timeout tuning" },
        { dbPath }
      );
      expect(safeEdit.allowed).toBe(true);

      await expect(
        assertAdrCompliantEdit(
          { path: "src/lib/db/driver.js", proposedSummary: "Fallback to db.json storage" },
          { dbPath }
        )
      ).rejects.toMatchObject({ code: "ADR_LOCK_VIOLATION", status: 409 });

      const blockedNoThrow = await assertAdrCompliantEdit(
        {
          path: "src/lib/db/driver.js",
          proposedSummary: "Use lowdb adapter",
          overrideToken: wrongPhrase,
        },
        { dbPath, throwOnConflict: false }
      );
      expect(blockedNoThrow.ok).toBe(false);
      expect(blockedNoThrow.allowed).toBe(false);

      const overridden = await assertAdrCompliantEdit(
        {
          path: "src/lib/db/driver.js",
          proposedSummary: "Migrate off db.json shim",
          overrideToken: overridePhrase,
        },
        { dbPath }
      );
      expect(overridden.allowed).toBe(true);
      expect(overridden.overridden).toBe(true);

      await expect(
        assertAdrCompliantEdit(
          {
            path: "src/app/api/auth/route.js",
            proposedSummary: "Temporarily skip-auth",
            overrideToken: overridePhrase,
          },
          { dbPath }
        )
      ).rejects.toMatchObject({ code: "ADR_LOCK_VIOLATION" });

      const released = await releaseAdrLock("adr-001", { dbPath });
      expect(released.released).toBe(1);
      const afterRelease = await checkAdrLocksForPaths(["src/lib/db/driver.js"], { dbPath });
      expect(afterRelease.locked).toBe(false);
    });
  });

  describe("autoBisect", () => {
    it("classifies CLEAN, PRE_EXISTING_ON_BASE, FLAKY, REGRESSION and bisects culprits in O(log N)", async () => {
      const clean = await classifyFailureOrigin({
        testCmd: "vitest",
        runCommand: async () => ({ passed: true }),
      });
      expect(clean.classification).toBe("CLEAN");

      let currentRun = 0;
      const flaky = await classifyFailureOrigin({
        testCmd: "vitest",
        reruns: 3,
        runCommand: async () => {
          currentRun += 1;
          return { passed: currentRun % 2 === 0 };
        },
      });
      expect(flaky.classification).toBe("FLAKY");
      expect(flaky.isFlaky).toBe(true);

      const preExisting = await classifyFailureOrigin({
        testCmd: "vitest",
        baseRef: "main",
        reruns: 2,
        runCommand: async ({ phase }) => ({ passed: phase === "never" }),
      });
      expect(preExisting.classification).toBe("PRE_EXISTING_ON_BASE");
      expect(preExisting.isPreExisting).toBe(true);

      const regression = await classifyFailureOrigin({
        testCmd: "vitest",
        baseRef: "main",
        reruns: 2,
        runCommand: async ({ phase }) => ({ passed: phase === "base" }),
      });
      expect(regression.classification).toBe("REGRESSION");
      expect(regression.isRegression).toBe(true);

      const candidates = Array.from({ length: 16 }, (_, i) => `agent-${i}`);
      const culpritIndex = 11;
      const bisectRes = await bisectAgentAttribution({
        candidates,
        runTestForSet: async (subset) => ({ passed: !subset.includes(`agent-${culpritIndex}`) }),
      });
      expect(bisectRes.found).toBe(true);
      expect(bisectRes.culprit).toBe("agent-11");
      expect(bisectRes.index).toBe(11);
      expect(bisectRes.steps).toBeLessThanOrEqual(5);

      const allPass = await bisectAgentAttribution({
        candidates: ["a", "b", "c"],
        runTestForSet: async () => true,
      });
      expect(allPass).toMatchObject({ found: false, reason: "ALL_PASS" });

      const direct = defaultRunCommand({
        cmd: process.execPath,
        args: ["-e", "process.stdout.write('ok')"],
        cwd: tmpDir,
      });
      expect(direct).toMatchObject({ passed: true, exitCode: 0, stdout: "ok" });

      expect(() =>
        defaultRunCommand({
          cmd: process.execPath,
          args: ["-e", "1"],
          cwd: tmpDir,
          ref: "--upload-pack=evil",
        })
      ).toThrow(/Invalid git ref/);
    });
  });

  describe("silentSpinWatchdog", () => {
    it("triggers SILENT_SPIN after 8 reads, resets on write/verify, detects slow MCP stalls, and exempts cargo/vitest", () => {
      const wd = createSilentSpinWatchdog({
        maxConsecutiveReads: 8,
        slowToolThresholdMs: 30_000,
      });

      let state;
      for (let i = 0; i < 7; i += 1) {
        state = wd.record({ tool: i % 2 === 0 ? "Read" : "Grep", status: "completed" });
        expect(state.isSilentSpin).toBe(false);
      }
      state = wd.record({ tool: "bash", command: "git status", status: "completed" });
      expect(state.isSilentSpin).toBe(true);
      expect(state.consecutiveReads).toBe(8);

      state = wd.record({ tool: "Edit", status: "completed" });
      expect(state.isSilentSpin).toBe(false);
      expect(state.consecutiveReads).toBe(0);

      for (let i = 0; i < 8; i += 1) {
        wd.record({ tool: "read_file", status: "completed" });
      }
      const afterVerify = wd.record({ tool: "verify", status: "completed" });
      expect(afterVerify.isSilentSpin).toBe(false);
      expect(afterVerify.consecutiveReads).toBe(0);

      expect(isLegitimateLongCommand("cargo test --workspace", DEFAULT_BUILD_TEST_PATTERNS)).toBe(true);
      expect(isLegitimateLongCommand("npx vitest run", DEFAULT_BUILD_TEST_PATTERNS)).toBe(true);
      expect(isLegitimateLongCommand("curl https://example.com", DEFAULT_BUILD_TEST_PATTERNS)).toBe(false);

      const slowMcp = evaluateAgentActivity({
        events: [
          {
            tool: "mcp__9router-mcp__memory-search-nodes",
            status: "running",
            startedAt: 1000,
          },
        ],
        now: 45_000,
      });
      expect(slowMcp.isSlowToolStall).toBe(true);
      expect(slowMcp.status).toBe("SLOW_TOOL_STALL");
      expect(slowMcp.stalledTools[0].elapsedMs).toBe(44_000);

      const exemptBuild = evaluateAgentActivity({
        events: [
          { tool: "bash", command: "cargo build --release", status: "running", durationMs: 120_000 },
          { tool: "bash", command: "npx vitest run", status: "running", durationMs: 90_000 },
        ],
      });
      expect(exemptBuild.isSlowToolStall).toBe(false);
      expect(exemptBuild.status).toBe("OK");
    });
  });

  describe("canaryHealthGuard", () => {
    it("passes healthy samples, detects 5xx/RSS/crash breaches, enforces snapshot verification, and blocks invalid snapshots", async () => {
      const healthy = evaluateCanarySamples([
        { healthy: true, pid: 100, pidRestarts: 0, rssMb: 120, status5xx: 0, totalRequests: 100 },
        { healthy: true, pid: 100, pidRestarts: 0, rssMb: 125, status5xx: 1, totalRequests: 100 },
      ]);
      expect(healthy.breached).toBe(false);

      const spike5xx = evaluateCanarySamples([
        { healthy: true, status5xx: 10, totalRequests: 100 },
      ]);
      expect(spike5xx.breached).toBe(true);
      expect(spike5xx.reasons).toContain("HIGH_5XX_RATE");

      const rssLeak = evaluateCanarySamples([
        { healthy: true, rssMb: 100 },
        { healthy: true, rssMb: 150 },
        { healthy: true, rssMb: 200 },
      ]);
      expect(rssLeak.breached).toBe(true);
      expect(rssLeak.reasons).toContain("RSS_LEAK_GROWTH");

      const crashLoop = evaluateCanarySamples([
        { healthy: true, pid: 101 },
        { healthy: true, pid: 102 },
        { healthy: true, pid: 103 },
        { healthy: true, pid: 104 },
      ]);
      expect(crashLoop.breached).toBe(true);
      expect(crashLoop.reasons).toContain("CRASH_LOOP");

      const unhealthyStreak = evaluateCanarySamples([
        { healthy: false },
        { healthy: false },
        { healthy: false },
      ]);
      expect(unhealthyStreak.breached).toBe(true);
      expect(unhealthyStreak.reasons).toContain("UNHEALTHY_HEALTHCHECK");
      expect(DEFAULT_THRESHOLDS.maxConsecutiveUnhealthy).toBe(3);

      const homeDir = path.join(tmpDir, "snap-home");
      const dataDir = path.join(tmpDir, "snap-data");
      const snapRoot = path.join(tmpDir, "snapshots");
      const restoreRoot = path.join(tmpDir, "restore-target");
      const binLocalDir = path.join(homeDir, ".local", "bin");
      const shareDir = path.join(homeDir, ".local", "share", "9router", "agent-board");
      fs.mkdirSync(path.join(dataDir, "db"), { recursive: true });
      fs.mkdirSync(binLocalDir, { recursive: true });
      fs.mkdirSync(shareDir, { recursive: true });

      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(path.join(dataDir, "db", "data.sqlite"));
      db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);");
      db.close();

      const rustHook1 = path.join(binLocalDir, "9router-agent-hook");
      const rustHook2 = path.join(shareDir, "9router-agent-hook");
      const pyHook = path.join(shareDir, "agent-board-hook.py");
      fs.writeFileSync(rustHook1, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(rustHook2, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(pyHook, "print('ok')\n", { mode: 0o644 });

      const { manifest } = await createReleaseSnapshot({
        version: "test-canary-v1",
        homeDir,
        dataDir,
        snapshotRoot: snapRoot,
        rustHookPaths: [rustHook1, rustHook2],
        pythonHookPath: pyHook,
      });

      const verifiedRollback = await runCanaryWatch({
        samples: [{ healthy: true, status5xx: 20, totalRequests: 100 }],
        snapshotDir: manifest.bundleDir,
        restoreTargetDir: restoreRoot,
        dryRun: false,
      });
      expect(verifiedRollback.breached).toBe(true);
      expect(verifiedRollback.snapshotVerified).toBe(true);
      expect(verifiedRollback.rollbackTriggered).toBe(true);
      expect(fs.existsSync(path.join(restoreRoot, "data", "db", "data.sqlite"))).toBe(true);

      fs.writeFileSync(path.join(manifest.bundleDir, "hooks", "python", "agent-board-hook.py"), "tampered\n");

      let rollbackInvoked = false;
      const blockedRollback = await runCanaryWatch({
        samples: [{ healthy: true, status5xx: 20, totalRequests: 100 }],
        snapshotDir: manifest.bundleDir,
        dryRun: false,
        triggerRollback: async () => {
          rollbackInvoked = true;
        },
      });
      expect(blockedRollback.breached).toBe(true);
      expect(blockedRollback.snapshotVerified).toBe(false);
      expect(blockedRollback.rollbackTriggered).toBe(false);
      expect(blockedRollback.verificationError).toMatch(/Size mismatch|SHA-256 mismatch/i);
      expect(rollbackInvoked).toBe(false);

      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, pid: 42, pidRestarts: 0, rssMb: 90, status5xx: 0, totalRequests: 50 }));
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const addr = server.address();
        const livePass = await runCanaryWatch({
          healthUrl: `http://127.0.0.1:${addr.port}/health`,
          thresholds: { sampleCount: 2, sampleIntervalMs: 0 },
        });
        expect(livePass.ok).toBe(true);
        expect(livePass.breached).toBe(false);
        expect(livePass.samplesAnalyzed).toBe(2);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }

      const prevPeerToken = process.env.NINEROUTER_PEER_TOKEN;
      const prevBootCount = globalThis.__9rBootCount;
      const prevTelemetry = globalThis.__9rTelemetry;
      process.env.NINEROUTER_PEER_TOKEN = "test-canary-peer-token";
      globalThis.__9rBootCount = 2;
      globalThis.__9rTelemetry = { totalRequests: 120, status5xx: 1 };

      const healthServer = http.createServer(async (req, res) => {
        const reqUrl = new URL(req.url || "/api/health", `http://${req.headers.host || "127.0.0.1"}`);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers.set(k, v);
        }
        const webReq = new Request(reqUrl.toString(), { method: req.method || "GET", headers });
        const routeRes = await healthRouteGet(webReq);
        const bodyText = await routeRes.text();
        res.writeHead(routeRes.status, { "content-type": "application/json" });
        res.end(bodyText);
      });
      await new Promise((resolve) => healthServer.listen(0, "127.0.0.1", resolve));
      try {
        const addr = healthServer.address();
        const publicRes = await fetch(`http://127.0.0.1:${addr.port}/api/health`);
        const publicJson = await publicRes.json();
        expect(publicJson).toEqual({ ok: true });

        const guardedPass = await runCanaryWatch({
          healthUrl: `http://127.0.0.1:${addr.port}/api/health`,
          headers: {
            "x-9r-peer-token": "test-canary-peer-token",
            "x-9r-real-ip": "127.0.0.1",
          },
          thresholds: { sampleCount: 2, sampleIntervalMs: 0 },
        });
        expect(guardedPass.ok).toBe(true);
        expect(guardedPass.breached).toBe(false);
        expect(guardedPass.latestSample).toMatchObject({
          healthy: true,
          pid: process.pid,
          pidRestarts: 2,
          totalRequests: 120,
          status5xx: 1,
        });
        expect(typeof guardedPass.latestSample.rssMb).toBe("number");
        expect(guardedPass.latestSample.rssMb).toBeGreaterThan(0);
      } finally {
        await new Promise((resolve) => healthServer.close(resolve));
        if (prevPeerToken === undefined) delete process.env.NINEROUTER_PEER_TOKEN;
        else process.env.NINEROUTER_PEER_TOKEN = prevPeerToken;
        globalThis.__9rBootCount = prevBootCount;
        globalThis.__9rTelemetry = prevTelemetry;
      }
    });
  });
});
