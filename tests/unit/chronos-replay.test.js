import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { LIMITS, ReplayError, normalizePatchPath, parseUnifiedDiff, replayPatch } from "../../scripts/chronos-replay.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CLI_PATH = path.join(REPO_ROOT, "scripts/chronos-replay.mjs");

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

describe("chronos-replay", () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chronos-test-"));
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("applies modify, create, delete, and no-newline hunks on a private copy and matches expected", async () => {
    const fixtureDir = path.join(tmpRoot, "fixture");
    const expectedDir = path.join(tmpRoot, "expected");
    const patchFile = path.join(tmpRoot, "changes.patch");
    const outDir = path.join(tmpRoot, "out");

    fs.mkdirSync(path.join(fixtureDir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "app.txt"), "line1\nline2\nline3\nline4\n", "utf8");
    fs.writeFileSync(path.join(fixtureDir, "remove.txt"), "bye\n", "utf8");
    fs.writeFileSync(path.join(fixtureDir, "sub", "nonewline.txt"), "alpha", "utf8");

    fs.mkdirSync(path.join(expectedDir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(expectedDir, "app.txt"), "line1\nline2-updated\nline3\nline4\nline5\n", "utf8");
    fs.writeFileSync(path.join(expectedDir, "added.txt"), "hello\nworld\n", "utf8");
    fs.writeFileSync(path.join(expectedDir, "sub", "nonewline.txt"), "beta", "utf8");

    const patch = [
      "--- a/app.txt",
      "+++ b/app.txt",
      "@@ -1,4 +1,5 @@",
      " line1",
      "-line2",
      "+line2-updated",
      " line3",
      " line4",
      "+line5",
      "--- a/remove.txt",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-bye",
      "--- /dev/null",
      "+++ b/added.txt",
      "@@ -0,0 +1,2 @@",
      "+hello",
      "+world",
      "--- a/sub/nonewline.txt",
      "+++ b/sub/nonewline.txt",
      "@@ -1,1 +1,1 @@",
      "-alpha",
      "\\ No newline at end of file",
      "+beta",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    fs.writeFileSync(patchFile, patch, "utf8");

    const res = await runCli([
      "--fixture",
      fixtureDir,
      "--patch",
      patchFile,
      "--expected",
      expectedDir,
      "--out",
      outDir,
      "--json",
    ]);

    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.diffSummary.added.length, 1);
    assert.equal(parsed.diffSummary.modified.length, 2);
    assert.equal(parsed.diffSummary.deleted.length, 1);
    assert.equal(parsed.expectedComparison.matched, true);

    assert.equal(fs.readFileSync(path.join(fixtureDir, "app.txt"), "utf8"), "line1\nline2\nline3\nline4\n");
    assert.equal(fs.existsSync(path.join(fixtureDir, "remove.txt")), true);
    assert.equal(fs.existsSync(path.join(fixtureDir, "added.txt")), false);
    assert.equal(fs.readFileSync(path.join(outDir, "sub", "nonewline.txt"), "utf8"), "beta");
  });

  it("exits 1 when patched output does not match expected directory", async () => {
    const fixtureDir = path.join(tmpRoot, "fixture");
    const expectedDir = path.join(tmpRoot, "expected");
    const patchFile = path.join(tmpRoot, "changes.patch");

    fs.mkdirSync(fixtureDir, { recursive: true });
    fs.mkdirSync(expectedDir, { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "a.txt"), "one\n", "utf8");
    fs.writeFileSync(path.join(expectedDir, "a.txt"), "three\n", "utf8");
    fs.writeFileSync(
      patchFile,
      ["--- a/a.txt", "+++ b/a.txt", "@@ -1,1 +1,1 @@", "-one", "+two", ""].join("\n"),
      "utf8"
    );

    const res = await runCli(["--fixture", fixtureDir, "--patch", patchFile, "--expected", expectedDir, "--json"]);
    assert.equal(res.code, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.expectedComparison.matched, false);
    assert.equal(parsed.expectedComparison.differs.length, 1);
    assert.equal(parsed.expectedComparison.differs[0].path, "a.txt");
  });

  it("rejects path traversal, absolute paths, and .git targets", () => {
    assert.throws(() => normalizePatchPath("a/../../etc/passwd"), (e) => e instanceof ReplayError && e.code === "ERR_INVALID_PATH");
    assert.throws(() => normalizePatchPath("/etc/passwd"), (e) => e instanceof ReplayError && e.code === "ERR_INVALID_PATH");
    assert.throws(() => normalizePatchPath("a/.git/hooks/post-checkout"), (e) => e instanceof ReplayError && e.code === "ERR_INVALID_PATH");
    assert.throws(() => normalizePatchPath("a\\b.txt"), (e) => e instanceof ReplayError && e.code === "ERR_INVALID_PATH");
  });

  it("rejects symlinks in fixture, patch, and expected directories", async () => {
    const fixtureDir = path.join(tmpRoot, "fixture");
    const patchFile = path.join(tmpRoot, "p.patch");
    const secretFile = path.join(tmpRoot, "secret.txt");
    fs.mkdirSync(fixtureDir, { recursive: true });
    fs.writeFileSync(secretFile, "secret\n", "utf8");
    fs.symlinkSync(secretFile, path.join(fixtureDir, "link.txt"));
    fs.writeFileSync(patchFile, ["--- a/link.txt", "+++ b/link.txt", "@@ -1,1 +1,1 @@", "-secret", "+pwn", ""].join("\n"), "utf8");

    const resFixtureLink = await runCli(["--fixture", fixtureDir, "--patch", patchFile, "--json"]);
    assert.equal(resFixtureLink.code, 2);
    assert.equal(JSON.parse(resFixtureLink.stdout).error.code, "ERR_SYMLINK_REJECTED");

    fs.unlinkSync(path.join(fixtureDir, "link.txt"));
    fs.writeFileSync(path.join(fixtureDir, "real.txt"), "ok\n", "utf8");
    const patchLink = path.join(tmpRoot, "link.patch");
    fs.symlinkSync(patchFile, patchLink);
    assert.throws(
      () => replayPatch({ fixtureDir, patchFile: patchLink }),
      (e) => e instanceof ReplayError && e.code === "ERR_INVALID_PATCH"
    );
  });

  it("rejects binary patches, hunk mismatches, and existing --out directories", () => {
    assert.throws(
      () => parseUnifiedDiff("diff --git a/x.bin b/x.bin\nGIT binary patch\nliteral 0\n"),
      (e) => e instanceof ReplayError && e.code === "ERR_BINARY_PATCH"
    );

    const fixtureDir = path.join(tmpRoot, "fixture");
    const patchFile = path.join(tmpRoot, "bad.patch");
    const outDir = path.join(tmpRoot, "existing-out");
    fs.mkdirSync(fixtureDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "a.txt"), "actual\n", "utf8");
    fs.writeFileSync(
      patchFile,
      ["--- a/a.txt", "+++ b/a.txt", "@@ -1,1 +1,1 @@", "-stale", "+next", ""].join("\n"),
      "utf8"
    );

    assert.throws(
      () => replayPatch({ fixtureDir, patchFile }),
      (e) => e instanceof ReplayError && e.code === "ERR_HUNK_MISMATCH"
    );

    assert.throws(
      () => replayPatch({ fixtureDir, patchFile, outDir }),
      (e) => e instanceof ReplayError && e.code === "ERR_OUT_EXISTS"
    );
  });

  it("rejects patches exceeding MAX_PATCH_BYTES", () => {
    const oversized = "a".repeat(LIMITS.MAX_PATCH_BYTES + 1);
    assert.throws(
      () => parseUnifiedDiff(oversized),
      (e) => e instanceof ReplayError && e.code === "ERR_LIMIT_EXCEEDED"
    );
  });
});
