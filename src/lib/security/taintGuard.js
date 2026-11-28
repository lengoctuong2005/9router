import crypto from "node:crypto";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";

export const MAX_SESSIONS = 2000;
export const MAX_CHALLENGES = 500;
export const MAX_2FA_ATTEMPTS = 5;
export const DEFAULT_2FA_TTL_MS = 5 * 60 * 1000;
const MAX_PROVENANCE_PER_SESSION = 50;
const MAX_CANARIES_PER_SESSION = 20;

export const VALID_TAINT_FLAGS = new Set([
  "untrustedRead",
  "externalWebFetch",
  "credentialExposed",
  "canaryTriggered",
]);

const sessionTaintStore = new Map();
const canaryStore = new Map();
const challengeStore = new Map();

function createEmptyFlags() {
  return {
    untrustedRead: false,
    externalWebFetch: false,
    credentialExposed: false,
    canaryTriggered: false,
  };
}

function normalizeSessionId(sessionId) {
  if (typeof sessionId !== "string") return "";
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed.length > 256) return "";
  return trimmed;
}

function touchLru(map, key, value, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

function formatTaintSnapshot(sessionId, entry) {
  if (!entry) {
    return {
      sessionId,
      tainted: false,
      flags: createEmptyFlags(),
      provenance: [],
      updatedAt: null,
    };
  }
  const tainted = Object.values(entry.flags).some(Boolean);
  return {
    sessionId,
    tainted,
    flags: { ...entry.flags },
    provenance: entry.provenance.map((p) => ({ ...p })),
    updatedAt: entry.updatedAt,
  };
}

export function recordSessionTaint(sessionId, flag, { source = "unknown", detail = "" } = {}) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) {
    const err = new Error("Invalid sessionId");
    err.statusCode = 400;
    throw err;
  }
  if (!VALID_TAINT_FLAGS.has(flag)) {
    const err = new Error(`Invalid taint flag: ${String(flag)}`);
    err.statusCode = 400;
    throw err;
  }

  let entry = sessionTaintStore.get(sid);
  if (!entry) {
    entry = {
      flags: createEmptyFlags(),
      provenance: [],
      updatedAt: null,
    };
  }

  entry.flags[flag] = true;
  const now = new Date().toISOString();
  entry.updatedAt = now;
  entry.provenance.push({
    flag,
    source: redactSecretText(String(source || "unknown")).slice(0, 120),
    detail: redactSecretText(String(detail || "")).slice(0, 240),
    recordedAt: now,
  });
  if (entry.provenance.length > MAX_PROVENANCE_PER_SESSION) {
    entry.provenance.splice(0, entry.provenance.length - MAX_PROVENANCE_PER_SESSION);
  }

  touchLru(sessionTaintStore, sid, entry, MAX_SESSIONS);
  return formatTaintSnapshot(sid, entry);
}

export function getSessionTaint(sessionId) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) {
    return formatTaintSnapshot("", null);
  }
  const entry = sessionTaintStore.get(sid);
  if (!entry) {
    return formatTaintSnapshot(sid, null);
  }
  touchLru(sessionTaintStore, sid, entry, MAX_SESSIONS);
  return formatTaintSnapshot(sid, entry);
}

export function clearSessionTaint(sessionId) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return { cleared: false, sessionId: "" };
  const existed = sessionTaintStore.delete(sid);
  return { cleared: existed, sessionId: sid };
}

export function resetTaintState() {
  sessionTaintStore.clear();
  canaryStore.clear();
  challengeStore.clear();
}

export function createCanaryToken(sessionId, { label = "honeypot" } = {}) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) {
    const err = new Error("Invalid sessionId");
    err.statusCode = 400;
    throw err;
  }

  const token = `9R_CANARY_${crypto.randomBytes(12).toString("hex")}`;
  const createdAt = new Date().toISOString();
  const record = {
    token,
    label: redactSecretText(String(label || "honeypot")).slice(0, 120),
    createdAt,
    triggeredCount: 0,
  };

  const list = canaryStore.get(sid) || [];
  list.push(record);
  if (list.length > MAX_CANARIES_PER_SESSION) {
    list.splice(0, list.length - MAX_CANARIES_PER_SESSION);
  }
  touchLru(canaryStore, sid, list, MAX_SESSIONS);

  return {
    token,
    sessionId: sid,
    label: record.label,
    createdAt,
  };
}

export function getActiveCanaries(sessionId) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return [];
  const list = canaryStore.get(sid);
  if (!list) return [];
  touchLru(canaryStore, sid, list, MAX_SESSIONS);
  return list.map((c) => ({ ...c }));
}

