import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-wavea-db-"));
const tempWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-wavea-work-"));
process.env.DATA_DIR = tempDataDir;

const require = createRequire(import.meta.url);
require("../../custom-server.js");

const { updateSettings } = await import("../../src/lib/localDb.js");
const {
  PASSWORD_POLICY_VERSION,
  createDashboardAuthToken,
} = await import("../../src/lib/auth/dashboardSession.js");
const { stopBackgroundTokenRefresh } = await import("../../src/sse/services/backgroundTokenRefresh.js");
const { normalizeAllowedDirs, checkScopeFence } = await import("../../src/lib/agents/scopeFence.js");
const {
  enqueueLoungeTask,
  listLoungeQueue,
  claimNextLoungeTask,
  renewLoungeTask,
  releaseLoungeTask,
  completeLoungeTask,
  failLoungeTask,
} = await import("../../src/lib/agents/loungeQueue.js");
const {
  loadProjectProfile,
  saveProjectProfile,
  resolveEffectiveProjectProfile,
} = await import("../../src/lib/agents/projectProfile.js");
const { GET, PUT } = await import("../../src/app/api/native-control/project-profile/route.js");

const ADMIN_ORIGIN = "https://router.lan:20128";
const STRONG_FIXTURE_INPUT = `fixture-${crypto.randomUUID()}`;
let strongHashValue;
let validSessionCookie;

function makeTrustedHttpsRequest(urlPath, { method = "GET", headers = {}, body } = {}) {
  const reqHeaders = new Headers({
    host: "router.lan:20128",
    "x-9r-proto": "https",
    "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
    "x-9r-real-ip": "192.168.1.50",
    "x-9r-via-proxy": "1",
    ...headers,
  });
  const init = { method, headers: reqHeaders };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  return new Request(`https://0.0.0.0:20128${urlPath}`, init);
}

beforeAll(async () => {
  strongHashValue = await bcrypt.hash(STRONG_FIXTURE_INPUT, 10);
  validSessionCookie = await createDashboardAuthToken({ authenticated: true });
});

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 100));
  try {
    stopBackgroundTokenRefresh();
  } catch {}
  fs.rmSync(tempDataDir, { recursive: true, force: true });
  fs.rmSync(tempWorkDir, { recursive: true, force: true });
});

