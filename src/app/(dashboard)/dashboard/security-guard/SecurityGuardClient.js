"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge, Button, Card, Input, Select, Toggle } from "@/shared/components";
import { cn } from "@/shared/utils/cn";

const SUB_TABS = [
  { id: "taint", label: "Session Taint & Canary", icon: "bug_report" },
  { id: "lattice", label: "Information-Flow Lattice", icon: "hub" },
  { id: "capabilities", label: "Capability Tokens", icon: "key" },
  { id: "oob", label: "2FA OOB & Attestation", icon: "verified_user" },
];

const TAINT_FLAG_OPTIONS = [
  { value: "untrustedRead", label: "untrustedRead — ingested untrusted file/content" },
  { value: "externalWebFetch", label: "externalWebFetch — fetched external web content" },
  { value: "credentialExposed", label: "credentialExposed — secret or credential exposed" },
  { value: "canaryTriggered", label: "canaryTriggered — canary honeypot leaked" },
];

const INTEGRITY_OPTIONS = [
  { value: "UNTRUSTED_WEB", label: "0 · UNTRUSTED_WEB" },
  { value: "UNTRUSTED_REPO", label: "1 · UNTRUSTED_REPO" },
  { value: "TOOL_OUTPUT", label: "2 · TOOL_OUTPUT" },
  { value: "TRUSTED_USER", label: "3 · TRUSTED_USER" },
];

const CONFIDENTIALITY_OPTIONS = [
  { value: "PUBLIC", label: "0 · PUBLIC" },
  { value: "INTERNAL_CODE", label: "1 · INTERNAL_CODE" },
  { value: "SECRET_VAULT", label: "2 · SECRET_VAULT" },
];

const SINK_OPTIONS = [
  { value: "shell_exec", label: "shell_exec (privileged command sink)" },
  { value: "external_http", label: "external_http (external egress)" },
  { value: "webhook_egress", label: "webhook_egress (outbound webhook)" },
  { value: "config_write", label: "config_write (config mutation)" },
  { value: "internal_log", label: "internal_log (local audit log)" },
];

function formatTimestamp(ts) {
  if (ts === null || ts === undefined || ts === "") return "-";
  const num = Number(ts);
  const date = Number.isFinite(num) ? new Date(num) : new Date(ts);
  return Number.isNaN(date.getTime()) ? "-" : date.toLocaleTimeString();
}

function normalizeTaintFlags(rawFlags) {
  if (Array.isArray(rawFlags)) {
    return rawFlags.map((flag) => String(flag || "").trim()).filter(Boolean);
  }
  if (rawFlags && typeof rawFlags === "object") {
    return Object.entries(rawFlags)
      .filter(([, active]) => Boolean(active))
      .map(([flag]) => flag);
  }
  return [];
}