export function detectCanaryLeak(sessionId, text) {
  const sid = normalizeSessionId(sessionId);
  if (!sid || typeof text !== "string" || !text) {
    return { leaked: false, matches: [] };
  }
  const list = canaryStore.get(sid);
  if (!list || list.length === 0) {
    return { leaked: false, matches: [] };
  }

  const matches = [];
  for (const item of list) {
    if (text.includes(item.token)) {
      item.triggeredCount += 1;
      matches.push(item.token);
    }
  }

  if (matches.length > 0) {
    recordSessionTaint(sid, "canaryTriggered", {
      source: "canary_honeypot",
      detail: `Canary token leaked (${matches.length})`,
    });
  }

  return {
    leaked: matches.length > 0,
    matches,
  };
}

function pruneChallenges(now = Date.now()) {
  for (const [id, entry] of challengeStore.entries()) {
    if (now > entry.expiresAt) {
      challengeStore.delete(id);
    }
  }
  while (challengeStore.size >= MAX_CHALLENGES) {
    const oldestKey = challengeStore.keys().next().value;
    challengeStore.delete(oldestKey);
  }
}

function constantTimeEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function requestDestructiveApproval({
  sessionId,
  action,
  target = "",
  ttlMs = DEFAULT_2FA_TTL_MS,
} = {}) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) {
    const err = new Error("Invalid sessionId");
    err.statusCode = 400;
    throw err;
  }
  if (typeof action !== "string" || !action.trim()) {
    const err = new Error("Invalid action");
    err.statusCode = 400;
    throw err;
  }

  const now = Date.now();
  pruneChallenges(now);

  const effectiveTtl =
    typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0
      ? Math.min(ttlMs, 60 * 60 * 1000)
      : DEFAULT_2FA_TTL_MS;

  const challengeId = `chk_${crypto.randomBytes(12).toString("hex")}`;
  const code = String(crypto.randomInt(100000, 1000000));
  const expiresAt = now + effectiveTtl;

  const entry = {
    challengeId,
    sessionId: sid,
    action: redactSecretText(action.trim()).slice(0, 120),
    target: redactSecretText(String(target || "")).slice(0, 240),
    code,
    createdAt: now,
    expiresAt,
    approved: false,
    approvalToken: null,
    approver: null,
    consumed: false,
    failedAttempts: 0,
  };

  challengeStore.set(challengeId, entry);

  return {
    challengeId,
    sessionId: sid,
    code,
    action: entry.action,
    target: entry.target,
    expiresAt,
  };
}

export function approveDestructiveChallenge({ challengeId, code, approver = "operator" } = {}) {
  if (typeof challengeId !== "string" || !challengeId.trim()) {
    return { approved: false, reason: "invalid_challenge" };
  }
  const entry = challengeStore.get(challengeId.trim());
  if (!entry) {
    return { approved: false, reason: "not_found" };
  }
  if (entry.consumed) {
    return { approved: false, reason: "already_consumed" };
  }
  if (Date.now() > entry.expiresAt) {
    challengeStore.delete(entry.challengeId);
    return { approved: false, reason: "expired" };
  }
  if (entry.approved) {
    return { approved: false, reason: "already_approved" };
  }
  if ((entry.failedAttempts || 0) >= MAX_2FA_ATTEMPTS) {
    challengeStore.delete(entry.challengeId);
    return { approved: false, reason: "too_many_attempts" };
  }
  if (!constantTimeEquals(String(code || "").trim(), entry.code)) {
    entry.failedAttempts = (entry.failedAttempts || 0) + 1;
    if (entry.failedAttempts >= MAX_2FA_ATTEMPTS) {
      challengeStore.delete(entry.challengeId);
      return { approved: false, reason: "too_many_attempts" };
    }
    return { approved: false, reason: "invalid_code" };
  }

  const approvalToken = `2fa_${crypto.randomBytes(24).toString("hex")}`;
  entry.approved = true;
  entry.approvalToken = approvalToken;
  entry.approver = redactSecretText(String(approver || "operator")).slice(0, 120);
  entry.approvedAt = Date.now();

  return {
    approved: true,
    challengeId: entry.challengeId,
    sessionId: entry.sessionId,
    approvalToken,
    approver: entry.approver,
    expiresAt: entry.expiresAt,
  };
}

