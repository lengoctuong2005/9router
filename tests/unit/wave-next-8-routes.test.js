import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "9router-wave-next-8-"));
const tempDataDir = path.join(tempRoot, "data");
const tempAdrDbPath = path.join(tempRoot, "adr-board.sqlite");
fs.mkdirSync(tempDataDir, { recursive: true, mode: 0o700 });

const savedEnv = {
  DATA_DIR: process.env.DATA_DIR,
  AGENT_BOARD_DB: process.env.AGENT_BOARD_DB,
  JWT_SECRET: process.env.JWT_SECRET,
  NINEROUTER_PEER_TOKEN: process.env.NINEROUTER_PEER_TOKEN,
  PORT: process.env.PORT,
  NATIVE_AGENTS_ADMIN_ORIGIN: process.env.NATIVE_AGENTS_ADMIN_ORIGIN,
  NATIVE_CONTROL_ADMIN_ORIGIN: process.env.NATIVE_CONTROL_ADMIN_ORIGIN,
  NATIVE_PERMISSIONS_ADMIN_ORIGIN: process.env.NATIVE_PERMISSIONS_ADMIN_ORIGIN,
  ADMIN_ORIGIN: process.env.ADMIN_ORIGIN,
  BASE_URL: process.env.BASE_URL,
  NEXT_PUBLIC_BASE_URL: process.env.NEXT_PUBLIC_BASE_URL,
};

process.env.DATA_DIR = tempDataDir;
process.env.AGENT_BOARD_DB = tempAdrDbPath;
delete process.env.JWT_SECRET;
process.env.NINEROUTER_PEER_TOKEN = crypto.randomBytes(24).toString("hex");
process.env.PORT = "20128";

const { updateSettings } = await import("@/lib/localDb");
const {
  PASSWORD_POLICY_VERSION,
  createDashboardAuthToken,
} = await import("@/lib/auth/dashboardSession");
const { POST: dagPOST } = await import("@/app/api/native-agents/dag/route");
const { POST: worktreeHydratePOST } = await import("@/app/api/native-agents/worktree-hydrate/route");
const {
  GET: ephemeralStateGET,
  POST: ephemeralStatePOST,
} = await import("@/app/api/native-agents/ephemeral-state/route");
const { POST: symRefactorPOST } = await import("@/app/api/native-agents/sym-refactor/route");
const {
  GET: adrLockGET,
  POST: adrLockPOST,
} = await import("@/app/api/native-agents/adr-lock/route");
const { POST: autoBisectPOST } = await import("@/app/api/native-agents/auto-bisect/route");
const { POST: silentSpinPOST } = await import("@/app/api/native-agents/silent-spin/route");
const {
  GET: canaryGET,
  POST: canaryPOST,
} = await import("@/app/api/native-control/canary/route");

const LOOPBACK_ORIGIN = "http://127.0.0.1:20128";
const STRONG_FIXTURE_INPUT = `fixture-${crypto.randomUUID()}`;
let strongHashValue;
let validSessionCookie;

