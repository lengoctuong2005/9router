import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONFIDENTIALITY_LEVELS,
  INTEGRITY_LEVELS,
  approveDestructiveChallenge,
  attenuateCapabilityToken,
  buildAttestationReceipt,
  buildOobApprovalPayload,
  createCanaryToken,
  detectCanaryLeak,
  enforceUntrustedBoundary,
  evaluateInformationFlow,
  getSessionTaint,
  joinSecurityLabels,
  mintCapabilityToken,
  recordSessionTaint,
  requestDestructiveApproval,
  resetTaintState,
  revokeCapabilityToken,
  scanPromptHierarchyRisk,
  verifyAttestationReceipt,
  verifyCapabilityToken,
  verifyDestructiveChallenge,
} from "@/lib/security/taintGuard.js";

function makeTestKey() {
  return crypto.randomBytes(24).toString("hex");
}

describe("Gen5 taint lattice, attenuable capability tokens, and SLSA attestation receipts", () => {
  let tempDir;
  let prevDataDir;
  let prevBoardDb;

  beforeEach(() => {
    prevDataDir = process.env.DATA_DIR;
    prevBoardDb = process.env.AGENT_BOARD_DB;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-gen5-taint-"));
    process.env.DATA_DIR = tempDir;
    process.env.AGENT_BOARD_DB = path.join(tempDir, "agent-board.db");
    delete global._dbAdapter;
    resetTaintState();
  });

  afterEach(() => {
    resetTaintState();
    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;
    vi.resetModules();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevBoardDb === undefined) delete process.env.AGENT_BOARD_DB;
    else process.env.AGENT_BOARD_DB = prevBoardDb;
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("joins Biba integrity and Bell-LaPadula confidentiality labels monotonically and fails closed on missing fields", () => {
    expect(INTEGRITY_LEVELS).toEqual({
      UNTRUSTED_WEB: 0,
      UNTRUSTED_REPO: 1,
      TOOL_OUTPUT: 2,
      TRUSTED_USER: 3,
    });
    expect(CONFIDENTIALITY_LEVELS).toEqual({
      PUBLIC: 0,
      INTERNAL_CODE: 1,
      SECRET_VAULT: 2,
    });

    const joined = joinSecurityLabels(
      { integrity: INTEGRITY_LEVELS.TRUSTED_USER, confidentiality: CONFIDENTIALITY_LEVELS.PUBLIC },
      { integrity: INTEGRITY_LEVELS.UNTRUSTED_REPO, confidentiality: CONFIDENTIALITY_LEVELS.INTERNAL_CODE }
    );
    expect(joined).toEqual({
      integrity: INTEGRITY_LEVELS.UNTRUSTED_REPO,
      confidentiality: CONFIDENTIALITY_LEVELS.INTERNAL_CODE,
    });

    const joined2 = joinSecurityLabels(joined, {
      integrity: INTEGRITY_LEVELS.UNTRUSTED_WEB,
      confidentiality: CONFIDENTIALITY_LEVELS.SECRET_VAULT,
    });
    expect(joined2).toEqual({
      integrity: INTEGRITY_LEVELS.UNTRUSTED_WEB,
      confidentiality: CONFIDENTIALITY_LEVELS.SECRET_VAULT,
    });

    const failClosed = joinSecurityLabels(null, { integrity: "TOOL_OUTPUT", confidentiality: "PUBLIC" });
    expect(failClosed).toEqual({
      integrity: INTEGRITY_LEVELS.UNTRUSTED_WEB,
      confidentiality: CONFIDENTIALITY_LEVELS.SECRET_VAULT,
    });
  });

  it("evaluates information flow against Biba minIntegrity and BLP maxConfidentiality sinks", () => {
    const trustedPublic = {
      integrity: INTEGRITY_LEVELS.TRUSTED_USER,
      confidentiality: CONFIDENTIALITY_LEVELS.PUBLIC,
    };
    const trustedInternal = {
      integrity: INTEGRITY_LEVELS.TRUSTED_USER,
      confidentiality: CONFIDENTIALITY_LEVELS.INTERNAL_CODE,
    };
    const trustedSecret = {
      integrity: INTEGRITY_LEVELS.TRUSTED_USER,
      confidentiality: CONFIDENTIALITY_LEVELS.SECRET_VAULT,
    };
    const webPublic = {
      integrity: INTEGRITY_LEVELS.UNTRUSTED_WEB,
      confidentiality: CONFIDENTIALITY_LEVELS.PUBLIC,
    };

    expect(evaluateInformationFlow(trustedInternal, { type: "privileged_shell" }).allowed).toBe(true);
    expect(evaluateInformationFlow(trustedInternal, { type: "config_write" }).allowed).toBe(true);

    const secretToShell = evaluateInformationFlow(trustedSecret, { type: "privileged_shell" });
    expect(secretToShell.allowed).toBe(false);
    expect(secretToShell.reasons).toEqual(["confidentiality_above_max"]);

    const webToShell = evaluateInformationFlow(webPublic, { type: "privileged_shell" });
    expect(webToShell.allowed).toBe(false);
    expect(webToShell.reasons).toEqual(["integrity_below_min"]);

    expect(evaluateInformationFlow(trustedPublic, { type: "external_http" }).allowed).toBe(true);
    const internalToHttp = evaluateInformationFlow(trustedInternal, { type: "external_http" });
    expect(internalToHttp.allowed).toBe(false);
    expect(internalToHttp.reasons).toEqual(["confidentiality_above_max"]);

    const webSecretToHttp = evaluateInformationFlow(
      { integrity: INTEGRITY_LEVELS.UNTRUSTED_WEB, confidentiality: CONFIDENTIALITY_LEVELS.SECRET_VAULT },
      { type: "external_http" }
    );
    expect(webSecretToHttp.allowed).toBe(false);
    expect(webSecretToHttp.reasons).toEqual(["integrity_below_min", "confidentiality_above_max"]);

    expect(evaluateInformationFlow(webPublic, { type: "public_log" }).allowed).toBe(true);
    expect(evaluateInformationFlow(trustedInternal, { type: "public_log" }).allowed).toBe(false);

    const customAllowed = evaluateInformationFlow(
      { integrity: INTEGRITY_LEVELS.TOOL_OUTPUT, confidentiality: CONFIDENTIALITY_LEVELS.SECRET_VAULT },
      { minIntegrity: INTEGRITY_LEVELS.TOOL_OUTPUT, maxConfidentiality: CONFIDENTIALITY_LEVELS.SECRET_VAULT }
    );
    expect(customAllowed.allowed).toBe(true);
  });

  it("mints, verifies, enforces call limits and path boundaries, and rejects tampered capability tokens", () => {
    const hmacKey = makeTestKey();
    const otherKey = makeTestKey();
    const baseNow = 1_700_000_000_000;
    const minted = mintCapabilityToken({
      agentId: "agent-worker-1",
      allowedPaths: ["/workspace/src/lib", "tests/unit/"],
      allowedTools: ["read_file", "grep"],
      maxCalls: 2,
      ttlMs: 10_000,
      now: baseNow,
      secret: hmacKey,
    });

    expect(minted.tokenId.startsWith("cap_")).toBe(true);
    expect(minted.allowedPaths).toEqual(["/workspace/src/lib", "tests/unit"]);
    expect(minted.expiresAt).toBe(baseNow + 10_000);

    const ok1 = verifyCapabilityToken({
      token: minted.token,
      requestedPath: "/workspace/src/lib/security/taintGuard.js",
      requestedTool: "read_file",
      now: baseNow + 1000,
      secret: hmacKey,
    });
    expect(ok1.valid).toBe(true);
    expect(ok1.remainingCalls).toBe(1);

    expect(
      verifyCapabilityToken({
        token: minted.token,
        requestedPath: "/workspace/src/lib-evil/target.js",
        requestedTool: "read_file",
        now: baseNow + 1500,
        secret: hmacKey,
      }).reason
    ).toBe("path_not_allowed");

    expect(
      verifyCapabilityToken({
        token: minted.token,
        requestedPath: "tests/unit/../../etc/passwd",
        requestedTool: "read_file",
        now: baseNow + 1500,
        secret: hmacKey,
      }).reason
    ).toBe("path_not_allowed");

    expect(
      verifyCapabilityToken({
        token: minted.token,
        requestedPath: "tests/unit/sample.test.js",
        requestedTool: "bash",
        now: baseNow + 1500,
        secret: hmacKey,
      }).reason
    ).toBe("tool_not_allowed");

    const ok2 = verifyCapabilityToken({
      token: minted,
      requestedPath: "tests/unit/sample.test.js",
      requestedTool: "grep",
      now: baseNow + 2000,
      secret: hmacKey,
    });
    expect(ok2.valid).toBe(true);
    expect(ok2.remainingCalls).toBe(0);

    expect(
      verifyCapabilityToken({
        token: minted.token,
        requestedPath: "tests/unit/sample.test.js",
        requestedTool: "grep",
        now: baseNow + 2500,
        secret: hmacKey,
      }).reason
    ).toBe("max_calls_exceeded");

    const fresh = mintCapabilityToken({
      agentId: "agent-worker-2",
      allowedPaths: ["/workspace/src"],
      allowedTools: ["read_file"],
      maxCalls: 5,
      ttlMs: 5000,
      now: baseNow,
      secret: hmacKey,
    });
    expect(verifyCapabilityToken({ token: fresh.token, now: baseNow + 5000, secret: hmacKey }).reason).toBe("expired");
    expect(verifyCapabilityToken({ token: fresh.token, now: baseNow + 100, secret: otherKey }).reason).toBe(
      "invalid_signature"
    );

    const [body, sig] = fresh.token.split(".");
    const mutated = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    mutated.allowedTools.push("bash");
    const tamperedToken = `${Buffer.from(JSON.stringify(mutated), "utf8").toString("base64url")}.${sig}`;
    expect(verifyCapabilityToken({ token: tamperedToken, now: baseNow + 100, secret: hmacKey }).reason).toBe(
      "invalid_signature"
    );
  });

  it("enforces strict monotonic narrowing on attenuateCapabilityToken", () => {
    const hmacKey = makeTestKey();
    const baseNow = 1_700_000_000_000;
    const parent = mintCapabilityToken({
      agentId: "agent-lead",
      allowedPaths: ["/repo/src"],
      allowedTools: ["read_file", "edit_file", "grep"],
      maxCalls: 6,
      ttlMs: 60_000,
      now: baseNow,
      secret: hmacKey,
    });

    const child = attenuateCapabilityToken(parent.token, {
      allowedPaths: ["/repo/src/lib/security"],
      allowedTools: ["read_file"],
      maxCalls: 2,
      ttlMs: 20_000,
      now: baseNow + 5000,
      secret: hmacKey,
    });
    expect(child.parentTokenId).toBe(parent.tokenId);
    expect(child.expiresAt).toBe(baseNow + 25_000);
    expect(child.maxCalls).toBe(2);
    expect(
      verifyCapabilityToken({
        token: child.token,
        requestedPath: "/repo/src/lib/security/taintGuard.js",
        requestedTool: "read_file",
        now: baseNow + 6000,
        secret: hmacKey,
      }).valid
    ).toBe(true);
    expect(
      verifyCapabilityToken({
        token: child.token,
        requestedPath: "/repo/src/app/page.js",
        requestedTool: "read_file",
        now: baseNow + 6000,
        secret: hmacKey,
      }).reason
    ).toBe("path_not_allowed");

    expect(() =>
      attenuateCapabilityToken(parent.token, { allowedPaths: ["/repo"], now: baseNow + 1000, secret: hmacKey })
    ).toThrow(/allowedPaths/i);
    expect(() =>
      attenuateCapabilityToken(parent.token, { allowedPaths: ["/repo/src-evil"], now: baseNow + 1000, secret: hmacKey })
    ).toThrow(/allowedPaths/i);
    expect(() =>
      attenuateCapabilityToken(parent.token, { allowedTools: ["read_file", "bash"], now: baseNow + 1000, secret: hmacKey })
    ).toThrow(/unlisted tool/i);
    expect(() =>
      attenuateCapabilityToken(parent.token, { maxCalls: 7, now: baseNow + 1000, secret: hmacKey })
    ).toThrow(/maxCalls/i);
    expect(() =>
      attenuateCapabilityToken(parent.token, { ttlMs: 60_000, now: baseNow + 1000, secret: hmacKey })
    ).toThrow(/expiresAt/i);
    expect(() =>
      attenuateCapabilityToken(parent.token, { maxCalls: 1, now: baseNow + 60_000, secret: hmacKey })
    ).toThrow(/expired/i);
  });

  it("supports capability revocation in memory and via taint_capability_revocations table and cascades to children", async () => {
    const hmacKey = makeTestKey();
    const baseNow = 1_700_000_000_000;
    const parent = mintCapabilityToken({
      agentId: "agent-root",
      allowedPaths: ["/repo/src"],
      allowedTools: ["read_file"],
      maxCalls: 5,
      ttlMs: 60_000,
      now: baseNow,
      secret: hmacKey,
    });
    const child = attenuateCapabilityToken(parent.token, {
      allowedPaths: ["/repo/src/lib"],
      maxCalls: 3,
      now: baseNow + 1000,
      secret: hmacKey,
    });

    const { getAdapter } = await import("@/lib/db/driver.js");
    const adapterDb = await getAdapter();

    const rev = revokeCapabilityToken({
      tokenId: parent.tokenId,
      reason: "session_tainted",
      db: adapterDb,
      now: baseNow + 2000,
    });
    expect(rev.revoked).toBe(true);

    const row = adapterDb.get("SELECT token_id, reason FROM taint_capability_revocations WHERE token_id = ?", [
      parent.tokenId,
    ]);
    expect(row).toEqual({ token_id: parent.tokenId, reason: "session_tainted" });

    expect(
      verifyCapabilityToken({
        token: parent.token,
        requestedPath: "/repo/src/a.js",
        requestedTool: "read_file",
        db: adapterDb,
        now: baseNow + 3000,
        secret: hmacKey,
      }).reason
    ).toBe("revoked");

    expect(
      verifyCapabilityToken({
        token: child.token,
        requestedPath: "/repo/src/lib/b.js",
        requestedTool: "read_file",
        db: adapterDb,
        now: baseNow + 3000,
        secret: hmacKey,
      }).reason
    ).toBe("revoked");

    resetTaintState();
    const standalone = mintCapabilityToken({
      agentId: "agent-mem",
      allowedPaths: ["/tmp/work"],
      allowedTools: ["read_file"],
      maxCalls: 2,
      ttlMs: 30_000,
      now: baseNow,
      secret: hmacKey,
    });
    revokeCapabilityToken({ tokenId: standalone.tokenId, reason: "manual_stop", now: baseNow + 500 });
    const memRevoked = verifyCapabilityToken({
      token: standalone.token,
      requestedPath: "/tmp/work/x.txt",
      requestedTool: "read_file",
      now: baseNow + 600,
      secret: hmacKey,
    });
    expect(memRevoked.valid).toBe(false);
    expect(memRevoked.reason).toBe("revoked");
  });

  it("builds and verifies SLSA-like attestation receipts and detects tampering and reviewer family diversity", () => {
    const hmacKey = makeTestKey();
    const otherKey = makeTestKey();
    const reqHash = crypto.createHash("sha256").update("fix bug").digest("hex");
    const toolHash = crypto.createHash("sha256").update("read:edit:test").digest("hex");
    const testHash = crypto.createHash("sha256").update("12 passed, 0 failed").digest("hex");

    const receipt = buildAttestationReceipt({
      requestHash: reqHash,
      modelId: "claude-sonnet-4",
      toolLogHash: toolHash,
      testOutcomeHash: testHash,
      reviewerFamily: "gemini",
      authorFamily: "claude",
      now: 1_700_000_000_000,
      secret: hmacKey,
    });

    expect(receipt.predicateType).toBe("9router-slsa-attestation-v1");
    expect(receipt.independentReview).toBe(true);

    const verified = verifyAttestationReceipt(receipt, hmacKey, { requireDistinctFamily: true });
    expect(verified.valid).toBe(true);
    expect(verified.independentReview).toBe(true);
    expect(verified.modelId).toBe("claude-sonnet-4");

    expect(verifyAttestationReceipt({ ...receipt, testOutcomeHash: "tampered" }, hmacKey).reason).toBe(
      "invalid_signature"
    );
    expect(verifyAttestationReceipt({ ...receipt, reviewerFamily: "gpt" }, hmacKey).reason).toBe("invalid_signature");
    expect(verifyAttestationReceipt(receipt, otherKey).reason).toBe("invalid_signature");

    const sameFamilyReceipt = buildAttestationReceipt({
      requestHash: reqHash,
      modelId: "claude-opus-4",
      toolLogHash: toolHash,
      testOutcomeHash: testHash,
      reviewerFamily: "Claude",
      authorFamily: "claude",
      secret: hmacKey,
    });
    expect(sameFamilyReceipt.independentReview).toBe(false);
    expect(verifyAttestationReceipt(sameFamilyReceipt, hmacKey).valid).toBe(true);
    expect(verifyAttestationReceipt(sameFamilyReceipt, hmacKey, { requireDistinctFamily: true }).reason).toBe(
      "same_family_reviewer"
    );
  });

  it("preserves existing taint, canary, hierarchy, and OOB v2/v3 approval exports", () => {
    const t = recordSessionTaint("gen5-compat", "untrustedRead", { source: "test" });
    expect(t.tainted).toBe(true);
    expect(getSessionTaint("gen5-compat").flags.untrustedRead).toBe(true);

    const canary = createCanaryToken("gen5-compat");
    expect(detectCanaryLeak("gen5-compat", canary.token).leaked).toBe(true);
    expect(scanPromptHierarchyRisk("normal prompt").safe).toBe(true);
    expect(enforceUntrustedBoundary("hello", { source: "file" }).wrappedText).toContain("<untrusted_content");

    const v3 = buildOobApprovalPayload({
      challengeId: "chk_1",
      sessionId: "gen5-compat",
      action: "rm -rf /tmp/a",
      commandHash: "a".repeat(64),
      cwd: "/tmp",
      code: "123456",
      principal: "op",
      expiresAt: Date.now() + 60_000,
    });
    expect(JSON.parse(v3)[0]).toBe("9router-oob-approval-v3");

    const ch = requestDestructiveApproval({ sessionId: "gen5-compat", action: "echo ok" });
    const app = approveDestructiveChallenge({ challengeId: ch.challengeId, code: ch.code });
    expect(
      verifyDestructiveChallenge({
        challengeId: ch.challengeId,
        approvalToken: app.approvalToken,
        sessionId: "gen5-compat",
      }).valid
    ).toBe(true);
  });
});