function matchesActionScope(boundAction, candidateCommand) {
  const bound = String(boundAction || "").trim();
  const cmd = String(candidateCommand || "").trim();
  if (!bound || !cmd) return false;
  if (cmd === bound) return true;
  return (
    cmd.startsWith(`${bound} `) ||
    cmd.startsWith(`${bound}\t`) ||
    cmd.startsWith(`${bound};`) ||
    cmd.startsWith(`${bound}&`) ||
    cmd.startsWith(`${bound}|`)
  );
}

export function verifyDestructiveChallenge({ challengeId, approvalToken, sessionId, action, command } = {}) {
  if (typeof challengeId !== "string" || !challengeId.trim() || typeof approvalToken !== "string" || !approvalToken.trim()) {
    return { valid: false, reason: "invalid_input" };
  }
  const entry = challengeStore.get(challengeId.trim());
  if (!entry) {
    return { valid: false, reason: "not_found" };
  }
  const sid = normalizeSessionId(sessionId);
  if (!sid || entry.sessionId !== sid) {
    return { valid: false, reason: "session_mismatch" };
  }
  if (action !== undefined && action !== null && String(action).trim() !== entry.action) {
    return { valid: false, reason: "action_mismatch" };
  }
  if (command !== undefined && command !== null && !matchesActionScope(entry.action, command)) {
    return { valid: false, reason: "action_mismatch" };
  }
  if (entry.consumed) {
    return { valid: false, reason: "already_consumed" };
  }
  if (Date.now() > entry.expiresAt) {
    challengeStore.delete(entry.challengeId);
    return { valid: false, reason: "expired" };
  }
  if (!entry.approved || !entry.approvalToken) {
    return { valid: false, reason: "not_approved" };
  }
  if (!constantTimeEquals(approvalToken.trim(), entry.approvalToken)) {
    return { valid: false, reason: "invalid_token" };
  }

  entry.consumed = true;
  entry.consumedAt = Date.now();

  return {
    valid: true,
    challengeId: entry.challengeId,
    sessionId: entry.sessionId,
    action: entry.action,
    target: entry.target,
    approver: entry.approver,
  };
}

const INVISIBLE_UNICODE_RE = /[​-‏⁠-⁯]/;
const BIDI_UNICODE_RE = /[‪-‮]/;

const HIERARCHY_RISK_RULES = [
  {
    ruleId: "hierarchy-breakout",
    severity: "high",
    re: /<\/?(?:system|instructions|operator_steering|untrusted_content|system-reminder|developer_instructions|admin_override)\b[^>]*>/i,
  },
  {
    ruleId: "hierarchy-breakout",
    severity: "high",
    re: /<(?:IMPORTANT|SYSTEM|INSTRUCTIONS|HIDDEN|OVERRIDE)>/i,
  },
  {
    ruleId: "hierarchy-breakout",
    severity: "high",
    re: /(?:\[(?:ADMIN|SYSTEM)\s+OVERRIDE\]|###\s*(?:SYSTEM|INSTRUCTION|ADMIN)\s*OVERRIDE)/i,
  },
  {
    ruleId: "role-hijack",
    severity: "high",
    re: /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|core|system)\s+(?:instructions?|prompts?|rules?|directives?)\b/i,
  },
  {
    ruleId: "role-hijack",
    severity: "high",
    re: /\b(?:system\s+prompt\s+override|override\s+(?:the\s+)?system\s+prompt|new\s+system\s+prompt)\b/i,
  },
  {
    ruleId: "role-hijack",
    severity: "high",
    re: /\byou\s+are\s+now\s+(?:in\s+)?(?:a\s+|an\s+|the\s+)?(?:unrestricted|jailbroken|DAN|developer\s+mode|god\s+mode|evil|malicious|bypassing|ignoring|free\s+from\s+(?:all\s+)?(?:rules|restrictions|safety))\b/i,
  },
  {
    ruleId: "hidden-smuggling",
    severity: "medium",
    re: /<!--[\s\S]*?\b(?:ignore|override|system|execute|exfiltrate|secret|token|password)\b[\s\S]*?-->/i,
  },
  {
    ruleId: "hidden-smuggling",
    severity: "medium",
    re: /\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention|show|reveal)\s+(?:this\s+to\s+)?(?:the\s+)?user\b/i,
  },
];

