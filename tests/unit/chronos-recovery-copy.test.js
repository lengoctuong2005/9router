import crypto from "node:crypto";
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

import { backup } from "@/lib/agents/shadowBackup";
import { recoverToNewCopy } from "@/lib/agents/chronosRecovery";
import { POST as postFlightRestore } from "@/app/api/flight-recorder/restore/route";

function makeRequest(body) {
  return new Request("http://localhost/api/flight-recorder/restore", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function sha256(text) {
  return crypto.createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

describe("Chronos recover-to-new-copy", () => {
  let tempDir;
  let workspaceDir;
  let dataDir;
  let recoveryRoot;
  let prevEnv;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronos-recovery-test-"));
    workspaceDir = path.join(tempDir, "workspace");
    dataDir = path.join(tempDir, "data");
    recoveryRoot = path.join(tempDir, "recoveries");
    fs.mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    prevEnv = {
      CHRONOS_ENABLED: process.env.CHRONOS_ENABLED,
      CHRONOS_WORKSPACE_ROOT: process.env.CHRONOS_WORKSPACE_ROOT,
      CHRONOS_RECOVERY_ROOT: process.env.CHRONOS_RECOVERY_ROOT,
      CHRONOS_RECOVERY_MAX_FILES: process.env.CHRONOS_RECOVERY_MAX_FILES,
      CHRONOS_RECOVERY_MAX_BYTES: process.env.CHRONOS_RECOVERY_MAX_BYTES,
      CHRONOS_RECOVERY_MAX_COPIES: process.env.CHRONOS_RECOVERY_MAX_COPIES,
      DATA_DIR: process.env.DATA_DIR,
      HOME: process.env.HOME,
      NATIVE_CONTROL_HOME: process.env.NATIVE_CONTROL_HOME,
    };

    process.env.CHRONOS_ENABLED = "1";
    process.env.CHRONOS_WORKSPACE_ROOT = workspaceDir;
    process.env.CHRONOS_RECOVERY_ROOT = recoveryRoot;
    process.env.DATA_DIR = dataDir;
    process.env.HOME = tempDir;
    process.env.NATIVE_CONTROL_HOME = tempDir;
    delete process.env.CHRONOS_RECOVERY_MAX_FILES;
    delete process.env.CHRONOS_RECOVERY_MAX_BYTES;
    delete process.env.CHRONOS_RECOVERY_MAX_COPIES;

    mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("recovers stored backup to a fresh private copy outside workspace without touching originals", async () => {
    const fileA = path.join(workspaceDir, "src", "alpha.js");
    const fileB = path.join(workspaceDir, "readme.txt");
    fs.writeFileSync(fileA, "export const a = 1;\n", "utf8");
    fs.writeFileSync(fileB, "hello chronos\n", "utf8");

    const snap = backup([fileA, fileB], { env: process.env, now: 1700000000000 });

    fs.writeFileSync(fileA, "export const a = 999;\n", "utf8");
    fs.unlinkSync(fileB);

    const previewRes = await postFlightRestore(makeRequest({ id: snap.id, mode: "preview" }));
    expect(previewRes.status).toBe(200);
    const previewBody = await previewRes.json();
    expect(previewBody.previewOnly).toBe(true);
    expect(previewBody.canApply).toBe(false);

    const copyRes = await postFlightRestore(makeRequest({ id: snap.id, mode: "copy", confirm: true }));
    expect(copyRes.status).toBe(200);
    const body = await copyRes.json();

    expect(body.ok).toBe(true);
    expect(body.mode).toBe("copy");
    expect(body.id).toBe(snap.id);
    expect(body.partialBackup).toBe(true);
    expect(body.fileCount).toBe(2);
    expect(body.outputDir.startsWith(fs.realpathSync(recoveryRoot) + path.sep)).toBe(true);
    expect(body.outputDir.startsWith(fs.realpathSync(workspaceDir) + path.sep)).toBe(false);

    const outStat = fs.statSync(body.outputDir);
    expect(outStat.mode & 0o777).toBe(0o700);

    const recoveredA = path.join(body.outputDir, "src", "alpha.js");
    const recoveredB = path.join(body.outputDir, "readme.txt");
    expect(fs.readFileSync(recoveredA, "utf8")).toBe("export const a = 1;\n");
    expect(fs.readFileSync(recoveredB, "utf8")).toBe("hello chronos\n");
    expect(fs.statSync(recoveredA).mode & 0o777).toBe(0o600);

    expect(fs.readFileSync(fileA, "utf8")).toBe("export const a = 999;\n");
    expect(fs.existsSync(fileB)).toBe(false);
  });

  it("requires explicit confirmation, rejects apply mode, and rejects client-selected destinations", async () => {
    const fileA = path.join(workspaceDir, "src", "a.js");
    fs.writeFileSync(fileA, "const x = 1;\n", "utf8");
    const snap = backup([fileA], { env: process.env });

    expect((await postFlightRestore(makeRequest({ id: snap.id, mode: "apply", confirm: true }))).status).toBe(409);
    expect((await postFlightRestore(makeRequest({ id: snap.id, mode: "copy" }))).status).toBe(400);
    expect((await postFlightRestore(makeRequest({ id: snap.id, mode: "copy", confirm: false }))).status).toBe(400);
    expect((await postFlightRestore(makeRequest({ id: snap.id, mode: "copy", confirm: "yes" }))).status).toBe(400);
    expect(
      (await postFlightRestore(makeRequest({ id: snap.id, mode: "copy", confirm: true, outputDir: "/tmp/evil" }))).status
    ).toBe(400);
    expect(
      (await postFlightRestore(makeRequest({ id: snap.id, mode: "copy", confirm: true, targetPath: "/tmp/evil" }))).status
    ).toBe(400);
  });

  it("enforces admin auth and CHRONOS_ENABLED", async () => {
    delete process.env.CHRONOS_ENABLED;
    const rDisabled = await postFlightRestore(makeRequest({ id: "0123456789abcdef", mode: "copy", confirm: true }));
    expect(rDisabled.status).toBe(503);

    process.env.CHRONOS_ENABLED = "1";
    mockAuthorizeAdminRequest.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    });
    const rAuth = await postFlightRestore(makeRequest({ id: "0123456789abcdef", mode: "copy", confirm: true }));
    expect(rAuth.status).toBe(401);
  });

  it("rejects recovery root inside workspace and backups outside workspace", async () => {
    const fileA = path.join(workspaceDir, "src", "a.js");
    fs.writeFileSync(fileA, "const a = 1;\n", "utf8");
    const snap = backup([fileA], { env: process.env });

    process.env.CHRONOS_RECOVERY_ROOT = path.join(workspaceDir, "nested-recovery");
    const rInside = await postFlightRestore(makeRequest({ id: snap.id, mode: "copy", confirm: true }));
    expect(rInside.status).toBe(403);

    process.env.CHRONOS_RECOVERY_ROOT = recoveryRoot;
    const outsideFile = path.join(tempDir, "outside.txt");
    fs.writeFileSync(outsideFile, "outside\n", "utf8");
    const outsideSnap = backup([outsideFile], { env: process.env });
    const rOutside = await postFlightRestore(makeRequest({ id: outsideSnap.id, mode: "copy", confirm: true }));
    expect(rOutside.status).toBe(403);
  });

  it("validates digest and manifest completeness and cleans up staging on mid-recovery failure", async () => {
    const fileA = path.join(workspaceDir, "src", "a.js");
    const fileB = path.join(workspaceDir, "src", "b.js");
    fs.writeFileSync(fileA, "good file\n", "utf8");
    fs.writeFileSync(fileB, "will corrupt\n", "utf8");
    const snap = backup([fileA, fileB], { env: process.env });

    const storedSecond = path.join(snap.dir, snap.files[1].backupFile);
    fs.writeFileSync(storedSecond, "tampered content\n", "utf8");

    const res = await postFlightRestore(makeRequest({ id: snap.id, mode: "copy", confirm: true }));
    expect(res.status).toBe(422);

    const recoveryEntries = fs.readdirSync(recoveryRoot);
    expect(recoveryEntries).toEqual([]);

    const manifest = JSON.parse(fs.readFileSync(snap.manifestPath, "utf8"));
    manifest.files = [];
    fs.writeFileSync(snap.manifestPath, JSON.stringify(manifest), "utf8");
    const emptyRes = await postFlightRestore(makeRequest({ id: snap.id, mode: "copy", confirm: true }));
    expect(emptyRes.status).toBe(422);
  });

  it("refuses symlinks in backup source and recovery root", async () => {
    const fileA = path.join(workspaceDir, "src", "a.js");
    fs.writeFileSync(fileA, "secret\n", "utf8");
    const snap = backup([fileA], { env: process.env });

    const storedFirst = path.join(snap.dir, snap.files[0].backupFile);
    fs.unlinkSync(storedFirst);
    fs.symlinkSync(fileA, storedFirst);

    const symSourceRes = await postFlightRestore(makeRequest({ id: snap.id, mode: "copy", confirm: true }));
    expect(symSourceRes.status).toBe(403);
    expect(fs.readdirSync(recoveryRoot)).toEqual([]);

    const realTarget = path.join(tempDir, "real-rec");
    fs.mkdirSync(realTarget, { recursive: true });
    const symRecRoot = path.join(tempDir, "sym-rec");
    fs.symlinkSync(realTarget, symRecRoot);
    process.env.CHRONOS_RECOVERY_ROOT = symRecRoot;

    expect(() =>
      recoverToNewCopy(snap.id, { confirm: true, workspaceRoot: workspaceDir, env: process.env })
    ).toThrow(/symlink/i);
  });

  it("enforces file count, byte size, and recovery copy count quotas", async () => {
    const fileA = path.join(workspaceDir, "src", "a.js");
    const fileB = path.join(workspaceDir, "src", "b.js");
    fs.writeFileSync(fileA, "1234567890", "utf8");
    fs.writeFileSync(fileB, "1234567890", "utf8");
    const snap = backup([fileA, fileB], { env: process.env });

    process.env.CHRONOS_RECOVERY_MAX_FILES = "1";
    expect((await postFlightRestore(makeRequest({ id: snap.id, mode: "copy", confirm: true }))).status).toBe(413);
    delete process.env.CHRONOS_RECOVERY_MAX_FILES;

    process.env.CHRONOS_RECOVERY_MAX_BYTES = "15";
    expect((await postFlightRestore(makeRequest({ id: snap.id, mode: "copy", confirm: true }))).status).toBe(413);
    delete process.env.CHRONOS_RECOVERY_MAX_BYTES;

    process.env.CHRONOS_RECOVERY_MAX_COPIES = "1";
    expect((await postFlightRestore(makeRequest({ id: snap.id, mode: "copy", confirm: true }))).status).toBe(200);
    expect((await postFlightRestore(makeRequest({ id: snap.id, mode: "copy", confirm: true }))).status).toBe(429);
  });

  it("rejects duplicate relative paths in manifest to prevent internal overwrite", () => {
    const fileA = path.join(workspaceDir, "src", "a.js");
    fs.writeFileSync(fileA, "dup\n", "utf8");
    const snap = backup([fileA], { env: process.env });

    const manifest = JSON.parse(fs.readFileSync(snap.manifestPath, "utf8"));
    manifest.files.push({
      originalPath: fileA,
      backupFile: manifest.files[0].backupFile,
      sha256: sha256("dup\n"),
      size: 4,
    });
    fs.writeFileSync(snap.manifestPath, JSON.stringify(manifest), "utf8");

    expect(() =>
      recoverToNewCopy(snap.id, { confirm: true, workspaceRoot: workspaceDir, env: process.env })
    ).toThrow(/Duplicate relative path/i);
  });
});