function restoreEnvKey(key, value) {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function makeLoopbackRequest(
  urlPath,
  {
    method = "POST",
    body,
    includePeer = true,
    includeOrigin = method !== "GET",
    includeCookie = true,
    headers = {},
  } = {}
) {
  const reqHeaders = new Headers();
  if (includePeer) {
    reqHeaders.set("host", "127.0.0.1:20128");
    reqHeaders.set("x-9r-proto", "http");
    reqHeaders.set("x-9r-peer-token", process.env.NINEROUTER_PEER_TOKEN);
    reqHeaders.set("x-9r-real-ip", "127.0.0.1");
  }
  if (includeOrigin) {
    reqHeaders.set("origin", LOOPBACK_ORIGIN);
  }
  if (includeCookie && validSessionCookie) {
    reqHeaders.set("cookie", `auth_token=${validSessionCookie}`);
  }
  if (body !== undefined) {
    reqHeaders.set("content-type", "application/json");
  }
  for (const [k, v] of Object.entries(headers)) {
    reqHeaders.set(k, v);
  }
  const init = { method, headers: reqHeaders };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  return new Request(`${LOOPBACK_ORIGIN}${urlPath}`, init);
}

beforeAll(async () => {
  strongHashValue = await bcrypt.hash(STRONG_FIXTURE_INPUT, 10);
  validSessionCookie = await createDashboardAuthToken({ authenticated: true });
  await updateSettings({
    requireLogin: true,
    authMode: "password",
    password: strongHashValue,
    passwordPolicyVersion: PASSWORD_POLICY_VERSION,
  });
});

beforeEach(() => {
  delete process.env.NATIVE_AGENTS_ADMIN_ORIGIN;
  delete process.env.NATIVE_CONTROL_ADMIN_ORIGIN;
  delete process.env.NATIVE_PERMISSIONS_ADMIN_ORIGIN;
  delete process.env.ADMIN_ORIGIN;
  delete process.env.BASE_URL;
  delete process.env.NEXT_PUBLIC_BASE_URL;
  process.env.PORT = "20128";
  process.env.AGENT_BOARD_DB = tempAdrDbPath;
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    restoreEnvKey(key, value);
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("wave-next 8 native routes", () => {
  it("fails closed (403) for unauthenticated and missing-Origin POST requests across all 8 routes", async () => {
    const routes = [
      { path: "/api/native-agents/dag", handler: dagPOST, payload: { action: "slice", dirs: [] } },
      {
        path: "/api/native-agents/worktree-hydrate",
        handler: worktreeHydratePOST,
        payload: { repoRoot: tempRoot, worktreeRoot: tempRoot },
      },
      {
        path: "/api/native-agents/ephemeral-state",
        handler: ephemeralStatePOST,
        payload: { action: "reap" },
      },
      {
        path: "/api/native-agents/sym-refactor",
        handler: symRefactorPOST,
        payload: { action: "find", rootDir: tempRoot, symbol: "sample" },
      },
      {
        path: "/api/native-agents/adr-lock",
        handler: adrLockPOST,
        payload: { action: "check", paths: ["src/a.js"] },
      },
      {
        path: "/api/native-agents/auto-bisect",
        handler: autoBisectPOST,
        payload: { action: "classify", testCmd: "node", cwd: tempRoot },
      },
      {
        path: "/api/native-agents/silent-spin",
        handler: silentSpinPOST,
        payload: { action: "evaluate", events: [] },
      },
      {
        path: "/api/native-control/canary",
        handler: canaryPOST,
        payload: { action: "evaluate", samples: [] },
      },
    ];

    for (const route of routes) {
      const unauthRes = await route.handler(
        makeLoopbackRequest(route.path, {
          method: "POST",
          body: route.payload,
          includePeer: false,
          includeOrigin: false,
          includeCookie: false,
        })
      );
      assert.equal(unauthRes.status, 403, `${route.path} should return 403 when unauthenticated`);
      assert.equal(unauthRes.headers.get("cache-control"), "no-store");

      const missingOriginRes = await route.handler(
        makeLoopbackRequest(route.path, {
          method: "POST",
          body: route.payload,
          includePeer: true,
          includeOrigin: false,
          includeCookie: true,
        })
      );
      assert.equal(
        missingOriginRes.status,
        403,
        `${route.path} should return 403 when Origin header is missing on POST`
      );
      assert.equal(missingOriginRes.headers.get("cache-control"), "no-store");
    }
  });

  it("supports loopback-authorized dag slice and plan", async () => {
    const projRoot = path.join(tempRoot, "dag-proj");
    fs.mkdirSync(path.join(projRoot, "src", "db"), { recursive: true });
    fs.mkdirSync(path.join(projRoot, "src", "api"), { recursive: true });

    const sliceRes = await dagPOST(
      makeLoopbackRequest("/api/native-agents/dag", {
        body: {
          action: "slice",
          goalText: "update db schema and api route",
          availableDirs: ["src/db", "src/api"],
          projectRoot: projRoot,
        },
      })
    );
    assert.equal(sliceRes.status, 200);
    assert.equal(sliceRes.headers.get("cache-control"), "no-store");
    const sliceJson = await sliceRes.json();
    assert.equal(Array.isArray(sliceJson.slices), true);
    assert.equal(sliceJson.slices.length, 2);

    const planRes = await dagPOST(
      makeLoopbackRequest("/api/native-agents/dag", {
        body: {
          action: "plan",
          projectRoot: projRoot,
          tasks: [
            { id: "db-step", title: "DB migration", allowedDirs: ["src/db"], duration: 2 },
            {
              id: "api-step",
              title: "API endpoint",
              allowedDirs: ["src/api"],
              dependsOn: ["db-step"],
              duration: 1,
            },
          ],
        },
      })
    );
    assert.equal(planRes.status, 200);
    const planJson = await planRes.json();
    assert.deepEqual(planJson.waves, [["db-step"], ["api-step"]]);
    assert.deepEqual(planJson.criticalPathIds, ["db-step", "api-step"]);
    assert.equal(planJson.makespan, 3);
  });

  it("hydrates worktree in dryRun mode and rejects path traversal", async () => {
    const repoDir = path.join(tempRoot, "wt-repo");
    const wtDir = path.join(tempRoot, "wt-copy");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".env.example"), "PORT=20128\n");

    const okRes = await worktreeHydratePOST(
      makeLoopbackRequest("/api/native-agents/worktree-hydrate", {
        body: {
          repoRoot: repoDir,
          worktreeRoot: wtDir,
          symlinkDirs: [],
          copyFiles: [".env.example"],
          sharedCargoTarget: false,
          dryRun: true,
        },
      })
    );
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.dryRun, true);
    assert.equal(okJson.filesCopied.length, 1);

    const badRes = await worktreeHydratePOST(
      makeLoopbackRequest("/api/native-agents/worktree-hydrate", {
        body: {
          repoRoot: repoDir,
          worktreeRoot: wtDir,
          copyFiles: ["../outside.txt"],
        },
      })
    );
    assert.equal(badRes.status, 400);
  });

  it("allocates and releases ephemeral-state slots in a temp dir", async () => {
    const unsafeRoot = path.join(tempRoot, "ephemeral-slots");
    const badAllocRes = await ephemeralStatePOST(
      makeLoopbackRequest("/api/native-agents/ephemeral-state", {
        body: {
          action: "allocate",
          sessionId: "sess-wave-next",
          rootDir: unsafeRoot,
          ttlMs: 60_000,
          maxSlots: 4,
        },
      })
    );
    assert.equal(badAllocRes.status, 400);

    const stateRoot = path.join(os.tmpdir(), "9router-ephemeral-state", `wave-next-${process.pid}`);
    try {
      const allocRes = await ephemeralStatePOST(
        makeLoopbackRequest("/api/native-agents/ephemeral-state", {
          body: {
            action: "allocate",
            sessionId: "sess-wave-next",
            rootDir: stateRoot,
            ttlMs: 60_000,
            maxSlots: 4,
          },
        })
      );
      assert.equal(allocRes.status, 200);
      assert.equal(allocRes.headers.get("cache-control"), "no-store");
      const allocJson = await allocRes.json();
      assert.equal(allocJson.slot.slot, 0);
      assert.equal(allocJson.slot.sessionId, "sess-wave-next");
      assert.equal(fs.existsSync(allocJson.slot.lockPath), true);
      assert.equal(typeof allocJson.env.DATA_DIR, "string");

      const releaseRes = await ephemeralStatePOST(
        makeLoopbackRequest("/api/native-agents/ephemeral-state", {
          body: {
            action: "release",
            slot: allocJson.slot.slot,
            rootDir: stateRoot,
            sessionId: "sess-wave-next",
            cleanDir: true,
          },
        })
      );
      assert.equal(releaseRes.status, 200);
      const releaseJson = await releaseRes.json();
      assert.equal(releaseJson.released, true);
      assert.equal(fs.existsSync(allocJson.slot.lockPath), false);

      const getRes = await ephemeralStateGET(
        makeLoopbackRequest(`/api/native-agents/ephemeral-state?rootDir=${encodeURIComponent(stateRoot)}`, {
          method: "GET",
        })
      );
      assert.equal(getRes.status, 200);
      const getJson = await getRes.json();
      assert.equal(getJson.count, 0);
    } finally {
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("finds symbols via sym-refactor in a temp dir", async () => {
    const symDir = path.join(tempRoot, "sym-proj");
    fs.mkdirSync(path.join(symDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(symDir, "src", "sample.js"),
      "export function targetHelperSymbol() {\n  return 42;\n}\n"
    );

    const findRes = await symRefactorPOST(
      makeLoopbackRequest("/api/native-agents/sym-refactor", {
        body: {
          action: "find",
          rootDir: symDir,
          symbol: "targetHelperSymbol",
        },
      })
    );
    assert.equal(findRes.status, 200);
    assert.equal(findRes.headers.get("cache-control"), "no-store");
    const findJson = await findRes.json();
    assert.equal(findJson.ok, true);
    assert.equal(findJson.totalMatches, 1);
    assert.equal(findJson.matches[0].file, "src/sample.js");
  });

  it("supports adr-lock lock, check, assert block/override in temp DB and strips dbPath", async () => {
    const decoyDbPath = path.join(tempRoot, "attacker-decoy.sqlite");
    const overridePass = `ovr-${crypto.randomUUID()}`;
    const lockRes = await adrLockPOST(
      makeLoopbackRequest("/api/native-agents/adr-lock", {
        body: {
          action: "lock",
          id: "adr-auth-guard",
          glob: "src/lib/auth/**",
          decision: "Keep fail-closed admin origin checks",
          reason: "Security boundary",
          conflictKeywords: ["bypass-origin", "disable-auth"],
          overrideToken: overridePass,
          dbPath: decoyDbPath,
        },
      })
    );
    assert.equal(lockRes.status, 200);
    assert.equal(fs.existsSync(decoyDbPath), false);
    const lockJson = await lockRes.json();
    assert.equal(lockJson.ok, true);
    assert.equal(lockJson.lock.id, "adr-auth-guard");

    const checkRes = await adrLockPOST(
      makeLoopbackRequest("/api/native-agents/adr-lock", {
        body: {
          action: "check",
          paths: ["src/lib/auth/nativeAdminGuard.js"],
        },
      })
    );
    assert.equal(checkRes.status, 200);
    const checkJson = await checkRes.json();
    assert.equal(checkJson.locked, true);
    assert.equal(checkJson.locks.length, 1);

    const getCheckRes = await adrLockGET(
      makeLoopbackRequest("/api/native-agents/adr-lock?paths=src/lib/auth/nativeAdminGuard.js", {
        method: "GET",
      })
    );
    assert.equal(getCheckRes.status, 200);
    const getCheckJson = await getCheckRes.json();
    assert.equal(getCheckJson.locked, true);

    const blockedRes = await adrLockPOST(
      makeLoopbackRequest("/api/native-agents/adr-lock", {
        body: {
          action: "assert",
          path: "src/lib/auth/nativeAdminGuard.js",
          proposedSummary: "Temporary bypass-origin workaround",
        },
      })
    );
    assert.equal(blockedRes.status, 409);
    const blockedJson = await blockedRes.json();
    assert.equal(blockedJson.code, "ADR_LOCK_VIOLATION");

    const overrideRes = await adrLockPOST(
      makeLoopbackRequest("/api/native-agents/adr-lock", {
        body: {
          action: "assert",
          path: "src/lib/auth/nativeAdminGuard.js",
          proposedSummary: "Temporary bypass-origin workaround",
          overrideToken: overridePass,
        },
      })
    );
    assert.equal(overrideRes.status, 200);
    const overrideJson = await overrideRes.json();
    assert.equal(overrideJson.allowed, true);
    assert.equal(overrideJson.overridden, true);
  });

  it("evaluates silent-spin activity and rejects malformed inputs", async () => {
    const evalRes = await silentSpinPOST(
      makeLoopbackRequest("/api/native-agents/silent-spin", {
        body: {
          action: "evaluate",
          maxConsecutiveReads: 3,
          events: [
            { tool: "read", status: "completed" },
            { tool: "grep", status: "completed" },
            { tool: "glob", status: "completed" },
          ],
        },
      })
    );
    assert.equal(evalRes.status, 200);
    const evalJson = await evalRes.json();
    assert.equal(evalJson.isSilentSpin, true);
    assert.equal(evalJson.consecutiveReads, 3);

    const badEventsRes = await silentSpinPOST(
      makeLoopbackRequest("/api/native-agents/silent-spin", {
        body: {
          action: "evaluate",
          events: "not-an-array",
        },
      })
    );
    assert.equal(badEventsRes.status, 400);
  });

  it("rejects disallowed auto-bisect testCmd like sh and bash with 400 and classifies valid node run", async () => {
    const bisectRepo = path.join(tempRoot, "bisect-repo");
    fs.mkdirSync(bisectRepo, { recursive: true });
    execFileSync("git", ["init"], { cwd: bisectRepo, stdio: "ignore" });
    fs.writeFileSync(
      path.join(bisectRepo, "sample.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => { assert.equal(1, 1); });\n'
    );

    for (const disallowedCmd of ["sh", "bash"]) {
      const badRes = await autoBisectPOST(
        makeLoopbackRequest("/api/native-agents/auto-bisect", {
          body: {
            action: "classify",
            testCmd: disallowedCmd,
            args: ["-c", "echo hi"],
            cwd: bisectRepo,
          },
        })
      );
      assert.equal(badRes.status, 400, `${disallowedCmd} must be rejected with 400`);
    }

    const badEvalRes = await autoBisectPOST(
      makeLoopbackRequest("/api/native-agents/auto-bisect", {
        body: {
          action: "classify",
          testCmd: "node",
          args: ["-e", "process.exit(0)"],
          cwd: bisectRepo,
        },
      })
    );
    assert.equal(badEvalRes.status, 400, "node -e must be rejected with 400");

    const okRes = await autoBisectPOST(
      makeLoopbackRequest("/api/native-agents/auto-bisect", {
        body: {
          action: "classify",
          testCmd: "node",
          args: ["--test", "sample.test.mjs"],
          cwd: bisectRepo,
          reruns: 1,
        },
      })
    );
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.classification, "CLEAN");
    assert.equal(okJson.isClean, true);
  });

  it("blocks non-loopback SSRF URLs with 400 and evaluates samples in native-control/canary", async () => {
    const ssrfPostRes = await canaryPOST(
      makeLoopbackRequest("/api/native-control/canary", {
        body: {
          action: "watch",
          healthUrl: "http://169.254.169.254/latest",
        },
      })
    );
    assert.equal(ssrfPostRes.status, 400);

    const ssrfGetRes = await canaryGET(
      makeLoopbackRequest(
        `/api/native-control/canary?healthUrl=${encodeURIComponent("http://169.254.169.254/latest")}`,
        { method: "GET" }
      )
    );
    assert.equal(ssrfGetRes.status, 400);

    const evalRes = await canaryPOST(
      makeLoopbackRequest("/api/native-control/canary", {
        body: {
          action: "evaluate",
          samples: [
            { healthy: true, rssMb: 120, status5xx: 0, totalRequests: 50, pid: 1001 },
            { healthy: true, rssMb: 125, status5xx: 0, totalRequests: 50, pid: 1001 },
          ],
        },
      })
    );
    assert.equal(evalRes.status, 200);
    assert.equal(evalRes.headers.get("cache-control"), "no-store");
    const evalJson = await evalRes.json();
    assert.equal(evalJson.breached, false);
    assert.equal(evalJson.metrics.sampleCount, 2);
  });
});