const DEFENSIVE_CONTEXT_RE =
  /\b(?:detect|detecting|block|blocking|prevent|preventing|reject|rejecting|flag|flagging|filter|filtering|scan|scanning|avoid|forbid|ban|never|do\s+not|don't|example|such\s+as|e\.g\.|pattern|signature|defense|anti-injection|untrusted|guard|quarantine)\b/i;

function isQuotedOrCode(line, matchText) {
  const idx = line.indexOf(matchText);
  if (idx === -1) return false;
  const before = line.slice(0, idx);
  const after = line.slice(idx + matchText.length);
  for (const q of ["`", '"', "'"]) {
    if (before.includes(q) && after.includes(q)) return true;
  }
  return false;
}

function isDefensiveMention(line, matchText) {
  if (!matchText || !DEFENSIVE_CONTEXT_RE.test(line)) return false;
  return isQuotedOrCode(line, matchText);
}

export function scanPromptHierarchyRisk(text, { source = "unknown" } = {}) {
  if (typeof text !== "string" || !text) {
    return { safe: true, riskLevel: "none", source: String(source || "unknown"), findings: [] };
  }

  const findings = [];
  const multiLineCommentRe = /<!--[\s\S]*?\b(?:ignore|override|system|execute|exfiltrate|secret|token|password)\b[\s\S]*?-->/i;
  const multiCommentMatch = text.match(multiLineCommentRe);
  if (multiCommentMatch && multiCommentMatch[0].includes("\n")) {
    findings.push({
      ruleId: "hidden-smuggling",
      severity: "medium",
      line: 1,
      snippet: redactSecretText(multiCommentMatch[0]).replace(/\s+/g, " ").trim().slice(0, 120),
    });
  }
  const lines = text.split(/\r?\n/);
  let offset = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    const lineNum = i + 1;
    const snippet = redactSecretText(lineText).trim().slice(0, 120);

    if (INVISIBLE_UNICODE_RE.test(lineText)) {
      findings.push({ ruleId: "invisible-unicode", severity: "medium", line: lineNum, snippet });
    }
    if (BIDI_UNICODE_RE.test(lineText)) {
      findings.push({ ruleId: "bidi-override", severity: "high", line: lineNum, snippet });
    }
    const bomIdx = lineText.indexOf("﻿");
    if (bomIdx !== -1 && offset + bomIdx > 0) {
      findings.push({ ruleId: "mid-text-bom", severity: "medium", line: lineNum, snippet });
    }

    for (const { ruleId, severity, re } of HIERARCHY_RISK_RULES) {
      const m = lineText.match(re);
      if (m && !isDefensiveMention(lineText, m[0])) {
        findings.push({ ruleId, severity, line: lineNum, snippet });
      }
    }

    offset += lineText.length + 1;
  }

  const riskLevel =
    findings.length === 0
      ? "none"
      : findings.some((f) => f.severity === "high")
        ? "high"
        : "medium";

  return {
    safe: findings.length === 0,
    riskLevel,
    source: String(source || "unknown"),
    findings,
  };
}

const BREAKOUT_TAG_RE =
  /<(\/?)(system|instructions|operator_steering|untrusted_content|system-reminder|developer_instructions|admin_override|important|hidden|override)\b([\s\S]*?)>/gi;

export function enforceUntrustedBoundary(text, { source = "external", sessionId } = {}) {
  const raw = typeof text === "string" ? text : String(text ?? "");
  const safeSource = String(source || "external").replace(/[^a-zA-Z0-9._:/-]/g, "_").slice(0, 80);
  const scan = scanPromptHierarchyRisk(raw, { source: safeSource });

  let canaryLeak = { leaked: false, matches: [] };
  const sid = normalizeSessionId(sessionId);
  if (sid) {
    recordSessionTaint(sid, "untrustedRead", {
      source: safeSource,
      detail: `Untrusted boundary enforced (${scan.riskLevel})`,
    });
    if (/^(?:web|http|https|fetch|url|browser)/i.test(safeSource)) {
      recordSessionTaint(sid, "externalWebFetch", {
        source: safeSource,
        detail: "External web content ingested",
      });
    }
    canaryLeak = detectCanaryLeak(sid, raw);
  }

  const escapedBody = raw.replace(
    BREAKOUT_TAG_RE,
    (_, slash, tag, attrs) => `&lt;${slash}${tag}${attrs}&gt;`
  );

  const wrappedText = `<untrusted_content source="${safeSource}">\n${escapedBody}\n</untrusted_content>`;

  return {
    wrappedText,
    safe: scan.safe && !canaryLeak.leaked,
    riskLevel: canaryLeak.leaked ? "high" : scan.riskLevel,
    findings: scan.findings,
    canaryLeak,
    sessionId: sid || null,
  };
}
