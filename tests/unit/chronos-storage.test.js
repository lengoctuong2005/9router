import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_CAS_BLOB_BYTES,
  applyRestore,
  backup,
  getCasBlob,
  getCasStats,
  isChronosEnabled,
  listBackups,
  previewRestore,
  prune,
  putCasBlob,
  resolveShadowBackupRoot,
  restore,
} from "@/lib/agents/shadowBackup.js";

describe("chronos CAS storage and guarded restore", () => {
  let tmpDir;
  let fakeHome;
  let workDir;
  let enabledEnv;
  let disabledEnv;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronos-storage-"));
    fakeHome = path.join(tmpDir, "home");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    disabledEnv = { HOME: fakeHome, NATIVE_CONTROL_HOME: fakeHome };
    enabledEnv = { ...disabledEnv, CHRONOS_ENABLED: "1" };
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("stays off when CHRONOS_ENABLED=1 is absent", () => {
    expect(isChronosEnabled(disabledEnv)).toBe(false);
    expect(isChronosEnabled(enabledEnv)).toBe(true);

    expect(() => putCasBlob(Buffer.from("sanitized"), disabledEnv)).toThrow(/disabled/i);
    const root = resolveShadowBackupRoot(disabledEnv);
    expect(fs.existsSync(path.join(root, "objects"))).toBe(false);

    const fakeSha = "a".repeat(64);
    expect(getCasBlob(fakeSha, disabledEnv)).toBeNull();
    expect(getCasStats(disabledEnv)).toMatchObject({
      enabled: false,
      objectCount: 0,
      totalBytes: 0,
      maxBlobBytes: MAX_CAS_BLOB_BYTES,
    });

    const p = path.join(workDir, "a.txt");
    fs.writeFileSync(p, "v1\n");
    const bk = backup([p], { env: disabledEnv, now: 1_700_000_000_000 });
    expect(previewRestore(bk.id, { env: disabledEnv }).status).toBe("disabled");
    expect(applyRestore(bk.id, { env: disabledEnv, ownerAction: true })).toMatchObject({
      ok: false,
      status: "unsupported",
      reason: "chronos_disabled",
    });
  });

  it("writes and reads private SHA-256 blobs atomically without clobbering and verifies integrity", () => {
    const payload = Buffer.from("hello-chronos-cas\n", "utf8");
    const expectedSha = crypto.createHash("sha256").update(payload).digest("hex");

    const res1 = putCasBlob(payload, enabledEnv);
    expect(res1.created).toBe(true);
    expect(res1.sha256).toBe(expectedSha);
    expect(res1.size).toBe(payload.length);
    expect(path.basename(res1.path)).toBe(`${expectedSha}.blob`);

    const root = resolveShadowBackupRoot(enabledEnv);
    const objectsDir = path.join(root, "objects");
    expect(fs.statSync(root).mode & 0o777).toBe(0o700);
    expect(fs.statSync(objectsDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(res1.path).mode & 0o777).toBe(0o600);

    const inodeBefore = fs.statSync(res1.path).ino;
    const res2 = putCasBlob(payload, enabledEnv);
    expect(res2.created).toBe(false);
    expect(fs.statSync(res1.path).ino).toBe(inodeBefore);

    const loaded = getCasBlob(expectedSha.toUpperCase(), enabledEnv);
    expect(Buffer.compare(loaded, payload)).toBe(0);

    const stats = getCasStats(enabledEnv);
    expect(stats.enabled).toBe(true);
    expect(stats.objectCount).toBe(1);
    expect(stats.totalBytes).toBe(payload.length);

    fs.writeFileSync(res1.path, Buffer.from("tampered-bytes"));
    expect(() => getCasBlob(expectedSha, enabledEnv)).toThrow(/digest mismatch/i);
  });

  it("enforces 5 MiB cap and rejects symlinks and invalid paths", () => {
    const overLimit = Buffer.alloc(MAX_CAS_BLOB_BYTES + 1, 0x41);
    expect(() => putCasBlob(overLimit, enabledEnv)).toThrow(/5242880|limit/i);

    expect(() => getCasBlob("../etc/passwd", enabledEnv)).toThrow(/Invalid SHA-256/i);
    expect(() => getCasBlob("zz".repeat(32), enabledEnv)).toThrow(/Invalid SHA-256/i);

    const root = resolveShadowBackupRoot(enabledEnv);
    const objectsDir = path.join(root, "objects");
    fs.mkdirSync(objectsDir, { recursive: true, mode: 0o700 });

    const realTarget = path.join(tmpDir, "outside.txt");
    fs.writeFileSync(realTarget, "secret");
    const symSha = crypto.createHash("sha256").update("secret").digest("hex");
    const symBlob = path.join(objectsDir, `${symSha}.blob`);
    fs.symlinkSync(realTarget, symBlob);

    expect(() => getCasBlob(symSha, enabledEnv)).toThrow(/symlink/i);
  });

  it("retains existing backup/restore and prune never deletes reachable CAS blobs", () => {
    const fileA = path.join(workDir, "keep.txt");
    fs.writeFileSync(fileA, "alpha\n");
    const t0 = 1_700_000_000_000;
    const oldBk = backup([fileA], { env: enabledEnv, now: t0 });
    const casRes = putCasBlob(Buffer.from("alpha\n"), enabledEnv);

    const pruned = prune(1, { env: enabledEnv, now: t0 + 5 * 3_600_000 });
    expect(pruned.prunedIds).toEqual([oldBk.id]);
    expect(listBackups(enabledEnv)).toEqual([]);
    expect(fs.existsSync(casRes.path)).toBe(true);
    expect(getCasBlob(casRes.sha256, enabledEnv)?.toString("utf8")).toBe("alpha\n");
  });

  it("previews restore with ready, unchanged, conflict, and unknown states", () => {
    const f1 = path.join(workDir, "f1.txt");
    const f2 = path.join(workDir, "f2.txt");
    const f3 = path.join(workDir, "f3.txt");
    fs.writeFileSync(f1, "one\n");
    fs.writeFileSync(f2, "two\n");
    fs.writeFileSync(f3, "three\n");

    const t0 = 1_700_000_000_000;
    const bk = backup([f1, f2, f3], { env: enabledEnv, now: t0 });

    fs.writeFileSync(f2, "two-modified\n");
    fs.unlinkSync(f3);

    const driftPreview = previewRestore(bk.id, { env: enabledEnv });
    expect(driftPreview.status).toBe("conflict");
    expect(driftPreview.canApply).toBe(false);
    expect(driftPreview.summary).toEqual({ ready: 1, unchanged: 1, conflict: 1, unknown: 0 });
    expect(driftPreview.entries.find((e) => e.path === fs.realpathSync(f2))).toMatchObject({
      status: "conflict",
      reason: "drift",
    });

    const knownHash = crypto.createHash("sha256").update("two-modified\n").digest("hex");
    const knownPreview = previewRestore(bk.id, {
      env: enabledEnv,
      expectedHashes: { [fs.realpathSync(f2)]: knownHash },
    });
    expect(knownPreview.status).toBe("ready");
    expect(knownPreview.canApply).toBe(true);
    expect(knownPreview.summary).toEqual({ ready: 2, unchanged: 1, conflict: 0, unknown: 0 });

    fs.rmSync(path.join(bk.dir, bk.files[0].backupFile));
    const missingPreview = previewRestore(bk.id, {
      env: enabledEnv,
      expectedHashes: { [fs.realpathSync(f2)]: knownHash },
    });
    expect(missingPreview.status).toBe("unknown");
    expect(missingPreview.canApply).toBe(false);
    expect(missingPreview.entries.find((e) => e.path === fs.realpathSync(f1))).toMatchObject({
      status: "unknown",
      reason: "missing_backup_state",
    });
  });

  it("guards applyRestore with ownerAction, no-force on drift, checkpoint, and journal", () => {
    const f1 = path.join(workDir, "g1.txt");
    const f2 = path.join(workDir, "g2.txt");
    fs.writeFileSync(f1, "v1-a\n");
    fs.writeFileSync(f2, "v1-b\n");

    const t0 = 1_700_000_000_000;
    const bk = backup([f1, f2], { env: enabledEnv, now: t0 });

    fs.writeFileSync(f1, "v2-a\n");
    fs.writeFileSync(f2, "v2-b\n");

    const noOwner = applyRestore(bk.id, {
      env: enabledEnv,
      expectedHashes: {
        [fs.realpathSync(f1)]: crypto.createHash("sha256").update("v2-a\n").digest("hex"),
        [fs.realpathSync(f2)]: crypto.createHash("sha256").update("v2-b\n").digest("hex"),
      },
    });
    expect(noOwner).toMatchObject({
      ok: false,
      status: "unsupported",
      reason: "explicit_owner_action_required",
    });
    expect(fs.readFileSync(f1, "utf8")).toBe("v2-a\n");

    const forcedDrift = applyRestore(bk.id, {
      env: enabledEnv,
      ownerAction: true,
      force: true,
    });
    expect(forcedDrift).toMatchObject({
      ok: false,
      status: "unsupported",
      reason: "force_not_supported_on_drift",
    });
    expect(fs.readFileSync(f1, "utf8")).toBe("v2-a\n");

    const applied = applyRestore(bk.id, {
      env: enabledEnv,
      ownerAction: "owner-confirmed",
      now: t0 + 1000,
      expectedHashes: {
        [fs.realpathSync(f1)]: crypto.createHash("sha256").update("v2-a\n").digest("hex"),
        [fs.realpathSync(f2)]: crypto.createHash("sha256").update("v2-b\n").digest("hex"),
      },
    });
    expect(applied.ok).toBe(true);
    expect(applied.status).toBe("applied");
    expect(applied.checkpointId).toBeTruthy();
    expect(applied.journalId).toBeTruthy();
    expect(fs.readFileSync(f1, "utf8")).toBe("v1-a\n");
    expect(fs.readFileSync(f2, "utf8")).toBe("v1-b\n");

    const root = resolveShadowBackupRoot(enabledEnv);
    const journalPath = path.join(root, "journals", `${applied.journalId}.json`);
    expect(fs.existsSync(journalPath)).toBe(true);
    expect(fs.statSync(journalPath).mode & 0o777).toBe(0o600);
    const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
    expect(journal.status).toBe("completed");
    expect(journal.checkpointId).toBe(applied.checkpointId);

    restore(applied.checkpointId, { env: enabledEnv, force: true });
    expect(fs.readFileSync(f1, "utf8")).toBe("v2-a\n");
    expect(fs.readFileSync(f2, "utf8")).toBe("v2-b\n");
  });
});