function parseCsvList(raw) {
  return String(raw || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

async function postTaint(body) {
  const res = await fetch("/api/security/taint", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || data?.reason || `Security action failed (${res.status})`);
  }
  return data;
}

function JsonPanel({ title, data }) {
  if (!data) return null;
  return (
    <div className="mt-3 rounded-lg border border-border-subtle bg-bg p-3">
      {title && <p className="text-xs font-semibold text-text-main mb-1.5">{title}</p>}
      <pre className="max-h-72 overflow-auto text-[11px] font-mono text-text-muted whitespace-pre-wrap break-all">
        {typeof data === "string" ? data : JSON.stringify(data, null, 2)}
      </pre>
    </div>
  );
}

export default function SecurityGuardClient() {
  const [activeTab, setActiveTab] = useState("taint");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyKey, setBusyKey] = useState("");
  const [notice, setNotice] = useState(null);

  const [genNextData, setGenNextData] = useState(null);
  const [sessionId, setSessionId] = useState("default-session");
  const [sessionState, setSessionState] = useState(null);

  const [taintFlag, setTaintFlag] = useState("untrustedRead");
  const [taintSource, setTaintSource] = useState("dashboard_test");
  const [taintDetail, setTaintDetail] = useState("Manual taint verification marker");
  const [canaryLabel, setCanaryLabel] = useState("prompt-boundary-canary");
  const [canaryScanText, setCanaryScanText] = useState("");
  const [canaryScanResult, setCanaryScanResult] = useState(null);

  const [flowLabels, setFlowLabels] = useState([
    { integrity: "UNTRUSTED_WEB", confidentiality: "PUBLIC" },
    { integrity: "TRUSTED_USER", confidentiality: "INTERNAL_CODE" },
  ]);
  const [flowSinkType, setFlowSinkType] = useState("external_http");
  const [flowMinIntegrity, setFlowMinIntegrity] = useState("");
  const [flowMaxConf, setFlowMaxConf] = useState("");
  const [flowResult, setFlowResult] = useState(null);

  const [capAgentId, setCapAgentId] = useState("worker-hydrogen-1");
  const [capPaths, setCapPaths] = useState("src/app, tests/unit");
  const [capTools, setCapTools] = useState("read, edit, vitest");
  const [capMaxCalls, setCapMaxCalls] = useState("10");
  const [capTtlMs, setCapTtlMs] = useState("90000");
  const [capMinted, setCapMinted] = useState(null);

  const [attParentToken, setAttParentToken] = useState("");
  const [attPaths, setAttPaths] = useState("src/app");
  const [attTools, setAttTools] = useState("read");
  const [attMaxCalls, setAttMaxCalls] = useState("3");
  const [attTtlMs, setAttTtlMs] = useState("30000");
  const [attResult, setAttResult] = useState(null);

  const [verifyToken, setVerifyToken] = useState("");
  const [verifyPath, setVerifyPath] = useState("src/app/page.js");
  const [verifyTool, setVerifyTool] = useState("read");
  const [verifyConsume, setVerifyConsume] = useState(false);
  const [verifyResult, setVerifyResult] = useState(null);

  const [revokeTokenId, setRevokeTokenId] = useState("");
  const [revokeReason, setRevokeReason] = useState("operator_revoked");
  const [revokeResult, setRevokeResult] = useState(null);

  const [twoFaSessionId, setTwoFaSessionId] = useState("agent-session-1");
  const [twoFaAction, setTwoFaAction] = useState("db.migrate");
  const [twoFaTarget, setTwoFaTarget] = useState("production_schema");
  const [twoFaCommand, setTwoFaCommand] = useState("");
  const [twoFaCwd, setTwoFaCwd] = useState("");
  const [twoFaTtlMs, setTwoFaTtlMs] = useState("300000");
  const [localChallenges, setLocalChallenges] = useState([]);

  const [approveChallengeId, setApproveChallengeId] = useState("");
  const [approveCode, setApproveCode] = useState("");
  const [approveApprover, setApproveApprover] = useState("");
  const [approveOobSig, setApproveOobSig] = useState("");
  const [approveResult, setApproveResult] = useState(null);

  const [signRequestHash, setSignRequestHash] = useState("req_sha256_demo_001");
  const [signModelId, setSignModelId] = useState("agy/gemini-4-neon-high");
  const [signAuthorFamily, setSignAuthorFamily] = useState("gemini-hydrogen");
  const [signReviewerFamily, setSignReviewerFamily] = useState("gemini-neon");
  const [receiptJson, setReceiptJson] = useState("");
  const [requireDistinctFamily, setRequireDistinctFamily] = useState(true);
  const [receiptResult, setReceiptResult] = useState(null);

  const fetchSessionTaint = useCallback(async (sid) => {
    const cleanSid = String(sid || "").trim();
    if (!cleanSid) return null;
    const res = await fetch(`/api/security/taint?sessionId=${encodeURIComponent(cleanSid)}`, {
      cache: "no-store",
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(data?.error || `Failed to read session taint (${res.status})`);
    }
    setSessionState(data);
    return data;
  }, []);

  const loadOverview = useCallback(async (isManual = false, targetSid = "default-session") => {
    if (isManual) setRefreshing(true);
    try {
      const cleanSid = String(targetSid || "").trim();
      const [genRes, taintRes] = await Promise.allSettled([
        fetch("/api/gen-next", { cache: "no-store" }),
        cleanSid
          ? fetch(`/api/security/taint?sessionId=${encodeURIComponent(cleanSid)}`, {
              cache: "no-store",
            })
          : Promise.resolve(null),
      ]);

      if (genRes.status === "fulfilled" && genRes.value?.ok) {
        const d = await genRes.value.json().catch(() => null);
        if (d) setGenNextData(d);
      }
      if (taintRes.status === "fulfilled" && taintRes.value?.ok) {
        const d = await taintRes.value.json().catch(() => null);
        if (d) setSessionState(d);
      }
    } catch (error) {
      setNotice({ type: "error", text: error?.message || "Failed to refresh security guard state" });
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (active) loadOverview(false, "default-session");
    });
    return () => {
      active = false;
    };
  }, [loadOverview]);

  const runSecurityAction = useCallback(async (key, body, onSuccess, successMessage) => {
    setBusyKey(key);
    setNotice(null);
    try {
      const data = await postTaint(body);
      if (onSuccess) onSuccess(data);
      if (successMessage) setNotice({ type: "success", text: successMessage });
      return data;
    } catch (error) {
      setNotice({ type: "error", text: error?.message || `Action ${key} failed` });
      return null;
    } finally {
      setBusyKey("");
    }
  }, []);

  const securityMeta = useMemo(
    () => genNextData?.security || genNextData?.securityGuard || {},
    [genNextData]
  );
  const taintSummary = useMemo(() => securityMeta?.taintSummary || {}, [securityMeta]);
  const vaultMeta = useMemo(
    () => securityMeta?.vault || genNextData?.vault || {},
    [securityMeta, genNextData]
  );

  const bwrapAvailable =
    securityMeta?.bwrapAvailable ??
    genNextData?.kernel?.bwrap ??
    genNextData?.sandbox?.bwrapAvailable ??
    null;

  const taintedSessionList = useMemo(() => {
    const raw = securityMeta?.taintedSessionList ?? securityMeta?.sessions ?? [];
    return Array.isArray(raw) ? raw : [];
  }, [securityMeta]);

  const activeTaintFlags = useMemo(() => {
    const flags = sessionState?.taint?.flags || {};
    return Object.entries(flags).filter(([, active]) => Boolean(active)).map(([flag]) => flag);
  }, [sessionState]);

  const activeCanaries = useMemo(
    () => (Array.isArray(sessionState?.canaries) ? sessionState.canaries : []),
    [sessionState]
  );

  const taintedSessionsCount = Number(
    taintSummary?.taintedSessions ??
      securityMeta?.taintedSessions ??
      (taintedSessionList.length > 0
        ? taintedSessionList.length
        : activeTaintFlags.length > 0
          ? 1
          : 0)
  );

  const canaryAlertsCount = Number(
    taintSummary?.canaryAlerts ??
      securityMeta?.canaryAlerts ??
      activeCanaries.filter((c) => c?.triggered || c?.leaked).length
  );

  const apiChallenges = useMemo(() => {
    const raw = securityMeta?.pendingChallenges ?? securityMeta?.challenges ?? [];
    return Array.isArray(raw) ? raw : [];
  }, [securityMeta]);

  const mergedChallenges = useMemo(() => {
    const map = new Map();
    for (const item of [...apiChallenges, ...localChallenges]) {
      const id = item?.challengeId || item?.id;
      if (id) map.set(id, item);
    }
    return Array.from(map.values());
  }, [apiChallenges, localChallenges]);

  const pendingChallengesCount = Number(
    taintSummary?.pendingChallenges ??
      securityMeta?.pending2faChallenges ??
      mergedChallenges.length
  );

  const vaultEncryptedCount = Number(
    vaultMeta?.encrypted ?? vaultMeta?.encryptedCount ?? 0
  );
  const vaultPlaintextCount = Number(
    vaultMeta?.plaintext ?? vaultMeta?.plaintextCount ?? 0
  );

  const handleInspectSession = async () => {
    const cleanSid = sessionId.trim();
    if (!cleanSid) {
      setNotice({ type: "error", text: "Enter a sessionId to inspect." });
      return;
    }
    setBusyKey("session.inspect");
    setNotice(null);
    try {
      await fetchSessionTaint(cleanSid);
      setNotice({ type: "success", text: `Loaded taint and canary state for ${cleanSid}.` });
    } catch (error) {
      setNotice({ type: "error", text: error?.message || "Failed to inspect session" });
    } finally {
      setBusyKey("");
    }
  };

  const handleRecordTaint = async () => {
    const sid = sessionId.trim();
    if (!sid) {
      setNotice({ type: "error", text: "Session ID is required." });
      return;
    }
    const body = {
      action: "taint.record",
      sessionId: sid,
      flag: taintFlag,
    };
    if (taintSource.trim()) body.source = taintSource.trim();
    if (taintDetail.trim()) body.detail = taintDetail.trim();
    const res = await runSecurityAction(
      "taint.record",
      body,
      (data) => setSessionState((prev) => ({ ...(prev || {}), sessionId: sid, taint: data.taint })),
      `Recorded taint flag "${taintFlag}" on ${sid}.`
    );
    if (res) {
      await loadOverview(false, sid).catch(() => {});
    }
  };

  const handleClearTaint = async () => {
    const sid = sessionId.trim();
    if (!sid) return;
    const res = await runSecurityAction(
      "taint.clear",
      { action: "taint.clear", sessionId: sid },
      null,
      `Cleared taint state for ${sid}.`
    );
    if (res) {
      await loadOverview(false, sid).catch(() => {});
    }
  };

  const handleCreateCanary = async () => {
    const sid = sessionId.trim();
    if (!sid) {
      setNotice({ type: "error", text: "Session ID is required to issue a canary." });
      return;
    }
    const body = { action: "canary.create", sessionId: sid };
    if (canaryLabel.trim()) body.label = canaryLabel.trim();
    const res = await runSecurityAction(
      "canary.create",
      body,
      (data) => {
        if (data?.canary?.token) {
          setCanaryScanText((prev) => prev || `Output leaked token: ${data.canary.token}`);
        }
      },
      `Issued canary honeypot token for ${sid}.`
    );
    if (res) {
      await fetchSessionTaint(sid).catch(() => {});
    }
  };

  const handleScanCanary = async () => {
    const sid = sessionId.trim();
    if (!sid) {
      setNotice({ type: "error", text: "Session ID is required to scan for canary leaks." });
      return;
    }
    const res = await runSecurityAction(
      "canary.scan",
      { action: "canary.scan", sessionId: sid, text: canaryScanText },
      (data) => setCanaryScanResult(data),
      "Canary leak scan completed."
    );
    if (res) {
      await fetchSessionTaint(sid).catch(() => {});
    }
  };

  const handleFlowCheck = async () => {
    const sink = { type: flowSinkType };
    if (flowMinIntegrity) sink.minIntegrity = flowMinIntegrity;
    if (flowMaxConf) sink.maxConfidentiality = flowMaxConf;
    await runSecurityAction(
      "flow.check",
      {
        action: "flow.check",
        labels: flowLabels,
        sink,
      },
      (data) => setFlowResult(data),
      "Information-flow lattice evaluated."
    );
  };

  const handleCapMint = async () => {
    if (!capAgentId.trim()) {
      setNotice({ type: "error", text: "Agent ID is required to mint a capability token." });
      return;
    }
    const body = {
      action: "cap.mint",
      agentId: capAgentId.trim(),
      allowedPaths: parseCsvList(capPaths),
      allowedTools: parseCsvList(capTools),
    };
    const maxCallsNum = Number(capMaxCalls);
    if (Number.isInteger(maxCallsNum) && maxCallsNum > 0) body.maxCalls = maxCallsNum;
    const ttlNum = Number(capTtlMs);
    if (Number.isFinite(ttlNum) && ttlNum > 0) body.ttlMs = ttlNum;

    await runSecurityAction(
      "cap.mint",
      body,
      (data) => {
        setCapMinted(data);
        if (data?.token) {
          setAttParentToken(data.token);
          setVerifyToken(data.token);
        }
        if (data?.tokenId) {
          setRevokeTokenId(data.tokenId);
        }
      },
      "Capability token minted."
    );
  };

  const handleCapAttenuate = async () => {
    if (!attParentToken.trim()) {
      setNotice({ type: "error", text: "Parent capability token is required." });
      return;
    }
    const body = {
      action: "cap.attenuate",
      parentToken: attParentToken.trim(),
    };
    const nextPaths = parseCsvList(attPaths);
    const nextTools = parseCsvList(attTools);
    if (nextPaths.length > 0) body.allowedPaths = nextPaths;
    if (nextTools.length > 0) body.allowedTools = nextTools;
    const maxCallsNum = Number(attMaxCalls);
    if (Number.isInteger(maxCallsNum) && maxCallsNum > 0) body.maxCalls = maxCallsNum;
    const ttlNum = Number(attTtlMs);
    if (Number.isFinite(ttlNum) && ttlNum > 0) body.ttlMs = ttlNum;

    await runSecurityAction(
      "cap.attenuate",
      body,
      (data) => {
        setAttResult(data);
        if (data?.token) setVerifyToken(data.token);
        if (data?.tokenId) setRevokeTokenId(data.tokenId);
      },
      "Attenuated child capability token minted."
    );
  };

  const handleCapVerify = async () => {
    if (!verifyToken.trim()) {
      setNotice({ type: "error", text: "Capability token is required for verification." });
      return;
    }
    const body = {
      action: "cap.verify",
      token: verifyToken.trim(),
      consume: verifyConsume,
    };
    if (verifyPath.trim()) body.requestedPath = verifyPath.trim();
    if (verifyTool.trim()) body.requestedTool = verifyTool.trim();

    await runSecurityAction(
      "cap.verify",
      body,
      (data) => setVerifyResult(data),
      "Capability token verification completed."
    );
  };

  const handleCapRevoke = async () => {
    if (!revokeTokenId.trim()) {
      setNotice({ type: "error", text: "Token ID is required to revoke." });
      return;
    }
    const body = { action: "cap.revoke", tokenId: revokeTokenId.trim() };
    if (revokeReason.trim()) body.reason = revokeReason.trim();
    await runSecurityAction(
      "cap.revoke",
      body,
      (data) => setRevokeResult(data),
      `Capability token ${revokeTokenId.trim()} revoked.`
    );
  };

  const handleRequest2fa = async () => {
    if (!twoFaSessionId.trim() || !twoFaAction.trim()) {
      setNotice({ type: "error", text: "Session ID and targetAction are required." });
      return;
    }
    if (twoFaCommand.trim() && !twoFaTarget.trim() && !twoFaCwd.trim()) {
      setNotice({
        type: "error",
        text: "When command is provided, either target or cwd must also be specified.",
      });
      return;
    }
    const body = {
      action: "2fa.request",
      sessionId: twoFaSessionId.trim(),
      targetAction: twoFaAction.trim(),
    };
    if (twoFaTarget.trim()) body.target = twoFaTarget.trim();
    if (twoFaCommand.trim()) body.command = twoFaCommand.trim();
    if (twoFaCwd.trim()) body.cwd = twoFaCwd.trim();
    const ttlNum = Number(twoFaTtlMs);
    if (Number.isFinite(ttlNum) && ttlNum > 0) body.ttlMs = ttlNum;

    const res = await runSecurityAction(
      "2fa.request",
      body,
      (data) => {
        if (data?.challenge) {
          setLocalChallenges((prev) => [data.challenge, ...prev]);
          if (data.challenge.challengeId) {
            setApproveChallengeId(data.challenge.challengeId);
          }
        }
      },
      "Destructive-action 2FA challenge created."
    );
    if (res) {
      await loadOverview(false, sessionId).catch(() => {});
    }
  };

  const handleApprove2fa = async () => {
    if (!approveChallengeId.trim() || !approveCode.trim()) {
      setNotice({ type: "error", text: "Challenge ID and 6-digit code are required." });
      return;
    }
    const cleanChallengeId = approveChallengeId.trim();
    const body = {
      action: "2fa.approve",
      challengeId: cleanChallengeId,
      code: approveCode.trim(),
    };
    if (approveApprover.trim()) body.approver = approveApprover.trim();
    if (approveOobSig.trim()) body.oobSignature = approveOobSig.trim();

    const res = await runSecurityAction(
      "2fa.approve",
      body,
      (data) => {
        setApproveResult(data);
        setLocalChallenges((prev) =>
          prev.filter((item) => (item?.challengeId || item?.id) !== cleanChallengeId)
        );
      },
      "2FA challenge approved."
    );
    if (res) {
      await loadOverview(false, sessionId).catch(() => {});
    }
  };

  const handleSignReceipt = async () => {
    if (!signRequestHash.trim() || !signModelId.trim()) {
      setNotice({ type: "error", text: "requestHash and modelId are required to sign a receipt." });
      return;
    }
    const body = {
      action: "receipt.sign",
      requestHash: signRequestHash.trim(),
      modelId: signModelId.trim(),
    };
    if (signAuthorFamily.trim()) body.authorFamily = signAuthorFamily.trim();
    if (signReviewerFamily.trim()) body.reviewerFamily = signReviewerFamily.trim();

    await runSecurityAction(
      "receipt.sign",
      body,
      (data) => {
        if (data?.receipt) {
          setReceiptJson(JSON.stringify(data.receipt, null, 2));
        }
        setReceiptResult(data);
      },
      "Signed SLSA attestation receipt generated."
    );
  };

  const handleVerifyReceipt = async () => {
    let parsed;
    try {
      parsed = JSON.parse(receiptJson);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not object");
      }
    } catch {
      setNotice({ type: "error", text: "Receipt payload must be a valid JSON object." });
      return;
    }
    await runSecurityAction(
      "receipt.verify",
      {
        action: "receipt.verify",
        receipt: parsed,
        requireDistinctFamily,
      },
      (data) => setReceiptResult(data),
      "SLSA attestation receipt verified."
    );
  };

  return (
    <div className="space-y-6 p-4 lg:p-6 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 flex-wrap">
          <Badge variant="primary" icon="verified_user">
            Security Guard
          </Badge>
          {loading && (
            <Badge variant="info" size="sm" dot>
              Loading status
            </Badge>
          )}
        </div>
        <Button
          variant="secondary"
          size="sm"
          icon="refresh"
          loading={refreshing}
          onClick={() => loadOverview(true, sessionId)}
        >
          Refresh Status
        </Button>
      </div>

      {notice && (
        <div
          className={cn(
            "rounded-lg border px-4 py-2.5 text-xs flex items-center justify-between gap-3",
            notice.type === "error"
              ? "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400"
              : "border-green-500/30 bg-green-500/10 text-green-600 dark:text-green-400"
          )}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="material-symbols-outlined text-[16px] shrink-0">
              {notice.type === "error" ? "error" : "check_circle"}
            </span>
            <span className="break-words">{notice.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-current opacity-70 hover:opacity-100 shrink-0"
            aria-label="Dismiss notice"
          >
            <span className="material-symbols-outlined text-[16px]">close</span>
          </button>
        </div>
      )}

      {loading && !sessionState && !genNextData ? (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
          {[0, 1, 2, 3, 4].map((slot) => (
            <div
              key={slot}
              className="h-20 rounded-[14px] border border-border-subtle bg-surface animate-pulse"
            />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
          <Card padding="xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-text-muted">Tainted Sessions</span>
              <span className="material-symbols-outlined text-[18px] text-primary">warning</span>
            </div>
            <p className="mt-1.5 text-xl font-semibold font-mono text-text-main">
              {taintedSessionsCount}
            </p>
          </Card>

          <Card padding="xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-text-muted">Canary Alerts</span>
              <span className="material-symbols-outlined text-[18px] text-primary">notifications_active</span>
            </div>
            <p className="mt-1.5 text-xl font-semibold font-mono text-text-main">
              {canaryAlertsCount}
            </p>
          </Card>

          <Card padding="xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-text-muted">Pending 2FA</span>
              <span className="material-symbols-outlined text-[18px] text-primary">lock_clock</span>
            </div>
            <p className="mt-1.5 text-xl font-semibold font-mono text-text-main">
              {pendingChallengesCount}
            </p>
          </Card>

          <Card padding="xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-text-muted">bwrap Sandbox</span>
              <span className="material-symbols-outlined text-[18px] text-primary">shield</span>
            </div>
            <div className="mt-2">
              {bwrapAvailable === null ? (
                <Badge variant="default" size="sm" dot>
                  Unknown
                </Badge>
              ) : (
                <Badge variant={bwrapAvailable ? "success" : "warning"} size="sm" dot>
                  {bwrapAvailable ? "Available" : "Unavailable"}
                </Badge>
              )}
            </div>
          </Card>

          <Card padding="xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-text-muted">Credential Vault</span>
              <span className="material-symbols-outlined text-[18px] text-primary">enhanced_encryption</span>
            </div>
            <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
              <Badge variant="success" size="sm">
                {vaultEncryptedCount} enc
              </Badge>
              <Badge variant={vaultPlaintextCount > 0 ? "warning" : "default"} size="sm">
                {vaultPlaintextCount} plain
              </Badge>
            </div>
          </Card>
        </div>
      )}

      <div className="flex flex-wrap gap-1.5 border-b border-border-subtle pb-3">
        {SUB_TABS.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={cn(
                "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer",
                active
                  ? "bg-primary/10 text-primary border border-primary/30"
                  : "text-text-muted hover:bg-surface-2 hover:text-text-main border border-transparent"
              )}
            >
              <span className="material-symbols-outlined text-[16px]">{tab.icon}</span>
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {activeTab === "taint" && (
        <div className="space-y-5">
          <Card
            title="Session Taint Inspector & Tainted Sessions"
            subtitle="Inspect per-session taint flags, provenance history, and clear or record taint markers"
            icon="bug_report"
          >
            <div className="flex flex-wrap items-end gap-2 mb-4">
              <div className="flex-1 min-w-[220px]">
                <Input
                  label="Session ID"
                  value={sessionId}
                  onChange={(e) => setSessionId(e.target.value)}
                  placeholder="default-session"
                />
              </div>
              <Button
                variant="secondary"
                size="md"
                icon="search"
                loading={busyKey === "session.inspect"}
                disabled={!!busyKey}
                onClick={handleInspectSession}
              >
                Inspect Session
              </Button>
              <Button
                variant="outline"
                size="md"
                icon="delete_sweep"
                loading={busyKey === "taint.clear"}
                disabled={!!busyKey || !sessionId.trim()}
                onClick={handleClearTaint}
              >
                Clear Session Taint
              </Button>
            </div>

            {taintedSessionList.length > 0 && (
              <div className="mb-4">
                <p className="text-xs font-medium text-text-muted mb-1.5">Tracked Tainted Sessions</p>
                <div className="flex flex-wrap gap-1.5">
                  {taintedSessionList.map((item, idx) => {
                    const sid = typeof item === "string" ? item : item?.sessionId || item?.id || "";
                    if (!sid) return null;
                    const flags = typeof item === "object" && item ? normalizeTaintFlags(item.flags) : [];
                    const updatedLabel =
                      typeof item === "object" && item?.updatedAt
                        ? formatTimestamp(item.updatedAt)
                        : "";
                    const tooltipParts = [];
                    if (flags.length > 0) tooltipParts.push(`Flags: ${flags.join(", ")}`);
                    if (updatedLabel && updatedLabel !== "-") tooltipParts.push(`Updated: ${updatedLabel}`);
                    return (
                      <button
                        key={`${sid}-${idx}`}
                        type="button"
                        title={tooltipParts.join(" · ") || sid}
                        onClick={() => {
                          setSessionId(sid);
                          fetchSessionTaint(sid).catch(() => {});
                        }}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-mono transition-colors cursor-pointer",
                          sessionId === sid
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border-subtle bg-bg text-text-main hover:border-primary/50"
                        )}
                      >
                        <span>{sid}</span>
                        {flags.length > 0 && (
                          <span className="rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] font-sans text-red-600 dark:text-red-400">
                            {flags.join(", ")}
                          </span>
                        )}
                        {updatedLabel && updatedLabel !== "-" && (
                          <span className="text-[10px] text-text-muted">{updatedLabel}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="rounded-lg border border-border-subtle bg-bg p-3 mb-4 text-xs space-y-2">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <span className="font-mono font-semibold text-text-main">
                  Session: {sessionState?.sessionId || sessionId}
                </span>
                <Badge variant={activeTaintFlags.length > 0 ? "error" : "success"} size="sm" dot>
                  {activeTaintFlags.length > 0 ? `Tainted (${activeTaintFlags.length})` : "Clean"}
                </Badge>
              </div>
              {activeTaintFlags.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {activeTaintFlags.map((flag) => (
                    <Badge key={flag} variant="error" size="sm">
                      {flag}
                    </Badge>
                  ))}
                </div>
              ) : (
                <p className="text-text-muted">No active taint flags recorded for this session.</p>
              )}
              {Array.isArray(sessionState?.taint?.provenance) &&
                sessionState.taint.provenance.length > 0 && (
                  <div className="pt-2 border-t border-border-subtle space-y-1">
                    <p className="font-medium text-text-main">Recent Provenance</p>
                    {sessionState.taint.provenance.slice(-5).map((entry, idx) => (
                      <div key={idx} className="flex items-center justify-between gap-2 text-text-muted">
                        <span className="font-mono">
                          {entry?.flag} ({entry?.source || "unknown"})
                        </span>
                        <span className="truncate">{entry?.detail || ""}</span>
                      </div>
                    ))}
                  </div>
                )}
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="rounded-lg border border-border-subtle bg-bg p-3 space-y-2.5">
                <p className="text-xs font-semibold text-text-main">Record Taint Marker</p>
                <Select
                  label="Taint Flag"
                  options={TAINT_FLAG_OPTIONS}
                  value={taintFlag}
                  onChange={(e) => setTaintFlag(e.target.value)}
                />
                <Input
                  label="Source (optional)"
                  value={taintSource}
                  onChange={(e) => setTaintSource(e.target.value)}
                />
                <Input
                  label="Detail (optional)"
                  value={taintDetail}
                  onChange={(e) => setTaintDetail(e.target.value)}
                />
                <Button
                  size="sm"
                  icon="flag"
                  loading={busyKey === "taint.record"}
                  disabled={!!busyKey}
                  onClick={handleRecordTaint}
                >
                  Record Taint
                </Button>
              </div>

              <div className="rounded-lg border border-border-subtle bg-bg p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-text-main">Canary Honeypot Tester</p>
                  <Badge variant="default" size="sm">
                    {activeCanaries.length} active
                  </Badge>
                </div>
                <div className="flex items-end gap-2">
                  <div className="flex-1">
                    <Input
                      label="Canary Label"
                      value={canaryLabel}
                      onChange={(e) => setCanaryLabel(e.target.value)}
                    />
                  </div>
                  <Button
                    size="md"
                    variant="secondary"
                    icon="add_alert"
                    loading={busyKey === "canary.create"}
                    disabled={!!busyKey}
                    onClick={handleCreateCanary}
                  >
                    Issue Canary
                  </Button>
                </div>
                {activeCanaries.length > 0 && (
                  <div className="space-y-1">
                    {activeCanaries.slice(0, 4).map((c, idx) => (
                      <div
                        key={`${c?.id || c?.token || idx}`}
                        className="flex items-center justify-between gap-2 rounded border border-border-subtle bg-surface px-2 py-1 text-[11px] font-mono"
                      >
                        <span className="truncate text-text-main">{c?.label || "canary"}</span>
                        <span className="truncate text-text-muted max-w-[55%]">
                          {c?.token || c?.preview || c?.id}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                <div>
                  <label className="text-xs font-medium text-text-main block mb-1">
                    Output Text to Scan for Canary Leaks
                  </label>
                  <textarea
                    rows={3}
                    value={canaryScanText}
                    onChange={(e) => setCanaryScanText(e.target.value)}
                    placeholder="Paste model or tool output to scan against active session canaries..."
                    className="w-full rounded-[10px] border border-border bg-surface p-2 text-xs font-mono text-text-main"
                  />
                </div>
                <Button
                  size="sm"
                  icon="radar"
                  loading={busyKey === "canary.scan"}
                  disabled={!!busyKey}
                  onClick={handleScanCanary}
                >
                  Scan for Canary Leak
                </Button>
                <JsonPanel title="Canary Scan Result" data={canaryScanResult} />
              </div>
            </div>
          </Card>
        </div>
      )}

      {activeTab === "lattice" && (
        <Card
          title="Information-Flow Lattice Evaluator (Biba + Bell-LaPadula)"
          subtitle="Compute least-upper confidentiality and greatest-lower integrity across sources against a sink policy"
          icon="hub"
        >
          <div className="space-y-4">
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold text-text-main">Source Security Labels</p>
                <Button
                  size="xs"
                  variant="secondary"
                  icon="add"
                  onClick={() =>
                    setFlowLabels((prev) => [
                      ...prev,
                      { integrity: "TOOL_OUTPUT", confidentiality: "INTERNAL_CODE" },
                    ])
                  }
                >
                  Add Source Label
                </Button>
              </div>
              {flowLabels.map((lbl, idx) => (
                <div
                  key={idx}
                  className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-2 items-end rounded-lg border border-border-subtle bg-bg p-3"
                >
                  <Select
                    label={`Source #${idx + 1} Integrity (Biba)`}
                    options={INTEGRITY_OPTIONS}
                    value={lbl.integrity}
                    onChange={(e) => {
                      const next = [...flowLabels];
                      next[idx] = { ...next[idx], integrity: e.target.value };
                      setFlowLabels(next);
                    }}
                  />
                  <Select
                    label={`Source #${idx + 1} Confidentiality (BLP)`}
                    options={CONFIDENTIALITY_OPTIONS}
                    value={lbl.confidentiality}
                    onChange={(e) => {
                      const next = [...flowLabels];
                      next[idx] = { ...next[idx], confidentiality: e.target.value };
                      setFlowLabels(next);
                    }}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="delete"
                    disabled={flowLabels.length <= 1}
                    onClick={() => setFlowLabels((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    Remove
                  </Button>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Select
                label="Target Sink"
                options={SINK_OPTIONS}
                value={flowSinkType}
                onChange={(e) => setFlowSinkType(e.target.value)}
              />
              <Select
                label="Override Min Integrity (optional)"
                options={[{ value: "", label: "Use sink default" }, ...INTEGRITY_OPTIONS]}
                value={flowMinIntegrity}
                onChange={(e) => setFlowMinIntegrity(e.target.value)}
              />
              <Select
                label="Override Max Confidentiality (optional)"
                options={[{ value: "", label: "Use sink default" }, ...CONFIDENTIALITY_OPTIONS]}
                value={flowMaxConf}
                onChange={(e) => setFlowMaxConf(e.target.value)}
              />
            </div>

            <Button
              size="sm"
              icon="policy"
              loading={busyKey === "flow.check"}
              disabled={!!busyKey}
              onClick={handleFlowCheck}
            >
              Evaluate Information Flow
            </Button>

            {flowResult && (
              <div className="space-y-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge variant={flowResult.allowed ? "success" : "error"} dot>
                    {flowResult.allowed ? "FLOW ALLOWED" : "FLOW BLOCKED"}
                  </Badge>
                  {(flowResult.reasons || []).map((reason) => (
                    <Badge key={reason} variant="warning" size="sm">
                      {reason}
                    </Badge>
                  ))}
                </div>
                <JsonPanel title="Lattice Evaluation" data={flowResult} />
              </div>
            )}
          </div>
        </Card>
      )}

      {activeTab === "capabilities" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <Card
            title="Mint Capability Token"
            subtitle="Issue a scoped HMAC capability token bounded by paths, tools, call count, and TTL"
            icon="key"
          >
            <div className="space-y-2.5">
              <Input
                label="Agent ID"
                value={capAgentId}
                onChange={(e) => setCapAgentId(e.target.value)}
              />
              <Input
                label="Allowed Paths (comma-separated)"
                value={capPaths}
                onChange={(e) => setCapPaths(e.target.value)}
              />
              <Input
                label="Allowed Tools (comma-separated)"
                value={capTools}
                onChange={(e) => setCapTools(e.target.value)}
              />
              <div className="grid grid-cols-2 gap-2">
                <Input
                  label="Max Calls"
                  value={capMaxCalls}
                  onChange={(e) => setCapMaxCalls(e.target.value)}
                />
                <Input
                  label="TTL (ms)"
                  value={capTtlMs}
                  onChange={(e) => setCapTtlMs(e.target.value)}
                />
              </div>
              <Button
                size="sm"
                icon="vpn_key"
                loading={busyKey === "cap.mint"}
                disabled={!!busyKey}
                onClick={handleCapMint}
              >
                Mint Token
              </Button>
              <JsonPanel title="Minted Token" data={capMinted} />
            </div>
          </Card>

          <Card
            title="Attenuate Capability Token"
            subtitle="Derive a strictly narrower child token from an existing parent token"
            icon="compress"
          >
            <div className="space-y-2.5">
              <Input
                label="Parent Token"
                value={attParentToken}
                onChange={(e) => setAttParentToken(e.target.value)}
                placeholder="Paste minted token..."
              />
              <Input
                label="Narrower Allowed Paths (comma-separated)"
                value={attPaths}
                onChange={(e) => setAttPaths(e.target.value)}
              />
              <Input
                label="Narrower Allowed Tools (comma-separated)"
                value={attTools}
                onChange={(e) => setAttTools(e.target.value)}
              />
              <div className="grid grid-cols-2 gap-2">
                <Input
                  label="Max Calls (<= parent)"
                  value={attMaxCalls}
                  onChange={(e) => setAttMaxCalls(e.target.value)}
                />
                <Input
                  label="TTL ms (<= parent)"
                  value={attTtlMs}
                  onChange={(e) => setAttTtlMs(e.target.value)}
                />
              </div>
              <Button
                size="sm"
                variant="secondary"
                icon="call_split"
                loading={busyKey === "cap.attenuate"}
                disabled={!!busyKey}
                onClick={handleCapAttenuate}
              >
                Attenuate Token
              </Button>
              <JsonPanel title="Attenuated Child Token" data={attResult} />
            </div>
          </Card>

          <Card
            title="Verify Capability Token"
            subtitle="Validate HMAC signature, revocation chain, path prefix, tool allowlist, and call quota"
            icon="verified"
          >
            <div className="space-y-2.5">
              <Input
                label="Capability Token"
                value={verifyToken}
                onChange={(e) => setVerifyToken(e.target.value)}
                placeholder="Paste token to verify..."
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <Input
                  label="Requested Path"
                  value={verifyPath}
                  onChange={(e) => setVerifyPath(e.target.value)}
                />
                <Input
                  label="Requested Tool"
                  value={verifyTool}
                  onChange={(e) => setVerifyTool(e.target.value)}
                />
              </div>
              <Toggle
                checked={verifyConsume}
                onChange={setVerifyConsume}
                label="Consume one call from quota"
              />
              <Button
                size="sm"
                icon="check_circle"
                loading={busyKey === "cap.verify"}
                disabled={!!busyKey}
                onClick={handleCapVerify}
              >
                Verify Token
              </Button>
              <JsonPanel title="Verification Result" data={verifyResult} />
            </div>
          </Card>

          <Card
            title="Revoke Capability Token"
            subtitle="Revoke a tokenId and cascade invalidation to all attenuated descendant tokens"
            icon="block"
          >
            <div className="space-y-2.5">
              <Input
                label="Token ID"
                value={revokeTokenId}
                onChange={(e) => setRevokeTokenId(e.target.value)}
                placeholder="cap_..."
              />
              <Input
                label="Revocation Reason"
                value={revokeReason}
                onChange={(e) => setRevokeReason(e.target.value)}
              />
              <Button
                size="sm"
                variant="danger"
                icon="block"
                loading={busyKey === "cap.revoke"}
                disabled={!!busyKey}
                onClick={handleCapRevoke}
              >
                Revoke Token
              </Button>
              <JsonPanel title="Revocation Result" data={revokeResult} />
            </div>
          </Card>
        </div>
      )}

      {activeTab === "oob" && (
        <div className="space-y-5">
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-700 dark:text-amber-300 flex items-start gap-2.5">
            <span className="material-symbols-outlined text-[18px] shrink-0 mt-0.5">shield_lock</span>
            <div>
              <p className="font-semibold">Dashboard Cookie &amp; Pinned OOB Public Key Requirement</p>
              <p className="mt-0.5 opacity-90">
                Approving a destructive 2FA challenge via <code>2fa.approve</code> requires an authenticated dashboard session cookie (<code>auth_token</code>) and a valid out-of-band signature verified against the pinned OOB public key. Bearer API key self-approval is unconditionally rejected with HTTP 403.
              </p>
            </div>
          </div>

          <Card
            title="Pending Destructive-Action 2FA Challenges"
            subtitle="Active strong-mode OOB challenges tracked in this session and kernel store"
            icon="lock_clock"
          >
            {mergedChallenges.length === 0 ? (
              <p className="text-xs text-text-muted">No pending 2FA challenges recorded yet.</p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-border-subtle">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-border-subtle bg-bg text-text-muted">
                      <th className="px-3 py-2 font-medium">Challenge ID</th>
                      <th className="px-3 py-2 font-medium">Session</th>
                      <th className="px-3 py-2 font-medium">Action</th>
                      <th className="px-3 py-2 font-medium">Target</th>
                      <th className="px-3 py-2 font-medium">OOB Mode</th>
                      <th className="px-3 py-2 font-medium">Expires</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle">
                    {mergedChallenges.map((item) => {
                      const cid = item?.challengeId || item?.id;
                      if (!cid) return null;
                      const oobVariant = item?.verifierConfigured
                        ? "success"
                        : item?.strongMode
                          ? "info"
                          : item?.verifierConfigured === false
                            ? "warning"
                            : "default";
                      const oobLabel = item?.verifierConfigured
                        ? "Pinned Key Ready"
                        : item?.strongMode
                          ? "Strong OOB"
                          : item?.verifierConfigured === false
                            ? "Verifier Unset"
                            : "Standard";
                      return (
                        <tr
                          key={cid}
                          className="hover:bg-surface-2/50 cursor-pointer"
                          onClick={() => setApproveChallengeId(cid)}
                        >
                          <td className="px-3 py-2 font-mono text-primary">{cid}</td>
                          <td className="px-3 py-2 font-mono text-text-main">{item?.sessionId || "-"}</td>
                          <td className="px-3 py-2 font-mono text-text-main">{item?.action || "-"}</td>
                          <td className="px-3 py-2 font-mono text-text-muted">{item?.target || "-"}</td>
                          <td className="px-3 py-2">
                            <Badge variant={oobVariant} size="sm">
                              {oobLabel}
                            </Badge>
                          </td>
                          <td className="px-3 py-2 font-mono text-text-muted">
                            {formatTimestamp(item?.expiresAt)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <Card
              title="Request 2FA Challenge (2fa.request)"
              subtitle="Bind a destructive action, target, or command+cwd to a one-time OOB challenge"
              icon="add_moderator"
            >
              <div className="space-y-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <Input
                    label="Session ID"
                    value={twoFaSessionId}
                    onChange={(e) => setTwoFaSessionId(e.target.value)}
                  />
                  <Input
                    label="Target Action"
                    value={twoFaAction}
                    onChange={(e) => setTwoFaAction(e.target.value)}
                  />
                </div>
                <Input
                  label="Target (optional)"
                  value={twoFaTarget}
                  onChange={(e) => setTwoFaTarget(e.target.value)}
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <Input
                    label="Command (optional)"
                    value={twoFaCommand}
                    onChange={(e) => setTwoFaCommand(e.target.value)}
                    placeholder="Requires target or cwd"
                  />
                  <Input
                    label="Working Directory (cwd)"
                    value={twoFaCwd}
                    onChange={(e) => setTwoFaCwd(e.target.value)}
                  />
                </div>
                <Input
                  label="TTL (ms)"
                  value={twoFaTtlMs}
                  onChange={(e) => setTwoFaTtlMs(e.target.value)}
                />
                <Button
                  size="sm"
                  icon="send"
                  loading={busyKey === "2fa.request"}
                  disabled={!!busyKey}
                  onClick={handleRequest2fa}
                >
                  Request Challenge
                </Button>
              </div>
            </Card>

            <Card
              title="Approve 2FA Challenge (2fa.approve)"
              subtitle="Submit operator 6-digit code and OOB signature using authenticated dashboard cookie"
              icon="how_to_reg"
            >
              <div className="space-y-2.5">
                <Input
                  label="Challenge ID"
                  value={approveChallengeId}
                  onChange={(e) => setApproveChallengeId(e.target.value)}
                  placeholder="chk_..."
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <Input
                    label="6-Digit Code"
                    value={approveCode}
                    onChange={(e) => setApproveCode(e.target.value)}
                    placeholder="123456"
                  />
                  <Input
                    label="Approver (optional)"
                    value={approveApprover}
                    onChange={(e) => setApproveApprover(e.target.value)}
                  />
                </div>
                <Input
                  label="OOB Signature (base64 / hex)"
                  value={approveOobSig}
                  onChange={(e) => setApproveOobSig(e.target.value)}
                  placeholder="Required in strong OOB mode"
                />
                <Button
                  size="sm"
                  variant="success"
                  icon="verified_user"
                  loading={busyKey === "2fa.approve"}
                  disabled={!!busyKey}
                  onClick={handleApprove2fa}
                >
                  Approve Challenge
                </Button>
                <JsonPanel title="Approval Response" data={approveResult} />
              </div>
            </Card>
          </div>

          <Card
            title="SLSA Attestation Receipt Sign & Verify"
            subtitle="Sign a tool execution receipt via receipt.sign or verify provenance and cross-family review via receipt.verify"
            icon="receipt_long"
          >
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className="space-y-2.5">
                <p className="text-xs font-semibold text-text-main">Generate Signed Receipt (receipt.sign)</p>
                <Input
                  label="Request Hash"
                  value={signRequestHash}
                  onChange={(e) => setSignRequestHash(e.target.value)}
                />
                <Input
                  label="Model ID"
                  value={signModelId}
                  onChange={(e) => setSignModelId(e.target.value)}
                />
                <div className="grid grid-cols-2 gap-2">
                  <Input
                    label="Author Family"
                    value={signAuthorFamily}
                    onChange={(e) => setSignAuthorFamily(e.target.value)}
                  />
                  <Input
                    label="Reviewer Family"
                    value={signReviewerFamily}
                    onChange={(e) => setSignReviewerFamily(e.target.value)}
                  />
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  icon="draw"
                  loading={busyKey === "receipt.sign"}
                  disabled={!!busyKey}
                  onClick={handleSignReceipt}
                >
                  Sign Test Receipt
                </Button>
              </div>

              <div className="space-y-2.5">
                <p className="text-xs font-semibold text-text-main">Verify Attestation Receipt (receipt.verify)</p>
                <div>
                  <label className="text-xs font-medium text-text-muted block mb-1">
                    Receipt JSON
                  </label>
                  <textarea
                    rows={6}
                    value={receiptJson}
                    onChange={(e) => setReceiptJson(e.target.value)}
                    placeholder='{"requestHash":"...","modelId":"...","signature":"..."}'
                    className="w-full rounded-[10px] border border-border bg-bg p-2.5 text-xs font-mono text-text-main"
                  />
                </div>
                <Toggle
                  checked={requireDistinctFamily}
                  onChange={setRequireDistinctFamily}
                  label="Require distinct author & reviewer model family"
                />
                <Button
                  size="sm"
                  icon="verified"
                  loading={busyKey === "receipt.verify"}
                  disabled={!!busyKey}
                  onClick={handleVerifyReceipt}
                >
                  Verify Receipt
                </Button>
              </div>
            </div>
            <JsonPanel title="Attestation Result" data={receiptResult} />
          </Card>
        </div>
      )}
    </div>
  );
}