describe("scopeFence", () => {
  it("normalizes allowedDirs and rejects escaping dirs", () => {
    const root = fs.mkdtempSync(path.join(tempWorkDir, "fence-norm-"));
    fs.mkdirSync(path.join(root, "src", "agents"), { recursive: true });
    const normalized = normalizeAllowedDirs(["src/agents", "../outside", "src/agents"], root);
    assert.equal(normalized.length, 1);
    assert.equal(normalized[0], fs.realpathSync(path.join(root, "src", "agents")));
  });

  it("allows paths inside allowedDirs and blocks .. and symlink escapes with suggestedOwner", () => {
    const root = fs.mkdtempSync(path.join(tempWorkDir, "fence-check-"));
    const outsideDir = fs.mkdtempSync(path.join(tempWorkDir, "fence-outside-"));
    fs.mkdirSync(path.join(root, "src", "allowed"), { recursive: true });
    fs.mkdirSync(path.join(root, "src", "db"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "allowed", "ok.js"), "export {};\n");
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "secret\n");
    fs.symlinkSync(outsideDir, path.join(root, "src", "allowed", "link_out"));

    const okResult = checkScopeFence({
      paths: ["src/allowed/ok.js", "src/allowed/newfile.js"],
      allowedDirs: ["src/allowed"],
      projectRoot: root,
    });
    assert.equal(okResult.allowed, true);
    assert.deepEqual(okResult.violations, []);

    const escapeResult = checkScopeFence({
      paths: [
        "src/allowed/../db/schema.js",
        "src/allowed/link_out/secret.txt",
        "src/allowed/link_out/nonexistent.txt",
      ],
      commandPaths: ["../outside.txt"],
      allowedDirs: ["src/allowed"],
      projectRoot: root,
      ownersByDir: { "src/db": "db-agent" },
    });
    assert.equal(escapeResult.allowed, false);
    assert.equal(escapeResult.violations.length, 4);
    assert.equal(escapeResult.violations[0].reason, "scope_fence");
    assert.equal(escapeResult.violations[0].suggestedOwner, "db-agent");
    assert.equal(escapeResult.violations[1].suggestedOwner, null);
    assert.equal(escapeResult.violations[2].suggestedOwner, null);
    assert.equal(escapeResult.violations[3].suggestedOwner, null);
  });

  it("rejects dangling symlinks pointing outside projectRoot or allowedDirs and enforces requireFence", () => {
    const root = fs.mkdtempSync(path.join(tempWorkDir, "fence-dangling-"));
    const outsideMissing = path.join(tempWorkDir, "outside-missing-dir");
    fs.mkdirSync(path.join(root, "src", "allowed"), { recursive: true });
    fs.symlinkSync(
      path.join(outsideMissing, "secret.txt"),
      path.join(root, "src", "allowed", "dangling_file")
    );
    fs.symlinkSync(outsideMissing, path.join(root, "src", "allowed", "dangling_dir"));

    const normalized = normalizeAllowedDirs(["src/allowed/dangling_dir"], root);
    assert.deepEqual(normalized, []);

    const danglingResult = checkScopeFence({
      paths: ["src/allowed/dangling_file", "src/allowed/dangling_dir/new.js"],
      allowedDirs: ["src/allowed"],
      projectRoot: root,
    });
    assert.equal(danglingResult.allowed, false);
    assert.equal(danglingResult.violations.length, 2);

    const fallbackRootCheck = checkScopeFence({
      paths: ["src/lib/agents/scopeFence.js"],
      allowedDirs: ["src/lib/agents"],
      projectRoot: null,
    });
    assert.equal(fallbackRootCheck.allowed, true);

    assert.throws(
      () => checkScopeFence({ paths: ["src/a.js"], allowedDirs: [] }, { requireFence: true }),
      /allowedDirs must be a non-empty array/
    );
  });
});

describe("loungeQueue", () => {
  it("enqueues, auto-pulls on verifyFastPassed=true, pauses/blocks on false, and completes/fails", async () => {
    const dbPath = path.join(tempWorkDir, `lounge-${crypto.randomUUID()}.db`);
    const projectRoot = path.join(tempWorkDir, "proj-a");

    const t1 = await enqueueLoungeTask(
      {
        title: "Low priority task",
        projectRoot,
        priority: 1,
        allowedDirs: ["src/a"],
      },
      { dbPath }
    );
    const t2 = await enqueueLoungeTask(
      {
        title: "High priority task",
        projectRoot,
        priority: 10,
        allowedDirs: ["src/b"],
      },
      { dbPath }
    );

    const listed = await listLoungeQueue({ projectRoot }, { dbPath });
    assert.equal(listed.length, 2);
    assert.equal(listed[0].id, t2.id);

    const claimed = await claimNextLoungeTask({
      dbPath,
      agentId: "worker-1",
      projectRoot,
      verifyFastPassed: true,
    });
    assert.equal(claimed.claimed, true);
    assert.equal(claimed.paused, false);
    assert.equal(claimed.task.id, t2.id);
    assert.equal(claimed.task.status, "claimed");
    assert.equal(claimed.task.assignedAgent, "worker-1");
    assert.equal(claimed.task.attemptCount, 1);
    assert.ok(typeof claimed.task.claimedExpiresAt === "number");

    const completed = await completeLoungeTask(t2.id, { ok: true }, { dbPath });
    assert.equal(completed.status, "completed");
    assert.deepEqual(completed.result, { ok: true });

    const pausedClaim = await claimNextLoungeTask({
      dbPath,
      agentId: "worker-1",
      projectRoot,
      verifyFastPassed: false,
    });
    assert.equal(pausedClaim.claimed, false);
    assert.equal(pausedClaim.paused, true);
    assert.equal(pausedClaim.reason, "verify_fast_failed");
    assert.equal(pausedClaim.task, null);

    const remainingAfterPause = await listLoungeQueue({ projectRoot, status: "pending" }, { dbPath });
    assert.equal(remainingAfterPause.length, 1);
    assert.equal(remainingAfterPause[0].id, t1.id);
    assert.equal(remainingAfterPause[0].status, "pending");

    await assert.rejects(
      () => failLoungeTask(t2.id, "cannot fail completed", { dbPath }),
      /Invalid task state transition from completed to failed/
    );

    const t3 = await enqueueLoungeTask({ title: "Fail target", projectRoot }, { dbPath });
    const failed = await failLoungeTask(t3.id, "lint failed", { dbPath });
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, "lint failed");

    await assert.rejects(
      () => completeLoungeTask(t3.id, { ok: true }, { dbPath }),
      /Invalid task state transition from failed to completed/
    );
  });

  it("supports lease renewal, explicit release, and automatic requeue of expired claims", async () => {
    const dbPath = path.join(tempWorkDir, `lounge-lease-${crypto.randomUUID()}.db`);
    const projectRoot = path.join(tempWorkDir, "proj-lease");
    const t0 = 1_700_000_000_000;

    const task = await enqueueLoungeTask({ title: "Lease task", projectRoot }, { dbPath });
    const c1 = await claimNextLoungeTask(
      { dbPath, agentId: "worker-a", projectRoot, leaseMs: 5_000, now: t0 }
    );
    assert.equal(c1.claimed, true);
    assert.equal(c1.task.attemptCount, 1);
    assert.equal(c1.task.claimedExpiresAt, t0 + 5_000);

    const renewed = await renewLoungeTask(task.id, { agentId: "worker-a", leaseMs: 10_000, now: t0 + 2_000 }, { dbPath });
    assert.equal(renewed.claimedExpiresAt, t0 + 12_000);

    await assert.rejects(
      () => renewLoungeTask(task.id, { agentId: "worker-b", leaseMs: 10_000, now: t0 + 2_500 }, { dbPath }),
      /another agent/
    );

    const released = await releaseLoungeTask(task.id, { agentId: "worker-a", now: t0 + 3_000 }, { dbPath });
    assert.equal(released.status, "pending");
    assert.equal(released.assignedAgent, null);
    assert.equal(released.claimedExpiresAt, null);

    const c2 = await claimNextLoungeTask(
      { dbPath, agentId: "worker-b", projectRoot, leaseMs: 5_000, now: t0 + 4_000 }
    );
    assert.equal(c2.claimed, true);
    assert.equal(c2.task.assignedAgent, "worker-b");
    assert.equal(c2.task.attemptCount, 2);

    const c3 = await claimNextLoungeTask(
      { dbPath, agentId: "worker-c", projectRoot, leaseMs: 5_000, now: t0 + 10_000 }
    );
    assert.equal(c3.claimed, true);
    assert.equal(c3.task.id, task.id);
    assert.equal(c3.task.assignedAgent, "worker-c");
    assert.equal(c3.task.attemptCount, 3);
  });
});

describe("projectProfile and /api/native-control/project-profile", () => {
  beforeEach(async () => {
    process.env.NATIVE_CONTROL_ADMIN_ORIGIN = ADMIN_ORIGIN;
    delete process.env.NATIVE_PERMISSIONS_ADMIN_ORIGIN;
    delete process.env.ADMIN_ORIGIN;
    delete process.env.BASE_URL;
    delete process.env.NEXT_PUBLIC_BASE_URL;
    process.env.PORT = "20128";

    await updateSettings({
      requireLogin: true,
      authMode: "password",
      password: strongHashValue,
      passwordPolicyVersion: PASSWORD_POLICY_VERSION,
    });
  });

  it("loads upward, saves, resolves effective profile, and rejects symlinked or escaping profiles", () => {
    const root = fs.mkdtempSync(path.join(tempWorkDir, "prof-root-"));
    const nested = path.join(root, "src", "nested");
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(path.join(root, "src", "agents"), { recursive: true });

    const saved = saveProjectProfile(root, {
      default_combo: "fast-combo",
      smart_mode: "balanced",
      mcp_working_set: ["9router-mcp"],
      verify_fast_cmd: "npm run lint",
      allowed_dirs: ["src/agents"],
      compression_flags: { rtk: true },
    });
    assert.equal(saved.profile.default_combo, "fast-combo");

    const loaded = loadProjectProfile(nested);
    assert.equal(loaded.found, true);
    assert.equal(loaded.projectRoot, fs.realpathSync(root));
    assert.equal(loaded.profile.verify_fast_cmd, "npm run lint");

    const effective = resolveEffectiveProjectProfile(nested, {
      smart_mode: "eco",
      default_combo: "board-default",
    });
    assert.equal(effective.profile.default_combo, "fast-combo");
    assert.equal(effective.profile.smart_mode, "balanced");

    assert.throws(
      () => saveProjectProfile(root, { allowed_dirs: ["../outside"] }),
      /escapes projectRoot/
    );

    const danglingTarget = path.join(tempWorkDir, "dangling-profile-target");
    fs.symlinkSync(danglingTarget, path.join(root, "src", "dangling-dir"));
    assert.throws(
      () => saveProjectProfile(root, { allowed_dirs: ["src/dangling-dir"] }),
      /symlink escapes projectRoot/
    );

    assert.throws(
      () => resolveEffectiveProjectProfile(nested, { allowed_dirs: ["../outside"] }),
      /escapes projectRoot/
    );

    const symlinkRoot = fs.mkdtempSync(path.join(tempWorkDir, "prof-sym-"));
    const targetJson = path.join(tempWorkDir, "external-profile.json");
    fs.writeFileSync(targetJson, JSON.stringify({ smart_mode: "eco" }));
    fs.symlinkSync(targetJson, path.join(symlinkRoot, ".9router.json"));
    assert.throws(() => loadProjectProfile(symlinkRoot), /Symlinked \.9router\.json/);
  });

  it("enforces admin auth on GET/PUT and persists .9router.json", async () => {
    const root = fs.mkdtempSync(path.join(tempWorkDir, "prof-api-"));
    fs.mkdirSync(path.join(root, "src"), { recursive: true });

    const unauthRes = await GET(
      makeTrustedHttpsRequest(`/api/native-control/project-profile?cwd=${encodeURIComponent(root)}`)
    );
    assert.equal(unauthRes.status, 401);

    const putMissingOrigin = await PUT(
      makeTrustedHttpsRequest("/api/native-control/project-profile", {
        method: "PUT",
        headers: {
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { projectRoot: root, profile: { smart_mode: "turbo" } },
      })
    );
    assert.equal(putMissingOrigin.status, 403);

    const putOk = await PUT(
      makeTrustedHttpsRequest("/api/native-control/project-profile", {
        method: "PUT",
        headers: {
          cookie: `auth_token=${validSessionCookie}`,
          origin: ADMIN_ORIGIN,
          "content-type": "application/json",
        },
        body: {
          projectRoot: root,
          profile: {
            default_combo: "coding-fast",
            smart_mode: "turbo",
            allowed_dirs: ["src"],
          },
        },
      })
    );
    assert.equal(putOk.status, 200);
    const putData = await putOk.json();
    assert.equal(putData.ok, true);
    assert.equal(putData.profile.smart_mode, "turbo");

    const getOk = await GET(
      makeTrustedHttpsRequest(`/api/native-control/project-profile?cwd=${encodeURIComponent(root)}`, {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(getOk.status, 200);
    const getData = await getOk.json();
    assert.equal(getData.found, true);
    assert.equal(getData.profile.default_combo, "coding-fast");

    const getOutside = await GET(
      makeTrustedHttpsRequest(`/api/native-control/project-profile?cwd=${encodeURIComponent("/etc")}`, {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(getOutside.status, 403);

    const putOutside = await PUT(
      makeTrustedHttpsRequest("/api/native-control/project-profile", {
        method: "PUT",
        headers: {
          cookie: `auth_token=${validSessionCookie}`,
          origin: ADMIN_ORIGIN,
          "content-type": "application/json",
        },
        body: { projectRoot: "/etc", profile: { smart_mode: "turbo" } },
      })
    );
    assert.equal(putOutside.status, 403);
  });
});
