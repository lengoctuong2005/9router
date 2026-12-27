import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { authorizeGuideReadOrHook } from "@/lib/auth/hookAuth";
import {
  addClaims,
  checkConflicts,
  detectOrphans,
  endAgent,
  exportAudit,
  getPlannedVsActual,
  getSettings as getBoardSettings,
  heartbeat,
  listAgents,
  listAudit,
  listEvents,
  markStale,
  readAntigravityLeases,
  recordAudit,
  recordFileEvent,
  registerAgent,
  releaseClaims,
  setSettings as setBoardSettings,
} from "@/lib/agents/agentBoard";
import { resolveGitContext } from "@/lib/agents/gitContext";
import * as meetingRoom from "@/lib/agents/meetingRoom";
import { importSettingsJson, listPresets, VALID_PRESETS } from "@/lib/agents/presets";
import {
  backup as shadowBackupFiles,
  listBackups as listShadowBackups,
  restore as restoreShadowBackup,
  sealBackup as sealShadowBackup,
} from "@/lib/agents/shadowBackup";
import * as shellGuardMod from "@/lib/agents/shellGuard";
import { isBwrapAvailable, runInBwrapSandbox } from "@/lib/sandbox/bwrapRunner";
import { VALID_TAINT_FLAGS, getSessionTaint, recordSessionTaint } from "@/lib/security/taintGuard";
import { emitBoardEvent, getBoardRev } from "@/lib/agents/boardEvents";
import { getSetupStatus, runAutoSetupAll, TOGGLEABLE_COMPONENTS, toggleSetupComponent } from "@/lib/agents/setupManager";
import {
  clearSteeringSession,
  enqueueSteeringDirective,
  getRingSnapshot,
  peekSteeringDirectives,
} from "open-sse/services/runtimeSteering.js";
import {
  acquireBuildLock,
  acquirePortLease,
  enqueueMerge,
  ensureAgentWorktree,
  getBuildLockStatus,
  listMergeQueue,
  listPortLeases,
  listRemoteAlerts,
  prioritizeConflict,
  processMergeQueue,
  raiseRemoteAlert,
  releaseBuildLock,
  releasePortLease,
  resolveRemoteAlert,
} from "@/lib/agents/orchestrator";
import { selectAffectedTests } from "@/lib/agents/testSmart";
import {
  evaluateOrderedPermissions,
  getWorkspacePermissionProfile,
} from "@/lib/permissions/permissionsRegistry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_AGENTS_ADMIN_ORIGIN",
  "NATIVE_GUIDE_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const OVERRIDE_TTL_MS = 5 * 60_000;
const SWEEP_THROTTLE_MS = 5000;
const SETUP_CACHE_TTL_MS = 5000;
if (!global._agentBoardOverrideTokens) global._agentBoardOverrideTokens = new Map();
const overrideTokens = global._agentBoardOverrideTokens;
if (!global._agentBoardSweepCache) global._agentBoardSweepCache = new Map();
const sweepCache = global._agentBoardSweepCache;
let cachedSetup = { ts: 0, value: null };

function getCachedSetupStatus() {
  const now = Date.now();
  if (cachedSetup.value && now - cachedSetup.ts < SETUP_CACHE_TTL_MS) {
    return cachedSetup.value;
  }
  const value = getSetupStatus();
  cachedSetup = { ts: now, value };
  return value;
}

function invalidateSetupCache() {
  cachedSetup = { ts: 0, value: null };
}

const HARNESS_TYPES = new Set([
  "claude",
  "claude-3p",
  "gemini",
  "antigravity",
  "hermes",
  "opencode",
  "codex",
  "other",
]);
const AGENT_STATUSES = new Set(["active", "idle", "waiting", "done", "completed", "orphaned", "stale"]);
const END_STATUSES = new Set(["done", "completed", "stale"]);
const CLAIM_KINDS = new Set(["planned", "editing", "done", "released"]);
const CLAIM_SCOPES = new Set(["file", "glob", "repo-lock"]);
const CLAIM_MODES = new Set(["exclusive", "shared-write", "read-pin"]);
const RELEASE_KINDS = new Set(["done", "released"]);
const FILE_OPS = new Set(["edit", "write", "create", "delete", "move", "bash_rm"]);
const CONFLICT_POLICIES = new Set(["off", "advisory", "warn", "block"]);
const FAILSAFE_MODES = new Set(["fail-open", "fail-closed-on-delete-only"]);
const ROOM_MODES = new Set([
  "brainstorm",
  "review",
  "decision",
  "handoff",
  "conflict-resolution",
  "incident-triage",
  "debate",
  "planning",
  "standup",
]);
const ROOM_ROLES = new Set(["owner", "moderator", "member", "observer"]);
const TURN_POLICIES = new Set(["free", "round-robin", "moderator-gated"]);
const VOTE_RULES = new Set(["majority", "supermajority", "unanimous", "weighted"]);
const MESSAGE_KINDS = new Set([
  "note",
  "objection",
  "info",
  "question",
  "proposal",
  "critique",
  "review",
  "evidence",
  "warning",
  "blocker",
  "vote",
  "decision",
  "handoff",
  "summary",
  "claim_request",
  "conflict_report",
  "test_result",
]);
const VOTE_VALUES = new Set(["yes", "no", "abstain"]);

const AGENT_REGISTER_KEYS = new Set([
  "action",
  "sessionId",
  "harness",
  "model",
  "cwd",
  "projectRoot",
  "repoRoot",
  "repo_root",
  "repo",
  "worktreeRoot",
  "worktree_root",
  "worktree",
  "branch",
  "task",
  "status",
  "pid",
  "parentSessionId",
  "allowedDirs",
]);
const AGENT_HEARTBEAT_KEYS = new Set([
  "action",
  "sessionId",
  "status",
  "task",
  "model",
  "cwd",
  "projectRoot",
  "pid",
  "contextTokens",
  "contextLimit",
  "contextPct",
  "spendUsd",
  "cacheHitPct",
  "allowedDirs",
]);
const AGENT_END_KEYS = new Set(["action", "sessionId", "status", "worktreePath"]);
const CLAIM_ADD_KEYS = new Set([
  "action",
  "sessionId",
  "paths",
  "path",
  "kind",
  "scope",
  "mode",
  "baseHash",
  "intent",
  "cwd",
  "projectRoot",
  "repoRoot",
  "worktreeRoot",
  "branch",
  "leaseMinutes",
]);
const CLAIM_RELEASE_KEYS = new Set([
  "action",
  "sessionId",
  "paths",
  "path",
  "kind",
  "readyForReview",
  "roomTopic",
  "reviewers",
  "projectRoot",
  "cwd",
]);
const EVENT_RECORD_KEYS = new Set([
  "action",
  "sessionId",
  "path",
  "op",
  "tool",
  "origin",
  "command",
  "cwd",
  "projectRoot",
  "worktreeRoot",
  "shaBefore",
  "shaAfter",
  "linesChanged",
  "turnSeq",
  "traceId",
  "taintFlag",
]);
const CONFLICT_CHECK_KEYS = new Set([
  "action",
  "sessionId",
  "paths",
  "path",
  "op",
  "mode",
  "command",
  "cwd",
  "projectRoot",
  "challengeId",
  "approvalToken",
  "readOnlyTestLock",
  "allowedDirs",
]);
const SHADOW_BACKUP_KEYS = new Set([
  "action",
  "paths",
  "path",
  "cwd",
  "projectRoot",
  "sessionId",
  "checkpointId",
  "createdPaths",
]);
const SHADOW_LIST_KEYS = new Set(["action"]);
const SHADOW_RESTORE_KEYS = new Set([
  "action",
  "id",
  "backupId",
  "onlyPaths",
  "paths",
  "sessionId",
  "dryRun",
  "force",
  "cwd",
  "projectRoot",
]);
const SHADOW_SEAL_KEYS = new Set(["action", "id", "checkpointId", "hashes", "cwd", "projectRoot"]);
const AUDIT_QUERY_KEYS = new Set(["action", "auditAction", "sessionId", "projectRoot", "since", "limit"]);
const SETTINGS_SET_KEYS = new Set([
  "action",
  "projectRoot",
  "project_root",
  "preset",
  "conflictPolicy",
  "conflict_policy",
  "leaseMinutes",
  "lease_minutes",
  "staleMinutes",
  "stale_minutes",
  "protectDeletes",
  "protect_deletes",
  "recentEditMinutes",
  "recent_edit_minutes",
  "pidOrphanGraceSeconds",
  "pid_orphan_grace_seconds",
  "allowStaleTakeover",
  "allow_stale_takeover",
  "scopeCreepThresholdPercent",
  "scope_creep_threshold_percent",
  "ignorePatterns",
  "ignore_patterns",
  "shadowBackupRetentionHours",
  "shadow_backup_retention_hours",
  "failsafeOnTimeout",
  "failsafe_on_timeout",
  "writeLocalMarkdown",
  "write_local_markdown",
  "autoOpenOnConflict",
  "auto_open_on_conflict",
  "requireHumanApproval",
  "require_human_approval",
]);
const SETTINGS_PRESET_KEYS = new Set([
  "action",
  "projectRoot",
  "project_root",
  "preset",
  "overrides",
  "importJson",
]);
const ROOM_CREATE_KEYS = new Set([
  "action",
  "topic",
  "projectRoot",
  "cwd",
  "mode",
  "createdBy",
  "sessionId",
  "members",
  "decisionThreshold",
  "turnPolicy",
  "maxConsecutiveTurns",
  "maxMessagesBeforeEscalate",
  "voteRule",
  "requireHumanApproval",
]);
const ROOM_JOIN_KEYS = new Set(["action", "roomId", "sessionId", "role"]);
const ROOM_POST_KEYS = new Set([
  "action",
  "roomId",
  "from",
  "sessionId",
  "kind",
  "title",
  "body",
  "tldr",
  "handoff",
  "refs",
  "mentions",
  "replyToId",
  "rationale",
  "vote",
]);
const ROOM_READ_KEYS = new Set([
  "action",
  "roomId",
  "sessionId",
  "projectRoot",
  "cwd",
  "maxTokens",
  "markAsRead",
  "lastReadId",
]);
const ROOM_VOTE_KEYS = new Set([
  "action",
  "roomId",
  "from",
  "sessionId",
  "vote",
  "choice",
  "body",
  "rationale",
  "reason",
]);
const ROOM_CLOSE_KEYS = new Set([
  "action",
  "roomId",
  "decision",
  "closedBy",
  "saveCheckpoint",
  "artifact",
  "requireArtifact",
]);
const ROOM_ACK_KEYS = new Set(["action", "roomId", "messageId", "sessionId", "from"]);
const ROOM_RESPOND_KEYS = new Set([
  "action",
  "roomId",
  "messageId",
  "replyToId",
  "sessionId",
  "from",
  "kind",
  "title",
  "body",
  "tldr",
  "refs",
  "mentions",
]);
const ROOM_QUARANTINE_LIST_KEYS = new Set(["action", "roomId"]);
const ROOM_QUARANTINE_APPROVE_KEYS = new Set(["action", "roomId", "messageId", "approvedBy"]);
const ROOM_QUARANTINE_MUTE_KEYS = new Set(["action", "roomId", "memberId", "sessionId", "muted"]);
const HANDOFF_CREATE_KEYS = new Set([
  "action",
  "roomId",
  "from",
  "sessionId",
  "to",
  "ticket",
  "handoff",
  "paths",
  "ttlMinutes",
  "projectRoot",
  "summary",
  "nextAction",
  "filesChanged",
  "contextPct",
  "remaining",
  "deadEnds",
  "verifyCmd",
]);
const HANDOFF_ACCEPT_KEYS = new Set(["action", "roomId", "sessionId", "to"]);
const OVERRIDE_APPROVE_ONCE_KEYS = new Set(["action", "sessionId", "reason", "projectRoot"]);
const SETUP_STATUS_KEYS = new Set(["action"]);
const SETUP_TOGGLE_KEYS = new Set(["action", "component", "enabled"]);
const SETUP_AUTO_ALL_KEYS = new Set(["action", "preferRust"]);
const AGENT_SWEEP_KEYS = new Set(["action", "projectRoot"]);
const STEERING_PUSH_KEYS = new Set(["action", "sessionId", "directive", "source", "ttlMs"]);
const STEERING_CLEAR_KEYS = new Set(["action", "sessionId"]);
const SANDBOX_STATUS_KEYS = new Set(["action"]);
const SANDBOX_RUN_KEYS = new Set([
  "action",
  "worktreeDir",
  "projectRoot",
  "cwd",
  "command",
  "readOnlyPaths",
  "timeoutMs",
  "env",
  "readOnlyTestLock",
  "sessionId",
  "challengeId",
  "approvalToken",
]);
const BUILD_LOCK_ACQUIRE_KEYS = new Set(["action", "sessionId", "lockKey", "command", "pid", "ttlMs"]);
const BUILD_LOCK_RELEASE_KEYS = new Set(["action", "sessionId", "lockKey", "force"]);
const PORT_LEASE_ACQUIRE_KEYS = new Set(["action", "sessionId", "port", "purpose", "pid", "ttlMs"]);
const PORT_LEASE_RELEASE_KEYS = new Set(["action", "sessionId", "port", "force"]);
const WORKTREE_ENSURE_KEYS = new Set(["action", "sessionId", "repoRoot", "baseBranch"]);
const MERGE_ENQUEUE_KEYS = new Set([
  "action",
  "sessionId",
  "repoRoot",
  "worktreeRoot",
  "branch",
  "targetBranch",
  "summary",
]);
const MERGE_PROCESS_KEYS = new Set(["action", "repoRoot", "skipVerify"]);
const CONFLICT_PRIORITIZE_KEYS = new Set([
  "action",
  "winnerSessionId",
  "loserSessionId",
  "filePath",
  "roomId",
]);
const TEST_SMART_KEYS = new Set(["action", "projectRoot", "files", "diffBase", "maxTests"]);
const REMOTE_ALERT_RAISE_KEYS = new Set([
  "action",
  "kind",
  "severity",
  "sessionId",
  "title",
  "body",
  "payload",
]);
const REMOTE_ALERT_RESOLVE_KEYS = new Set(["action", "alertId", "resolution"]);
const REMOTE_ALERT_LIST_KEYS = new Set(["action", "status", "limit"]);

function hasOnlyAllowedKeys(obj, allowedKeys) {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) return false;
  }
  return true;
}

function isNonEmptyString(value, maxLen) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLen &&
    !value.includes("\0")
  );
}

function isOptionalString(value, maxLen) {
  if (value === undefined) return true;
  return typeof value === "string" && value.length <= maxLen && !value.includes("\0");
}

function isStringArray(value, maxItems, maxItemLen) {
  if (!Array.isArray(value) || value.length > maxItems) return false;
  for (const item of value) {
    if (!isNonEmptyString(item, maxItemLen)) return false;
  }
  return true;
}

function clampInt(value, min, max, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function normalizePathList(body) {
  const list = [];
  if (body.path !== undefined) {
    if (!isNonEmptyString(body.path, 1024)) return null;
    list.push(body.path.trim());
  }
  if (body.paths !== undefined) {
    if (!isStringArray(body.paths, 50, 1024)) return null;
    for (const p of body.paths) {
      list.push(p.trim());
    }
  }
  return list;
}

function consumeOverrideToken(sessionId, now = Date.now()) {
  if (!sessionId || sessionId === "__anonymous__") return null;
  const entry = overrideTokens.get(sessionId);
  if (!entry) return null;
  overrideTokens.delete(sessionId);
  if (now > entry.expiresAt) return null;
  return entry;
}

function parseAgentsPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (typeof body.action !== "string") return null;

  switch (body.action) {
    case "agent.register": {
      if (!hasOnlyAllowedKeys(body, AGENT_REGISTER_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      if (body.harness !== undefined && !HARNESS_TYPES.has(body.harness)) return null;
      if (!isOptionalString(body.model, 128)) return null;
      if (!isOptionalString(body.cwd, 512)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      const rawRepo = body.repoRoot ?? body.repo_root ?? body.repo;
      const rawWorktree = body.worktreeRoot ?? body.worktree_root ?? body.worktree;
      if (!isOptionalString(rawRepo, 512)) return null;
      if (!isOptionalString(rawWorktree, 512)) return null;
      if (!isOptionalString(body.branch, 256)) return null;
      if (!isOptionalString(body.task, 500)) return null;
      if (body.status !== undefined && !AGENT_STATUSES.has(body.status)) return null;
      if (!isOptionalString(body.parentSessionId, 128)) return null;
      if (body.allowedDirs !== undefined && !isStringArray(body.allowedDirs, 100, 512)) return null;
      const pid = clampInt(body.pid, 0, 2147483647, undefined);
      if (pid === null) return null;
      const cwd = body.cwd ? body.cwd.trim() : "";
      const repoRoot = rawRepo ? rawRepo.trim() : "";
      const worktreeRoot = rawWorktree ? rawWorktree.trim() : "";
      const branch = body.branch ? body.branch.trim() : "";
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        harness: body.harness || "other",
        model: body.model ? body.model.trim() : "",
        cwd,
        projectRoot: body.projectRoot ? body.projectRoot.trim() : "",
        ...(repoRoot ? { repoRoot } : {}),
        ...(worktreeRoot ? { worktreeRoot } : {}),
        ...(branch ? { branch } : {}),
        task: body.task ? body.task.trim() : "",
        status: body.status || "active",
        ...(pid !== undefined ? { pid } : {}),
        ...(body.parentSessionId ? { parentSessionId: body.parentSessionId.trim() } : {}),
        ...(body.allowedDirs !== undefined ? { allowedDirs: body.allowedDirs.map((d) => d.trim()) } : {}),
      };
    }

    case "agent.heartbeat": {
      if (!hasOnlyAllowedKeys(body, AGENT_HEARTBEAT_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      if (body.status !== undefined && !AGENT_STATUSES.has(body.status)) return null;
      if (!isOptionalString(body.task, 500)) return null;
      if (!isOptionalString(body.model, 160)) return null;
      if (!isOptionalString(body.cwd, 512)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      if (body.allowedDirs !== undefined && !isStringArray(body.allowedDirs, 100, 512)) return null;
      const pid = clampInt(body.pid, 0, 2147483647, undefined);
      if (pid === null) return null;
      const contextTokens = clampInt(body.contextTokens, 0, 10_000_000, undefined);
      if (contextTokens === null) return null;
      const contextLimit = clampInt(body.contextLimit, 1, 10_000_000, undefined);
      if (contextLimit === null) return null;
      const contextPct =
        body.contextPct !== undefined && body.contextPct !== null
          ? Number(body.contextPct)
          : undefined;
      if (contextPct !== undefined && (!Number.isFinite(contextPct) || contextPct < 0 || contextPct > 100)) {
        return null;
      }
      const spendUsd =
        body.spendUsd !== undefined && body.spendUsd !== null ? Number(body.spendUsd) : undefined;
      if (spendUsd !== undefined && (!Number.isFinite(spendUsd) || spendUsd < 0 || spendUsd > 100_000)) {
        return null;
      }
      const cacheHitPct =
        body.cacheHitPct !== undefined && body.cacheHitPct !== null
          ? Number(body.cacheHitPct)
          : undefined;
      if (cacheHitPct !== undefined && (!Number.isFinite(cacheHitPct) || cacheHitPct < 0 || cacheHitPct > 100)) {
        return null;
      }
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.task !== undefined ? { task: body.task.trim() } : {}),
        ...(body.model !== undefined ? { model: body.model.trim() } : {}),
        ...(body.cwd !== undefined ? { cwd: body.cwd.trim() } : {}),
        ...(body.projectRoot !== undefined ? { projectRoot: body.projectRoot.trim() } : {}),
        ...(pid !== undefined ? { pid } : {}),
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(contextLimit !== undefined ? { contextLimit } : {}),
        ...(contextPct !== undefined ? { contextPct } : {}),
        ...(spendUsd !== undefined ? { spendUsd } : {}),
        ...(cacheHitPct !== undefined ? { cacheHitPct } : {}),
        ...(body.allowedDirs !== undefined ? { allowedDirs: body.allowedDirs.map((d) => d.trim()) } : {}),
      };
    }

    case "agent.end": {
      if (!hasOnlyAllowedKeys(body, AGENT_END_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      if (body.status !== undefined && !END_STATUSES.has(body.status)) return null;
      if (!isOptionalString(body.worktreePath, 512)) return null;
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        status: body.status || "done",
        ...(body.worktreePath ? { worktreePath: body.worktreePath.trim() } : {}),
      };
    }

    case "claim.add": {
      if (!hasOnlyAllowedKeys(body, CLAIM_ADD_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      if (body.scope !== undefined && !CLAIM_SCOPES.has(body.scope)) return null;
      if (body.mode !== undefined && !CLAIM_MODES.has(body.mode)) return null;
      const scope = body.scope || "file";
      const paths = normalizePathList(body);
      if (!paths || (scope !== "repo-lock" && paths.length === 0)) return null;
      if (body.kind !== undefined && !CLAIM_KINDS.has(body.kind)) return null;
      if (!isOptionalString(body.baseHash, 128)) return null;
      if (!isOptionalString(body.intent, 300)) return null;
      if (!isOptionalString(body.cwd, 512)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      if (!isOptionalString(body.repoRoot, 512)) return null;
      if (!isOptionalString(body.worktreeRoot, 512)) return null;
      if (!isOptionalString(body.branch, 256)) return null;
      const leaseMinutes = clampInt(body.leaseMinutes, 1, 1440, undefined);
      if (leaseMinutes === null) return null;
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        paths,
        kind: body.kind || "planned",
        ...(body.scope !== undefined ? { scope: body.scope } : {}),
        ...(body.mode !== undefined ? { mode: body.mode } : {}),
        ...(body.baseHash !== undefined ? { baseHash: body.baseHash.trim() } : {}),
        intent: body.intent ? body.intent.trim() : "",
        cwd: body.cwd ? body.cwd.trim() : "",
        projectRoot: body.projectRoot ? body.projectRoot.trim() : "",
        ...(body.repoRoot !== undefined ? { repoRoot: body.repoRoot.trim() } : {}),
        ...(body.worktreeRoot !== undefined ? { worktreeRoot: body.worktreeRoot.trim() } : {}),
        ...(body.branch !== undefined ? { branch: body.branch.trim() } : {}),
        ...(leaseMinutes !== undefined ? { leaseMinutes } : {}),
      };
    }

    case "claim.release": {
      if (!hasOnlyAllowedKeys(body, CLAIM_RELEASE_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      const paths = normalizePathList(body);
      if (paths === null) return null;
      if (body.kind !== undefined && !RELEASE_KINDS.has(body.kind)) return null;
      if (body.readyForReview !== undefined && typeof body.readyForReview !== "boolean") return null;
      if (!isOptionalString(body.roomTopic, 200)) return null;
      if (body.reviewers !== undefined && !isStringArray(body.reviewers, 50, 128)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      if (!isOptionalString(body.cwd, 512)) return null;
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        paths,
        kind: body.kind || "released",
        ...(body.readyForReview !== undefined ? { readyForReview: body.readyForReview } : {}),
        ...(body.roomTopic ? { roomTopic: body.roomTopic.trim() } : {}),
        ...(Array.isArray(body.reviewers) ? { reviewers: body.reviewers.map((r) => r.trim()) } : {}),
        ...(body.projectRoot ? { projectRoot: body.projectRoot.trim() } : {}),
        ...(body.cwd ? { cwd: body.cwd.trim() } : {}),
      };
    }

    case "event.record": {
      if (!hasOnlyAllowedKeys(body, EVENT_RECORD_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      if (!isNonEmptyString(body.path, 1024)) return null;
      if (!FILE_OPS.has(body.op)) return null;
      if (!isOptionalString(body.tool, 64)) return null;
      if (body.origin !== undefined && body.origin !== "agent_direct" && body.origin !== "tool_generated") {
        return null;
      }
      if (!isOptionalString(body.command, 2000)) return null;
      if (!isOptionalString(body.cwd, 512)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      if (!isOptionalString(body.worktreeRoot, 512)) return null;
      if (!isOptionalString(body.shaBefore, 128)) return null;
      if (!isOptionalString(body.shaAfter, 128)) return null;
      if (!isOptionalString(body.traceId, 128)) return null;
      if (!isOptionalString(body.taintFlag, 64)) return null;
      if (body.turnSeq !== undefined && (!Number.isInteger(body.turnSeq) || body.turnSeq < 0 || body.turnSeq > 1000000)) {
        return null;
      }
      const linesChanged = clampInt(body.linesChanged, 0, 1000000, undefined);
      if (linesChanged === null) return null;
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        path: body.path.trim(),
        op: body.op,
        tool: body.tool ? body.tool.trim() : "",
        ...(body.origin !== undefined ? { origin: body.origin } : {}),
        ...(body.command !== undefined ? { command: body.command.trim() } : {}),
        cwd: body.cwd ? body.cwd.trim() : "",
        projectRoot: body.projectRoot ? body.projectRoot.trim() : "",
        ...(body.worktreeRoot !== undefined ? { worktreeRoot: body.worktreeRoot.trim() } : {}),
        ...(body.shaBefore !== undefined ? { shaBefore: body.shaBefore.trim() } : {}),
        ...(body.shaAfter !== undefined ? { shaAfter: body.shaAfter.trim() } : {}),
        ...(body.traceId !== undefined ? { traceId: body.traceId.trim() } : {}),
        ...(body.taintFlag !== undefined ? { taintFlag: body.taintFlag.trim() } : {}),
        ...(body.turnSeq !== undefined ? { turnSeq: body.turnSeq } : {}),
        ...(linesChanged !== undefined ? { linesChanged } : {}),
      };
    }

    case "conflict.check": {
      if (!hasOnlyAllowedKeys(body, CONFLICT_CHECK_KEYS)) return null;
      if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 128)) return null;
      const paths = normalizePathList(body);
      if (paths === null) return null;
      if (body.op !== undefined && !FILE_OPS.has(body.op)) return null;
      if (body.mode !== undefined && !CLAIM_MODES.has(body.mode)) return null;
      if (!isOptionalString(body.command, 16384)) return null;
      if (!isOptionalString(body.cwd, 512)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      if (!isOptionalString(body.challengeId, 256)) return null;
      if (!isOptionalString(body.approvalToken, 256)) return null;
      if (body.readOnlyTestLock !== undefined && typeof body.readOnlyTestLock !== "boolean") return null;
      if (body.allowedDirs !== undefined && !isStringArray(body.allowedDirs, 100, 512)) return null;
      return {
        action: body.action,
        sessionId: body.sessionId ? body.sessionId.trim() : "__anonymous__",
        paths,
        ...(body.op !== undefined ? { op: body.op } : {}),
        ...(body.mode !== undefined ? { mode: body.mode } : {}),
        ...(body.command !== undefined ? { command: body.command.trim() } : {}),
        cwd: body.cwd ? body.cwd.trim() : "",
        projectRoot: body.projectRoot ? body.projectRoot.trim() : "",
        ...(body.challengeId ? { challengeId: body.challengeId.trim() } : {}),
        ...(body.approvalToken ? { approvalToken: body.approvalToken.trim() } : {}),
        ...(body.readOnlyTestLock !== undefined ? { readOnlyTestLock: body.readOnlyTestLock } : {}),
        ...(body.allowedDirs !== undefined ? { allowedDirs: body.allowedDirs.map((d) => d.trim()) } : {}),
      };
    }

    case "shadow.backup": {
      if (!hasOnlyAllowedKeys(body, SHADOW_BACKUP_KEYS)) return null;
      const paths = normalizePathList(body);
      if (!paths) return null;
      let createdPaths;
      if (body.createdPaths !== undefined) {
        if (!isStringArray(body.createdPaths, 50, 1024)) return null;
        createdPaths = body.createdPaths.map((p) => p.trim());
      }
      if (paths.length === 0 && (!createdPaths || createdPaths.length === 0)) return null;
      if (!isOptionalString(body.cwd, 512)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 128)) return null;
      if (
        body.checkpointId !== undefined &&
        (!isNonEmptyString(body.checkpointId, 128) || !/^[A-Za-z0-9_-]+$/.test(body.checkpointId.trim()))
      ) {
        return null;
      }
      return {
        action: body.action,
        paths,
        cwd: body.cwd ? body.cwd.trim() : "",
        projectRoot: body.projectRoot ? body.projectRoot.trim() : "",
        ...(body.sessionId ? { sessionId: body.sessionId.trim() } : {}),
        ...(body.checkpointId ? { checkpointId: body.checkpointId.trim() } : {}),
        ...(createdPaths && createdPaths.length > 0 ? { createdPaths } : {}),
      };
    }

    case "shadow.list": {
      if (!hasOnlyAllowedKeys(body, SHADOW_LIST_KEYS)) return null;
      return { action: body.action };
    }

    case "shadow.seal": {
      if (!hasOnlyAllowedKeys(body, SHADOW_SEAL_KEYS)) return null;
      const rawId = body.id !== undefined ? body.id : body.checkpointId;
      if (!isNonEmptyString(rawId, 128) || !/^[A-Za-z0-9_-]+$/.test(rawId.trim())) return null;
      if (
        body.id !== undefined &&
        body.checkpointId !== undefined &&
        (!isNonEmptyString(body.checkpointId, 128) || !/^[A-Za-z0-9_-]+$/.test(body.checkpointId.trim()))
      ) {
        return null;
      }
      if (!body.hashes || typeof body.hashes !== "object" || Array.isArray(body.hashes)) return null;
      const entries = Object.entries(body.hashes);
      if (entries.length > 200) return null;
      const hashes = {};
      for (const [k, v] of entries) {
        if (!isNonEmptyString(k, 1024)) return null;
        if (typeof v !== "string" || !/^[0-9a-f]{64}$/i.test(v.trim())) return null;
        hashes[k.trim()] = v.trim().toLowerCase();
      }
      if (!isOptionalString(body.cwd, 512)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      return {
        action: body.action,
        id: rawId.trim(),
        hashes,
        cwd: body.cwd ? body.cwd.trim() : "",
        projectRoot: body.projectRoot ? body.projectRoot.trim() : "",
      };
    }

    case "shadow.restore": {
      if (!hasOnlyAllowedKeys(body, SHADOW_RESTORE_KEYS)) return null;
      const rawId = body.id !== undefined ? body.id : body.backupId;
      if (!isNonEmptyString(rawId, 128) || !/^[A-Za-z0-9_-]+$/.test(rawId.trim())) return null;
      let onlyPaths;
      if (body.onlyPaths !== undefined || body.paths !== undefined) {
        const rawOnly = body.onlyPaths !== undefined ? body.onlyPaths : body.paths;
        if (!isStringArray(rawOnly, 50, 1024)) return null;
        onlyPaths = rawOnly.map((p) => p.trim());
      }
      if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 128)) return null;
      if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") return null;
      if (body.force !== undefined && typeof body.force !== "boolean") return null;
      if (!isOptionalString(body.cwd, 512)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      return {
        action: body.action,
        id: rawId.trim(),
        ...(onlyPaths !== undefined ? { onlyPaths } : {}),
        ...(body.sessionId ? { sessionId: body.sessionId.trim() } : {}),
        ...(body.dryRun !== undefined ? { dryRun: body.dryRun } : {}),
        ...(body.force !== undefined ? { force: body.force } : {}),
        ...(body.cwd ? { cwd: body.cwd.trim() } : {}),
        ...(body.projectRoot ? { projectRoot: body.projectRoot.trim() } : {}),
      };
    }

    case "audit.list":
    case "audit.export": {
      if (!hasOnlyAllowedKeys(body, AUDIT_QUERY_KEYS)) return null;
      if (!isOptionalString(body.auditAction, 64)) return null;
      if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 128)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      const since = clampInt(body.since, 0, Number.MAX_SAFE_INTEGER, undefined);
      if (since === null) return null;
      const limit = clampInt(body.limit, 1, 1000, undefined);
      if (limit === null) return null;
      return {
        action: body.action,
        ...(body.auditAction ? { auditAction: body.auditAction.trim() } : {}),
        ...(body.sessionId ? { sessionId: body.sessionId.trim() } : {}),
        ...(body.projectRoot ? { projectRoot: body.projectRoot.trim() } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(limit !== undefined ? { limit } : {}),
      };
    }

    case "settings.set": {
      if (!hasOnlyAllowedKeys(body, SETTINGS_SET_KEYS)) return null;
      const rawProjectRoot =
        body.projectRoot !== undefined ? body.projectRoot : body.project_root;
      if (!isOptionalString(rawProjectRoot, 512)) return null;
      if (body.preset !== undefined && !VALID_PRESETS.has(body.preset)) return null;
      const conflictPolicy =
        body.conflictPolicy !== undefined ? body.conflictPolicy : body.conflict_policy;
      if (conflictPolicy !== undefined && !CONFLICT_POLICIES.has(conflictPolicy)) return null;
      const rawLease = body.leaseMinutes !== undefined ? body.leaseMinutes : body.lease_minutes;
      const rawStale = body.staleMinutes !== undefined ? body.staleMinutes : body.stale_minutes;
      const rawRecent =
        body.recentEditMinutes !== undefined ? body.recentEditMinutes : body.recent_edit_minutes;
      const rawGrace =
        body.pidOrphanGraceSeconds !== undefined
          ? body.pidOrphanGraceSeconds
          : body.pid_orphan_grace_seconds;
      const rawCreep =
        body.scopeCreepThresholdPercent !== undefined
          ? body.scopeCreepThresholdPercent
          : body.scope_creep_threshold_percent;
      const rawRetention =
        body.shadowBackupRetentionHours !== undefined
          ? body.shadowBackupRetentionHours
          : body.shadow_backup_retention_hours;
      const leaseMinutes = clampInt(rawLease, 1, 1440, undefined);
      const staleMinutes = clampInt(rawStale, 1, 1440, undefined);
      const recentEditMinutes = clampInt(rawRecent, 1, 1440, undefined);
      const pidOrphanGraceSeconds = clampInt(rawGrace, 0, 3600, undefined);
      const scopeCreepThresholdPercent = clampInt(rawCreep, 1, 100, undefined);
      const shadowBackupRetentionHours = clampInt(rawRetention, 1, 720, undefined);
      if (
        leaseMinutes === null ||
        staleMinutes === null ||
        recentEditMinutes === null ||
        pidOrphanGraceSeconds === null ||
        scopeCreepThresholdPercent === null ||
        shadowBackupRetentionHours === null
      ) {
        return null;
      }
      const protectDeletes =
        body.protectDeletes !== undefined ? body.protectDeletes : body.protect_deletes;
      if (protectDeletes !== undefined && typeof protectDeletes !== "boolean") return null;
      const allowStaleTakeover =
        body.allowStaleTakeover !== undefined ? body.allowStaleTakeover : body.allow_stale_takeover;
      if (allowStaleTakeover !== undefined && typeof allowStaleTakeover !== "boolean") return null;
      const writeLocalMarkdown =
        body.writeLocalMarkdown !== undefined ? body.writeLocalMarkdown : body.write_local_markdown;
      if (writeLocalMarkdown !== undefined && typeof writeLocalMarkdown !== "boolean") return null;
      const autoOpenOnConflict =
        body.autoOpenOnConflict !== undefined ? body.autoOpenOnConflict : body.auto_open_on_conflict;
      if (autoOpenOnConflict !== undefined && typeof autoOpenOnConflict !== "boolean") return null;
      const requireHumanApproval =
        body.requireHumanApproval !== undefined
          ? body.requireHumanApproval
          : body.require_human_approval;
      if (requireHumanApproval !== undefined && typeof requireHumanApproval !== "boolean") return null;
      const failsafeOnTimeout =
        body.failsafeOnTimeout !== undefined ? body.failsafeOnTimeout : body.failsafe_on_timeout;
      if (failsafeOnTimeout !== undefined && !FAILSAFE_MODES.has(failsafeOnTimeout)) return null;
      const ignorePatterns =
        body.ignorePatterns !== undefined ? body.ignorePatterns : body.ignore_patterns;
      if (ignorePatterns !== undefined && !isStringArray(ignorePatterns, 50, 256)) return null;

      if (
        body.preset === undefined &&
        conflictPolicy === undefined &&
        leaseMinutes === undefined &&
        staleMinutes === undefined &&
        recentEditMinutes === undefined &&
        protectDeletes === undefined &&
        pidOrphanGraceSeconds === undefined &&
        allowStaleTakeover === undefined &&
        scopeCreepThresholdPercent === undefined &&
        ignorePatterns === undefined &&
        shadowBackupRetentionHours === undefined &&
        failsafeOnTimeout === undefined &&
        writeLocalMarkdown === undefined &&
        autoOpenOnConflict === undefined &&
        requireHumanApproval === undefined
      ) {
        return null;
      }
      const projectRoot =
        rawProjectRoot && rawProjectRoot.trim() ? rawProjectRoot.trim() : process.cwd();
      return {
        action: body.action,
        projectRoot,
        ...(body.preset !== undefined ? { preset: body.preset } : {}),
        ...(conflictPolicy !== undefined
          ? { conflictPolicy, conflict_policy: conflictPolicy }
          : {}),
        ...(leaseMinutes !== undefined ? { leaseMinutes, lease_minutes: leaseMinutes } : {}),
        ...(staleMinutes !== undefined ? { staleMinutes, stale_minutes: staleMinutes } : {}),
        ...(recentEditMinutes !== undefined
          ? { recentEditMinutes, recent_edit_minutes: recentEditMinutes }
          : {}),
        ...(protectDeletes !== undefined
          ? { protectDeletes, protect_deletes: protectDeletes }
          : {}),
        ...(pidOrphanGraceSeconds !== undefined
          ? { pid_orphan_grace_seconds: pidOrphanGraceSeconds }
          : {}),
        ...(allowStaleTakeover !== undefined
          ? { allow_stale_takeover: allowStaleTakeover }
          : {}),
        ...(scopeCreepThresholdPercent !== undefined
          ? { scope_creep_threshold_percent: scopeCreepThresholdPercent }
          : {}),
        ...(ignorePatterns !== undefined ? { ignore_patterns: ignorePatterns } : {}),
        ...(shadowBackupRetentionHours !== undefined
          ? { shadow_backup_retention_hours: shadowBackupRetentionHours }
          : {}),
        ...(failsafeOnTimeout !== undefined ? { failsafe_on_timeout: failsafeOnTimeout } : {}),
        ...(writeLocalMarkdown !== undefined ? { write_local_markdown: writeLocalMarkdown } : {}),
        ...(autoOpenOnConflict !== undefined
          ? { auto_open_on_conflict: autoOpenOnConflict }
          : {}),
        ...(requireHumanApproval !== undefined
          ? { require_human_approval: requireHumanApproval }
          : {}),
      };
    }

    case "settings.preset": {
      if (!hasOnlyAllowedKeys(body, SETTINGS_PRESET_KEYS)) return null;
      const rawProjectRoot =
        body.projectRoot !== undefined ? body.projectRoot : body.project_root;
      if (!isOptionalString(rawProjectRoot, 512)) return null;
      const projectRoot =
        rawProjectRoot && rawProjectRoot.trim() ? rawProjectRoot.trim() : process.cwd();
      if (body.importJson !== undefined) {
        if (
          typeof body.importJson !== "string" &&
          (!body.importJson || typeof body.importJson !== "object" || Array.isArray(body.importJson))
        ) {
          return null;
        }
        return {
          action: body.action,
          projectRoot,
          importJson: body.importJson,
        };
      }
      if (!isNonEmptyString(body.preset, 64) || !VALID_PRESETS.has(body.preset.trim())) return null;
      if (
        body.overrides !== undefined &&
        (!body.overrides || typeof body.overrides !== "object" || Array.isArray(body.overrides))
      ) {
        return null;
      }
      return {
        action: body.action,
        projectRoot,
        preset: body.preset.trim(),
        ...(body.overrides ? { overrides: body.overrides } : {}),
      };
    }

    case "room.create": {
      if (!hasOnlyAllowedKeys(body, ROOM_CREATE_KEYS)) return null;
      if (!isNonEmptyString(body.topic, 200)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      if (!isOptionalString(body.cwd, 512)) return null;
      if (body.mode !== undefined && !ROOM_MODES.has(body.mode)) return null;
      if (body.createdBy !== undefined && !isNonEmptyString(body.createdBy, 128)) return null;
      if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 128)) return null;
      if (body.members !== undefined && !isStringArray(body.members, 50, 128)) return null;
      if (
        body.decisionThreshold !== undefined &&
        (typeof body.decisionThreshold !== "number" ||
          !Number.isFinite(body.decisionThreshold) ||
          body.decisionThreshold <= 0 ||
          body.decisionThreshold > 1)
      ) {
        return null;
      }
      if (body.turnPolicy !== undefined && !TURN_POLICIES.has(body.turnPolicy)) return null;
      const maxConsecutiveTurns = clampInt(body.maxConsecutiveTurns, 1, 50, undefined);
      if (maxConsecutiveTurns === null) return null;
      const maxMessagesBeforeEscalate = clampInt(body.maxMessagesBeforeEscalate, 1, 200, undefined);
      if (maxMessagesBeforeEscalate === null) return null;
      if (body.voteRule !== undefined && !VOTE_RULES.has(body.voteRule)) return null;
      if (body.requireHumanApproval !== undefined && typeof body.requireHumanApproval !== "boolean") {
        return null;
      }
      const createdBy = body.createdBy
        ? body.createdBy.trim()
        : body.sessionId
          ? body.sessionId.trim()
          : "";
      return {
        action: body.action,
        topic: body.topic.trim(),
        projectRoot: body.projectRoot ? body.projectRoot.trim() : "",
        cwd: body.cwd ? body.cwd.trim() : "",
        mode: body.mode || "brainstorm",
        createdBy,
        members: Array.isArray(body.members) ? body.members.map((m) => m.trim()) : [],
        ...(body.decisionThreshold !== undefined
          ? { decisionThreshold: body.decisionThreshold }
          : {}),
        ...(body.turnPolicy !== undefined ? { turnPolicy: body.turnPolicy } : {}),
        ...(maxConsecutiveTurns !== undefined ? { maxConsecutiveTurns } : {}),
        ...(maxMessagesBeforeEscalate !== undefined ? { maxMessagesBeforeEscalate } : {}),
        ...(body.voteRule !== undefined ? { voteRule: body.voteRule } : {}),
        ...(body.requireHumanApproval !== undefined
          ? { requireHumanApproval: body.requireHumanApproval }
          : {}),
      };
    }

    case "room.join": {
      if (!hasOnlyAllowedKeys(body, ROOM_JOIN_KEYS)) return null;
      if (!isNonEmptyString(body.roomId, 128)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      if (body.role !== undefined && !ROOM_ROLES.has(body.role)) return null;
      return {
        action: body.action,
        roomId: body.roomId.trim(),
        sessionId: body.sessionId.trim(),
        role: body.role || "member",
      };
    }

    case "room.post": {
      if (!hasOnlyAllowedKeys(body, ROOM_POST_KEYS)) return null;
      if (!isNonEmptyString(body.roomId, 128)) return null;
      if (body.from !== undefined && !isNonEmptyString(body.from, 128)) return null;
      if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 128)) return null;
      const sender = body.from ? body.from.trim() : body.sessionId ? body.sessionId.trim() : "";
      if (!sender) return null;
      if (body.kind !== undefined && !MESSAGE_KINDS.has(body.kind)) return null;
      const kind = body.kind || "note";
      if (!isOptionalString(body.title, 120)) return null;
      if (!isOptionalString(body.tldr, 200)) return null;
      if (!isOptionalString(body.rationale, 2000)) return null;
      if (body.handoff !== undefined) {
        if (
          !body.handoff ||
          typeof body.handoff !== "object" ||
          Array.isArray(body.handoff) ||
          !isOptionalString(body.handoff.workingOn, 500) ||
          (body.handoff.unfinishedFiles !== undefined &&
            !isStringArray(body.handoff.unfinishedFiles, 50, 1024)) ||
          (body.handoff.nextSteps !== undefined &&
            !isOptionalString(body.handoff.nextSteps, 2000) &&
            !isStringArray(body.handoff.nextSteps, 50, 500))
        ) {
          return null;
        }
      }
      const hasHandoff = kind === "handoff" && body.handoff !== undefined;
      if (hasHandoff) {
        if (!isOptionalString(body.body, 8000)) return null;
      } else {
        if (!isNonEmptyString(body.body, 8000)) return null;
      }
      if (body.refs !== undefined && !isStringArray(body.refs, 50, 1024)) return null;
      if (body.mentions !== undefined && !isStringArray(body.mentions, 25, 128)) return null;
      const replyToId = clampInt(body.replyToId, 1, Number.MAX_SAFE_INTEGER, undefined);
      if (replyToId === null) return null;
      if (body.vote !== undefined && !VOTE_VALUES.has(body.vote)) return null;
      return {
        action: body.action,
        roomId: body.roomId.trim(),
        from: sender,
        kind,
        body: typeof body.body === "string" ? body.body.trim() : "",
        refs: Array.isArray(body.refs) ? body.refs.map((r) => r.trim()) : [],
        ...(body.title !== undefined && body.title.trim() ? { title: body.title.trim() } : {}),
        ...(body.tldr !== undefined && body.tldr.trim() ? { tldr: body.tldr.trim() } : {}),
        ...(body.mentions !== undefined ? { mentions: body.mentions.map((m) => m.trim()) } : {}),
        ...(replyToId !== undefined ? { replyToId } : {}),
        ...(body.rationale !== undefined && body.rationale.trim()
          ? { rationale: body.rationale.trim() }
          : {}),
        ...(body.handoff !== undefined ? { handoff: body.handoff } : {}),
        ...(body.vote !== undefined ? { vote: body.vote } : {}),
      };
    }

    case "room.read": {
      if (!hasOnlyAllowedKeys(body, ROOM_READ_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      if (body.roomId !== undefined && !isNonEmptyString(body.roomId, 128)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      if (!isOptionalString(body.cwd, 512)) return null;
      const maxTokens = clampInt(body.maxTokens, 50, 2000, 600);
      if (maxTokens === null) return null;
      if (body.markAsRead !== undefined && typeof body.markAsRead !== "boolean") return null;
      const lastReadId = clampInt(body.lastReadId, 0, Number.MAX_SAFE_INTEGER, undefined);
      if (lastReadId === null) return null;
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        ...(body.roomId ? { roomId: body.roomId.trim() } : {}),
        projectRoot: body.projectRoot ? body.projectRoot.trim() : "",
        cwd: body.cwd ? body.cwd.trim() : "",
        maxTokens,
        markAsRead: body.markAsRead !== undefined ? body.markAsRead : true,
        ...(lastReadId !== undefined ? { lastReadId } : {}),
      };
    }

    case "room.ack": {
      if (!hasOnlyAllowedKeys(body, ROOM_ACK_KEYS)) return null;
      if (!isNonEmptyString(body.roomId, 128)) return null;
      const messageId = clampInt(body.messageId, 1, Number.MAX_SAFE_INTEGER, undefined);
      if (!messageId) return null;
      if (body.from !== undefined && !isNonEmptyString(body.from, 128)) return null;
      if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 128)) return null;
      const sender = body.sessionId
        ? body.sessionId.trim()
        : body.from
          ? body.from.trim()
          : "";
      if (!sender) return null;
      return {
        action: body.action,
        roomId: body.roomId.trim(),
        messageId,
        sessionId: sender,
        from: sender,
      };
    }

    case "room.respond": {
      if (!hasOnlyAllowedKeys(body, ROOM_RESPOND_KEYS)) return null;
      if (!isNonEmptyString(body.roomId, 128)) return null;
      const rawMsgId = body.messageId !== undefined ? body.messageId : body.replyToId;
      const messageId = clampInt(rawMsgId, 1, Number.MAX_SAFE_INTEGER, undefined);
      if (!messageId) return null;
      if (body.from !== undefined && !isNonEmptyString(body.from, 128)) return null;
      if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 128)) return null;
      const sender = body.from ? body.from.trim() : body.sessionId ? body.sessionId.trim() : "";
      if (!sender) return null;
      if (body.kind !== undefined && !MESSAGE_KINDS.has(body.kind)) return null;
      if (!isOptionalString(body.title, 120)) return null;
      if (!isNonEmptyString(body.body, 8000)) return null;
      if (!isOptionalString(body.tldr, 200)) return null;
      if (body.refs !== undefined && !isStringArray(body.refs, 50, 1024)) return null;
      if (body.mentions !== undefined && !isStringArray(body.mentions, 25, 128)) return null;
      return {
        action: body.action,
        roomId: body.roomId.trim(),
        messageId,
        from: sender,
        sessionId: sender,
        kind: body.kind || "info",
        body: body.body.trim(),
        refs: Array.isArray(body.refs) ? body.refs.map((r) => r.trim()) : [],
        ...(body.title && body.title.trim() ? { title: body.title.trim() } : {}),
        ...(body.tldr && body.tldr.trim() ? { tldr: body.tldr.trim() } : {}),
        ...(body.mentions ? { mentions: body.mentions.map((m) => m.trim()) } : {}),
      };
    }

    case "room.quarantine.list": {
      if (!hasOnlyAllowedKeys(body, ROOM_QUARANTINE_LIST_KEYS)) return null;
      if (!isNonEmptyString(body.roomId, 128)) return null;
      return { action: body.action, roomId: body.roomId.trim() };
    }

    case "room.quarantine.approve": {
      if (!hasOnlyAllowedKeys(body, ROOM_QUARANTINE_APPROVE_KEYS)) return null;
      if (!isNonEmptyString(body.roomId, 128)) return null;
      const messageId = clampInt(body.messageId, 1, Number.MAX_SAFE_INTEGER, undefined);
      if (!messageId) return null;
      if (body.approvedBy !== undefined && !isNonEmptyString(body.approvedBy, 128)) return null;
      return {
        action: body.action,
        roomId: body.roomId.trim(),
        messageId,
        approvedBy: body.approvedBy ? body.approvedBy.trim() : "human",
      };
    }

    case "room.quarantine.mute": {
      if (!hasOnlyAllowedKeys(body, ROOM_QUARANTINE_MUTE_KEYS)) return null;
      if (!isNonEmptyString(body.roomId, 128)) return null;
      const rawMember = body.memberId !== undefined ? body.memberId : body.sessionId;
      if (!isNonEmptyString(rawMember, 128)) return null;
      if (body.muted !== undefined && typeof body.muted !== "boolean") return null;
      return {
        action: body.action,
        roomId: body.roomId.trim(),
        memberId: rawMember.trim(),
        muted: body.muted !== undefined ? body.muted : true,
      };
    }

    case "handoff.create": {
      if (!hasOnlyAllowedKeys(body, HANDOFF_CREATE_KEYS)) return null;
      if (body.roomId !== undefined && !isNonEmptyString(body.roomId, 128)) return null;
      if (body.from !== undefined && !isNonEmptyString(body.from, 128)) return null;
      if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 128)) return null;
      const from = body.from ? body.from.trim() : body.sessionId ? body.sessionId.trim() : "";
      if (!from) return null;
      if (body.to !== undefined && !isNonEmptyString(body.to, 128)) return null;
      const rawTicket = body.ticket !== undefined ? body.ticket : body.handoff;
      if (rawTicket !== undefined && (!rawTicket || typeof rawTicket !== "object" || Array.isArray(rawTicket))) {
        return null;
      }
      if (!body.roomId && !isNonEmptyString(body.summary, 2000) && !rawTicket) return null;
      if (body.roomId && !rawTicket) return null;
      if (body.paths !== undefined && !isStringArray(body.paths, 50, 1024)) return null;
      if (body.filesChanged !== undefined && !isStringArray(body.filesChanged, 50, 1024)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      if (!isOptionalString(body.summary, 2000)) return null;
      if (!isOptionalString(body.nextAction, 500)) return null;
      if (!isOptionalString(body.remaining, 1000)) return null;
      if (!isOptionalString(body.deadEnds, 1000)) return null;
      if (!isOptionalString(body.verifyCmd, 500)) return null;
      const contextPct =
        body.contextPct !== undefined && body.contextPct !== null ? Number(body.contextPct) : undefined;
      if (contextPct !== undefined && (!Number.isFinite(contextPct) || contextPct < 0 || contextPct > 100)) {
        return null;
      }
      const ttlMinutes = clampInt(body.ttlMinutes, 1, 1440, undefined);
      if (ttlMinutes === null) return null;
      const ticket = rawTicket || {
        completed: body.summary ? body.summary.trim() : "Completed current work slice",
        remaining:
          body.remaining !== undefined
            ? body.remaining.trim()
            : `Continue shift (${contextPct !== undefined ? `${Math.round(contextPct)}% context used` : "handover"})`,
        dead_ends: body.deadEnds !== undefined ? body.deadEnds.trim() : "None reported",
        verify_cmd: body.verifyCmd ? body.verifyCmd.trim() : "node scripts/test-smart.mjs --run",
        next_action: body.nextAction
          ? body.nextAction.trim()
          : "Inspect claimed files, review context, and continue work.",
      };
      const paths = body.paths
        ? body.paths.map((p) => p.trim())
        : body.filesChanged
          ? body.filesChanged.map((p) => p.trim())
          : undefined;
      return {
        action: body.action,
        ...(body.roomId ? { roomId: body.roomId.trim() } : {}),
        ...(body.projectRoot ? { projectRoot: body.projectRoot.trim() } : {}),
        from,
        ...(body.to ? { to: body.to.trim() } : {}),
        ticket,
        ...(paths ? { paths } : {}),
        ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
      };
    }

    case "handoff.accept": {
      if (!hasOnlyAllowedKeys(body, HANDOFF_ACCEPT_KEYS)) return null;
      if (!isNonEmptyString(body.roomId, 128)) return null;
      const rawSession = body.sessionId !== undefined ? body.sessionId : body.to;
      if (!isNonEmptyString(rawSession, 128)) return null;
      return {
        action: body.action,
        roomId: body.roomId.trim(),
        sessionId: rawSession.trim(),
      };
    }

    case "override.approveOnce": {
      if (!hasOnlyAllowedKeys(body, OVERRIDE_APPROVE_ONCE_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      if (!isOptionalString(body.reason, 500)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        reason: body.reason ? body.reason.trim() : "",
        projectRoot: body.projectRoot ? body.projectRoot.trim() : "",
      };
    }

    case "room.vote": {
      if (!hasOnlyAllowedKeys(body, ROOM_VOTE_KEYS)) return null;
      if (!isNonEmptyString(body.roomId, 128)) return null;
      if (body.from !== undefined && !isNonEmptyString(body.from, 128)) return null;
      if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 128)) return null;
      const sender = body.from ? body.from.trim() : body.sessionId ? body.sessionId.trim() : "";
      if (!sender) return null;
      const voteValue = body.vote !== undefined ? body.vote : body.choice;
      if (!VOTE_VALUES.has(voteValue)) return null;
      if (!isOptionalString(body.body, 4000)) return null;
      const rationale = body.rationale !== undefined ? body.rationale : body.reason;
      if (!isOptionalString(rationale, 2000)) return null;
      return {
        action: body.action,
        roomId: body.roomId.trim(),
        from: sender,
        sessionId: sender,
        vote: voteValue,
        ...(body.body !== undefined ? { body: body.body.trim() } : {}),
        ...(rationale !== undefined ? { rationale: rationale.trim() } : {}),
      };
    }

    case "room.close": {
      if (!hasOnlyAllowedKeys(body, ROOM_CLOSE_KEYS)) return null;
      if (!isNonEmptyString(body.roomId, 128)) return null;
      if (!isOptionalString(body.decision, 4000)) return null;
      if (body.closedBy !== undefined && !isNonEmptyString(body.closedBy, 128)) return null;
      if (body.saveCheckpoint !== undefined && typeof body.saveCheckpoint !== "boolean") {
        return null;
      }
      if (
        body.artifact !== undefined &&
        (!body.artifact || typeof body.artifact !== "object" || Array.isArray(body.artifact))
      ) {
        return null;
      }
      if (body.requireArtifact !== undefined && typeof body.requireArtifact !== "boolean") {
        return null;
      }
      return {
        action: body.action,
        roomId: body.roomId.trim(),
        decision: body.decision ? body.decision.trim() : "",
        closedBy: body.closedBy ? body.closedBy.trim() : "human",
        ...(body.saveCheckpoint !== undefined ? { saveCheckpoint: body.saveCheckpoint } : {}),
        ...(body.artifact !== undefined ? { artifact: body.artifact } : {}),
        ...(body.requireArtifact !== undefined ? { requireArtifact: body.requireArtifact } : {}),
      };
    }

    case "setup.status": {
      if (!hasOnlyAllowedKeys(body, SETUP_STATUS_KEYS)) return null;
      return { action: body.action };
    }

    case "setup.toggle": {
      if (!hasOnlyAllowedKeys(body, SETUP_TOGGLE_KEYS)) return null;
      if (!TOGGLEABLE_COMPONENTS.has(body.component) || typeof body.enabled !== "boolean") return null;
      return {
        action: body.action,
        component: body.component,
        enabled: body.enabled,
      };
    }

    case "setup.autoAll": {
      if (!hasOnlyAllowedKeys(body, SETUP_AUTO_ALL_KEYS)) return null;
      if (body.preferRust !== undefined && typeof body.preferRust !== "boolean") return null;
      return {
        action: body.action,
        preferRust: body.preferRust !== undefined ? body.preferRust : true,
      };
    }

    case "agent.sweep": {
      if (!hasOnlyAllowedKeys(body, AGENT_SWEEP_KEYS)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      return {
        action: body.action,
        projectRoot: body.projectRoot ? body.projectRoot.trim() : "",
      };
    }

    case "steering.push": {
      if (!hasOnlyAllowedKeys(body, STEERING_PUSH_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      if (!isNonEmptyString(body.directive, 2000)) return null;
      if (!isOptionalString(body.source, 64)) return null;
      const ttlMs = clampInt(body.ttlMs, 1000, 24 * 60 * 60_000, undefined);
      if (ttlMs === null) return null;
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        directive: body.directive.trim(),
        ...(body.source !== undefined ? { source: body.source.trim() } : {}),
        ...(ttlMs !== undefined ? { ttlMs } : {}),
      };
    }

    case "steering.clear": {
      if (!hasOnlyAllowedKeys(body, STEERING_CLEAR_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
      };
    }

    case "sandbox.status": {
      if (!hasOnlyAllowedKeys(body, SANDBOX_STATUS_KEYS)) return null;
      return { action: body.action };
    }

    case "sandbox.run": {
      if (!hasOnlyAllowedKeys(body, SANDBOX_RUN_KEYS)) return null;
      if (!isNonEmptyString(body.worktreeDir, 512)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      if (!isOptionalString(body.cwd, 512)) return null;
      const projectRoot = body.projectRoot ? body.projectRoot.trim() : "";
      const cwd = body.cwd ? body.cwd.trim() : "";
      if (!projectRoot && !cwd) return null;
      const isStrCmd = isNonEmptyString(body.command, 16384);
      const isArrCmd =
        Array.isArray(body.command) &&
        body.command.length > 0 &&
        body.command.length <= 64 &&
        body.command.every((part) => isNonEmptyString(part, 4096));
      if (!isStrCmd && !isArrCmd) return null;
      if (body.readOnlyPaths !== undefined && !isStringArray(body.readOnlyPaths, 50, 512)) {
        return null;
      }
      const timeoutMs = clampInt(body.timeoutMs, 100, 120000, undefined);
      if (timeoutMs === null) return null;
      if (body.env !== undefined) {
        if (!body.env || typeof body.env !== "object" || Array.isArray(body.env)) return null;
        const envEntries = Object.entries(body.env);
        if (envEntries.length > 32) return null;
        for (const [k, v] of envEntries) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return null;
          if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") return null;
          const s = String(v);
          if (s.length > 1024 || s.includes("\0")) return null;
        }
      }
      if (body.readOnlyTestLock !== undefined && typeof body.readOnlyTestLock !== "boolean") {
        return null;
      }
      if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 128)) return null;
      if (body.challengeId !== undefined && !isNonEmptyString(body.challengeId, 256)) return null;
      if (body.approvalToken !== undefined && !isNonEmptyString(body.approvalToken, 256)) return null;
      return {
        action: body.action,
        worktreeDir: body.worktreeDir.trim(),
        projectRoot,
        cwd,
        command: isStrCmd ? body.command.trim() : body.command.map((part) => part.trim()),
        readOnlyPaths: body.readOnlyPaths ? body.readOnlyPaths.map((p) => p.trim()) : [],
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(body.env !== undefined ? { env: body.env } : {}),
        readOnlyTestLock: body.readOnlyTestLock === true,
        ...(body.sessionId ? { sessionId: body.sessionId.trim() } : {}),
        ...(body.challengeId ? { challengeId: body.challengeId.trim() } : {}),
        ...(body.approvalToken ? { approvalToken: body.approvalToken.trim() } : {}),
      };
    }

    case "build.lock.acquire": {
      if (!hasOnlyAllowedKeys(body, BUILD_LOCK_ACQUIRE_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      if (!isOptionalString(body.lockKey, 64)) return null;
      if (!isOptionalString(body.command, 256)) return null;
      const pid = clampInt(body.pid, 1, 2147483647, undefined);
      if (pid === null) return null;
      const ttlMs = clampInt(body.ttlMs, 5000, 3_600_000, undefined);
      if (ttlMs === null) return null;
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        ...(body.lockKey ? { lockKey: body.lockKey.trim() } : {}),
        ...(body.command ? { command: body.command.trim() } : {}),
        ...(pid !== undefined ? { pid } : {}),
        ...(ttlMs !== undefined ? { ttlMs } : {}),
      };
    }

    case "build.lock.release": {
      if (!hasOnlyAllowedKeys(body, BUILD_LOCK_RELEASE_KEYS)) return null;
      if (!isOptionalString(body.sessionId, 128)) return null;
      if (!isOptionalString(body.lockKey, 64)) return null;
      if (body.force !== undefined && typeof body.force !== "boolean") return null;
      return {
        action: body.action,
        ...(body.sessionId ? { sessionId: body.sessionId.trim() } : {}),
        ...(body.lockKey ? { lockKey: body.lockKey.trim() } : {}),
        ...(body.force !== undefined ? { force: body.force } : {}),
      };
    }

    case "build.lock.status": {
      if (!hasOnlyAllowedKeys(body, SETUP_STATUS_KEYS)) return null;
      return { action: body.action };
    }

    case "port.lease.acquire": {
      if (!hasOnlyAllowedKeys(body, PORT_LEASE_ACQUIRE_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      if (!isOptionalString(body.purpose, 64)) return null;
      const port = clampInt(body.port, 21000, 21999, undefined);
      if (port === null) return null;
      const pid = clampInt(body.pid, 1, 2147483647, undefined);
      if (pid === null) return null;
      const ttlMs = clampInt(body.ttlMs, 5000, 14_400_000, undefined);
      if (ttlMs === null) return null;
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        ...(port !== undefined ? { port } : {}),
        ...(body.purpose ? { purpose: body.purpose.trim() } : {}),
        ...(pid !== undefined ? { pid } : {}),
        ...(ttlMs !== undefined ? { ttlMs } : {}),
      };
    }

    case "port.lease.release": {
      if (!hasOnlyAllowedKeys(body, PORT_LEASE_RELEASE_KEYS)) return null;
      if (!isOptionalString(body.sessionId, 128)) return null;
      const port = clampInt(body.port, 21000, 21999, undefined);
      if (port === null) return null;
      if (body.force !== undefined && typeof body.force !== "boolean") return null;
      if (!body.sessionId && port === undefined) return null;
      return {
        action: body.action,
        ...(body.sessionId ? { sessionId: body.sessionId.trim() } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(body.force !== undefined ? { force: body.force } : {}),
      };
    }

    case "port.lease.list": {
      if (!hasOnlyAllowedKeys(body, SETUP_STATUS_KEYS)) return null;
      return { action: body.action };
    }

    case "worktree.ensure": {
      if (!hasOnlyAllowedKeys(body, WORKTREE_ENSURE_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      if (!isNonEmptyString(body.repoRoot, 512)) return null;
      if (!isOptionalString(body.baseBranch, 128)) return null;
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        repoRoot: body.repoRoot.trim(),
        ...(body.baseBranch ? { baseBranch: body.baseBranch.trim() } : {}),
      };
    }

    case "merge.enqueue": {
      if (!hasOnlyAllowedKeys(body, MERGE_ENQUEUE_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 128)) return null;
      if (!isNonEmptyString(body.repoRoot, 512)) return null;
      if (!isNonEmptyString(body.worktreeRoot, 512)) return null;
      if (!isNonEmptyString(body.branch, 128)) return null;
      if (!isOptionalString(body.targetBranch, 128)) return null;
      if (!isOptionalString(body.summary, 500)) return null;
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        repoRoot: body.repoRoot.trim(),
        worktreeRoot: body.worktreeRoot.trim(),
        branch: body.branch.trim(),
        targetBranch: body.targetBranch ? body.targetBranch.trim() : "main",
        ...(body.summary ? { summary: body.summary.trim() } : {}),
      };
    }

    case "merge.process": {
      if (!hasOnlyAllowedKeys(body, MERGE_PROCESS_KEYS)) return null;
      if (!isNonEmptyString(body.repoRoot, 512)) return null;
      if (body.skipVerify !== undefined && typeof body.skipVerify !== "boolean") return null;
      return {
        action: body.action,
        repoRoot: body.repoRoot.trim(),
        ...(body.skipVerify !== undefined ? { skipVerify: body.skipVerify } : {}),
      };
    }

    case "merge.list": {
      if (!hasOnlyAllowedKeys(body, MERGE_PROCESS_KEYS)) return null;
      if (body.repoRoot !== undefined && !isNonEmptyString(body.repoRoot, 512)) return null;
      return {
        action: body.action,
        ...(body.repoRoot ? { repoRoot: body.repoRoot.trim() } : {}),
      };
    }

    case "conflict.prioritize": {
      if (!hasOnlyAllowedKeys(body, CONFLICT_PRIORITIZE_KEYS)) return null;
      if (!isNonEmptyString(body.winnerSessionId, 128)) return null;
      if (!isNonEmptyString(body.loserSessionId, 128)) return null;
      if (!isOptionalString(body.filePath, 1024)) return null;
      if (!isOptionalString(body.roomId, 128)) return null;
      return {
        action: body.action,
        winnerSessionId: body.winnerSessionId.trim(),
        loserSessionId: body.loserSessionId.trim(),
        ...(body.filePath ? { filePath: body.filePath.trim() } : {}),
        ...(body.roomId ? { roomId: body.roomId.trim() } : {}),
      };
    }

    case "test.smart": {
      if (!hasOnlyAllowedKeys(body, TEST_SMART_KEYS)) return null;
      if (!isOptionalString(body.projectRoot, 512)) return null;
      if (body.files !== undefined && !isStringArray(body.files, 100, 1024)) return null;
      if (!isOptionalString(body.diffBase, 64)) return null;
      const maxTests = clampInt(body.maxTests, 1, 100, undefined);
      if (maxTests === null) return null;
      return {
        action: body.action,
        ...(body.projectRoot ? { projectRoot: body.projectRoot.trim() } : {}),
        ...(body.files ? { files: body.files.map((f) => f.trim()) } : {}),
        ...(body.diffBase ? { diffBase: body.diffBase.trim() } : {}),
        ...(maxTests !== undefined ? { maxTests } : {}),
      };
    }

    case "remote.alert.raise": {
      if (!hasOnlyAllowedKeys(body, REMOTE_ALERT_RAISE_KEYS)) return null;
      if (!isOptionalString(body.kind, 48)) return null;
      if (!isOptionalString(body.severity, 16)) return null;
      if (!isOptionalString(body.sessionId, 128)) return null;
      if (!isNonEmptyString(body.title, 200)) return null;
      if (!isOptionalString(body.body, 2000)) return null;
      if (
        body.payload !== undefined &&
        (!body.payload || typeof body.payload !== "object" || Array.isArray(body.payload))
      ) {
        return null;
      }
      return {
        action: body.action,
        ...(body.kind ? { kind: body.kind.trim() } : {}),
        ...(body.severity ? { severity: body.severity.trim() } : {}),
        ...(body.sessionId ? { sessionId: body.sessionId.trim() } : {}),
        title: body.title.trim(),
        ...(body.body ? { body: body.body.trim() } : {}),
        ...(body.payload ? { payload: body.payload } : {}),
      };
    }

    case "remote.alert.resolve": {
      if (!hasOnlyAllowedKeys(body, REMOTE_ALERT_RESOLVE_KEYS)) return null;
      const alertId = clampInt(body.alertId, 1, Number.MAX_SAFE_INTEGER, undefined);
      if (!alertId) return null;
      if (!isOptionalString(body.resolution, 120)) return null;
      return {
        action: body.action,
        alertId,
        ...(body.resolution ? { resolution: body.resolution.trim() } : {}),
      };
    }

    case "remote.alert.list": {
      if (!hasOnlyAllowedKeys(body, REMOTE_ALERT_LIST_KEYS)) return null;
      if (!isOptionalString(body.status, 16)) return null;
      const limit = clampInt(body.limit, 1, 200, undefined);
      if (limit === null) return null;
      return {
        action: body.action,
        ...(body.status ? { status: body.status.trim() } : {}),
        ...(limit !== undefined ? { limit } : {}),
      };
    }

    default:
      return null;
  }
}

const ADMIN_ONLY_ACTIONS = new Set([
  "settings.set",
  "settings.preset",
  "room.close",
  "shadow.restore",
  "audit.list",
  "audit.export",
  "room.quarantine.list",
  "room.quarantine.approve",
  "room.quarantine.mute",
  "override.approveOnce",
  "setup.status",
  "setup.toggle",
  "setup.autoAll",
  "agent.sweep",
  "steering.push",
  "steering.clear",
  "sandbox.status",
  "sandbox.run",
  "worktree.ensure",
  "merge.enqueue",
  "merge.process",
  "conflict.prioritize",
  "test.smart",
  "remote.alert.resolve",
  "remote.alert.list",
]);

function isAdminOnlyAction(parsed) {
  if (ADMIN_ONLY_ACTIONS.has(parsed.action)) {
    return true;
  }
  if ((parsed.action === "build.lock.release" || parsed.action === "port.lease.release") && parsed.force) {
    return true;
  }
  if (
    (parsed.action === "room.post" ||
      parsed.action === "room.vote" ||
      parsed.action === "room.ack" ||
      parsed.action === "room.respond" ||
      parsed.action === "handoff.create") &&
    parsed.from === "human"
  ) {
    return true;
  }
  return false;
}

function mapErrorStatusResponse(err, fallbackMessage) {
  const status = err?.statusCode || err?.status;
  if (status === 400) return jsonResponse({ error: "Invalid request" }, 400);
  if (status === 403) return jsonResponse({ error: "Forbidden" }, 403);
  if (status === 404) return jsonResponse({ error: "Resource not found" }, 404);
  if (status === 409) return jsonResponse({ error: "Conflict detected" }, 409);
  if (status === 422) return jsonResponse({ error: "Unprocessable request" }, 422);
  return jsonResponse({ error: fallbackMessage }, 500);
}

async function collectBoardConflicts(filter, agents, claims, initialConflicts) {
  if (initialConflicts !== null) {
    return initialConflicts;
  }
  const activeSessionIds = new Set(
    (Array.isArray(agents) ? agents : [])
      .filter((a) => a && a.status !== "done" && a.status !== "completed" && a.status !== "stale")
      .map((a) => a.session_id || a.sessionId)
      .filter(Boolean)
  );
  const pathsBySession = new Map();
  const claimRows = Array.isArray(claims?.claims) ? claims.claims : [];
  for (const row of claimRows) {
    const sid = row?.session_id || row?.sessionId;
    if (!sid || !activeSessionIds.has(sid)) continue;
    if (row.kind !== "planned" && row.kind !== "editing") continue;
    if (!row.path) continue;
    if (!pathsBySession.has(sid)) pathsBySession.set(sid, new Set());
    pathsBySession.get(sid).add(row.path);
  }
  if (pathsBySession.size === 0) return [];

  const aggregated = [];
  const seen = new Set();
  for (const [sessionId, pathSet] of pathsBySession.entries()) {
    const list = await checkConflicts({
      ...filter,
      sessionId,
      paths: [...pathSet],
    });
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const key = `${sessionId}::${item.otherSessionId}::${item.path}::${item.reason}`;
      if (seen.has(key)) continue;
      seen.add(key);
      aggregated.push({ sessionId, ...item });
    }
  }
  return aggregated;
}

async function runThrottledSweep(filter, projectRoot, force = false) {
  const key = projectRoot || "__all__";
  const now = Date.now();
  const cached = sweepCache.get(key);
  if (!force && cached && now - cached.ts < SWEEP_THROTTLE_MS) {
    return { orphans: cached.orphans, stale: cached.stale };
  }

  const detectOrphansFn = typeof detectOrphans === "function" ? detectOrphans : null;
  const markStaleFn = typeof markStale === "function" ? markStale : null;
  const [orphans, stale] = await Promise.all([
    detectOrphansFn ? Promise.resolve(detectOrphansFn(filter)).catch(() => null) : Promise.resolve(null),
    markStaleFn ? Promise.resolve(markStaleFn(filter)).catch(() => null) : Promise.resolve(null),
  ]);

  sweepCache.set(key, { ts: now, orphans, stale });
  const hasOrphans =
    Number(orphans?.orphanedCount || 0) > 0 ||
    (Array.isArray(orphans?.orphanedSessions) && orphans.orphanedSessions.length > 0) ||
    (Array.isArray(orphans?.orphaned) && orphans.orphaned.length > 0);
  const hasStale =
    Number(stale?.markedCount || 0) > 0 ||
    (Array.isArray(stale?.staleSessions) && stale.staleSessions.length > 0) ||
    (Array.isArray(stale?.markedStale) && stale.markedStale.length > 0);
  if (hasOrphans || hasStale) {
    emitBoardEvent({ action: "agent.sweep", projectRoot });
  }
  return { orphans, stale };
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  let projectRoot = "";
  let sinceRev = null;
  let force = false;
  let view = "";
  let steeringSessionId = "";
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    view = url.searchParams.get("view") || "";
    if (view === "steering") {
      const rawSessionId = url.searchParams.get("sessionId");
      if (!isNonEmptyString(rawSessionId, 128)) {
        return jsonResponse({ error: "Invalid request payload" }, 400);
      }
      steeringSessionId = rawSessionId.trim();
    }
    const rawRoot = url.searchParams.get("projectRoot");
    if (rawRoot !== null) {
      if (typeof rawRoot !== "string" || rawRoot.length > 512 || rawRoot.includes("\0")) {
        return jsonResponse({ error: "Invalid request payload" }, 400);
      }
      projectRoot = rawRoot.trim();
    }
    const rawSinceRev = url.searchParams.get("sinceRev");
    if (rawSinceRev !== null) {
      if (!/^\d+$/.test(rawSinceRev)) {
        return jsonResponse({ error: "Invalid request payload" }, 400);
      }
      sinceRev = Number(rawSinceRev);
    }
    const rawForce = url.searchParams.get("force");
    force = rawForce === "1" || rawForce === "true";
  } catch {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  if (view === "steering") {
    return jsonResponse(
      {
        sessionId: steeringSessionId,
        ring: getRingSnapshot(steeringSessionId),
        pendingDirectives: peekSteeringDirectives(steeringSessionId),
      },
      200
    );
  }

  const filter = projectRoot ? { projectRoot } : {};

  try {
    if (sinceRev !== null && sinceRev === getBoardRev() && !force) {
      return jsonResponse({ unchanged: true, rev: getBoardRev() }, 200);
    }

    const { orphans, stale } = await runThrottledSweep(filter, projectRoot, force);

    const listRoomsFn = typeof meetingRoom.listRooms === "function" ? meetingRoom.listRooms : null;
    const getRoomFn = typeof meetingRoom.getRoom === "function" ? meetingRoom.getRoom : null;
    const listQuarantineFn =
      typeof meetingRoom.listQuarantine === "function" ? meetingRoom.listQuarantine : null;
    const listAuditFn = typeof listAudit === "function" ? listAudit : null;

    const probeConflicts = () =>
      Promise.resolve(checkConflicts(filter)).catch((err) => {
        const status = err?.statusCode || err?.status;
        if (!filter.sessionId && status === 400) return null;
        throw err;
      });
    const [agents, claims, initialConflicts, rawRooms, events, settings, antigravityLeases, audit, buildLocks, portLeases, mergeQueue, remoteAlerts] =
      await Promise.all([
        listAgents(filter),
        getPlannedVsActual({ ...filter, activeOnly: true, eventLimit: 200, claimLimit: 100 }),
        probeConflicts(),
        listRoomsFn ? listRoomsFn(filter) : Promise.resolve([]),
        listEvents(filter),
        getBoardSettings(projectRoot),
        readAntigravityLeases(),
        listAuditFn ? Promise.resolve(listAuditFn({ ...filter, limit: 50 })).catch(() => []) : Promise.resolve([]),
        Promise.resolve(getBuildLockStatus()).catch(() => []),
        Promise.resolve(listPortLeases()).catch(() => []),
        Promise.resolve(listMergeQueue(filter)).catch(() => []),
        Promise.resolve(listRemoteAlerts({ status: "open", limit: 30 })).catch(() => []),
      ]);
    const drift =
      claims && typeof claims === "object"
        ? (({ claims: _c, events: _e, ...summary }) => summary)(claims)
        : claims;
    const conflicts = await collectBoardConflicts(filter, agents, claims, initialConflicts);
    const rooms =
      getRoomFn && Array.isArray(rawRooms)
        ? await Promise.all(
            rawRooms.map(async (room) => {
              if (!room?.id) return room;
              const detail = await getRoomFn(room.id);
              return detail ? { ...room, ...detail } : room;
            })
          )
        : rawRooms;

    let quarantineCount = 0;
    if (listQuarantineFn && Array.isArray(rawRooms)) {
      const counts = await Promise.all(
        rawRooms.map(async (room) => {
          if (!room?.id) return 0;
          try {
            const items = await listQuarantineFn(room.id);
            return Array.isArray(items)
              ? items.filter((i) => !i.quarantineStatus || i.quarantineStatus === "pending").length
              : 0;
          } catch {
            return 0;
          }
        })
      );
      quarantineCount = counts.reduce((sum, n) => sum + n, 0);
    }

    const lifecycle = {
      orphans,
      stale,
      counts: Array.isArray(agents)
        ? agents.reduce((acc, a) => {
            const st = a?.status || "unknown";
            acc[st] = (acc[st] || 0) + 1;
            return acc;
          }, {})
        : {},
    };

    return jsonResponse(
      {
        rev: getBoardRev(),
        agents,
        claims,
        drift,
        conflicts,
        rooms,
        events,
        audit,
        quarantineCount,
        lifecycle,
        settings,
        presets: listPresets(),
        antigravityLeases,
        shadowBackups: typeof listShadowBackups === "function" ? listShadowBackups() : [],
        setup: getCachedSetupStatus(),
        buildLocks,
        portLeases,
        mergeQueue,
        remoteAlerts,
      },
      200
    );
  } catch (err) {
    return mapErrorStatusResponse(err, "Failed to read native agents state");
  }
}

function runShellEvaluation(command, options = {}) {
  let evalFn = null;
  try {
    if (typeof shellGuardMod.evaluateShellCommand === "function") {
      evalFn = shellGuardMod.evaluateShellCommand;
    }
  } catch {}
  if (evalFn) {
    return evalFn(command, options);
  }
  const findings =
    typeof shellGuardMod.classifyShellCommand === "function"
      ? shellGuardMod.classifyShellCommand(command, options)
      : [];
  const list = Array.isArray(findings) ? findings : [];
  const blocked = list.filter((f) => f && f.verdict === "block");
  if (blocked.length > 0) {
    return {
      allowed: false,
      verdict: "block",
      requires2fa: blocked.some((f) => Boolean(f.requires2fa)),
      reason: blocked.map((f) => f.reason).join("; "),
      findings: list,
    };
  }
  return {
    allowed: true,
    verdict: list.length > 0 ? "warn" : "allow",
    findings: list,
  };
}

function resolveContainedBaseDir(dirPath) {
  if (!dirPath) return null;
  try {
    const resolved = path.resolve(dirPath);
    const real = fs.realpathSync(resolved);
    if (real === path.parse(real).root) return null;
    if (!fs.statSync(real).isDirectory()) return null;
    return real;
  } catch {
    return null;
  }
}

function isWithinBaseDir(baseDir, candidateDir) {
  const rel = path.relative(baseDir, candidateDir);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveValidatedWorktreeDir(worktreeDir, projectRoot, cwd) {
  const bases = [];
  if (projectRoot) {
    const realRoot = resolveContainedBaseDir(projectRoot);
    if (!realRoot) return null;
    bases.push(realRoot);
  }
  if (cwd) {
    const realCwd = resolveContainedBaseDir(cwd);
    if (!realCwd) return null;
    bases.push(realCwd);
  }
  if (bases.length === 0) return null;
  try {
    const targetCandidate = path.isAbsolute(worktreeDir)
      ? path.resolve(worktreeDir)
      : path.resolve(bases[0], worktreeDir);
    const realWorktree = fs.realpathSync(targetCandidate);
    if (!fs.statSync(realWorktree).isDirectory()) return null;
    for (const base of bases) {
      if (!isWithinBaseDir(base, realWorktree)) return null;
    }
    return realWorktree;
  } catch {
    return null;
  }
}

function formatCommandForGuard(command) {
  if (typeof command === "string") return command;
  return command
    .map((part) => (/[\s"'\\$`|;&<>(){}\n]/.test(part) ? `'${part.replace(/'/g, "'\\''")}'` : part))
    .join(" ");
}

function notifyBoardMutation(parsed) {
  emitBoardEvent({
    action: parsed.action,
    projectRoot: parsed.projectRoot || parsed.cwd || "",
    sessionId: parsed.sessionId || "",
  });
}

export async function POST(request) {
  const mediaType = (request.headers?.get?.("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (mediaType !== "application/json") {
    return jsonResponse({ error: "Unsupported Content-Type" }, 415);
  }

  let rawBody;
  try {
    rawBody = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  const parsed = parseAgentsPayload(rawBody);
  if (!parsed) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  const auth = isAdminOnlyAction(parsed)
    ? await authorizeAdminRequest(request, {
        requireWriteOrigin: true,
        dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
      })
    : await authorizeGuideReadOrHook(request, {
        dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
      });
  if (!auth.ok) return auth.response;

  try {
    switch (parsed.action) {
      case "agent.register": {
        let registerPayload = parsed;
        if (parsed.cwd && (!parsed.repoRoot || !parsed.worktreeRoot || !parsed.branch)) {
          const derived = resolveGitContext(parsed.cwd);
          if (derived) {
            registerPayload = {
              ...parsed,
              ...(!parsed.repoRoot && derived.repo_root ? { repoRoot: derived.repo_root } : {}),
              ...(!parsed.worktreeRoot && derived.worktree_root ? { worktreeRoot: derived.worktree_root } : {}),
              ...(!parsed.branch && derived.branch ? { branch: derived.branch } : {}),
            };
          }
        }
        const res = await registerAgent(registerPayload);
        notifyBoardMutation(registerPayload);
        return jsonResponse(res, 200);
      }
      case "agent.heartbeat": {
        const { action: _a, sessionId, ...patch } = parsed;
        const res = await heartbeat(sessionId, patch);
        if (res === null) {
          return jsonResponse({ error: "Resource not found" }, 404);
        }
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "agent.end": {
        const res = await endAgent(parsed.sessionId, {
          status: parsed.status,
          ...(parsed.worktreePath ? { worktreePath: parsed.worktreePath } : {}),
        });
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "agent.sweep": {
        const filter = parsed.projectRoot ? { projectRoot: parsed.projectRoot } : {};
        const result = await runThrottledSweep(filter, parsed.projectRoot, true);
        notifyBoardMutation(parsed);
        return jsonResponse({ ok: true, ...result, rev: getBoardRev() }, 200);
      }
      case "claim.add": {
        const res = await addClaims(parsed.sessionId, parsed.paths, {
          kind: parsed.kind,
          intent: parsed.intent,
          cwd: parsed.cwd,
          projectRoot: parsed.projectRoot,
          ...(parsed.scope !== undefined ? { scope: parsed.scope } : {}),
          ...(parsed.mode !== undefined ? { mode: parsed.mode } : {}),
          ...(parsed.baseHash !== undefined ? { baseHash: parsed.baseHash } : {}),
          ...(parsed.repoRoot !== undefined ? { repoRoot: parsed.repoRoot } : {}),
          ...(parsed.worktreeRoot !== undefined ? { worktreeRoot: parsed.worktreeRoot } : {}),
          ...(parsed.branch !== undefined ? { branch: parsed.branch } : {}),
          ...(parsed.leaseMinutes !== undefined ? { leaseMinutes: parsed.leaseMinutes } : {}),
        });
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "claim.release": {
        const result = await releaseClaims(
          parsed.sessionId,
          parsed.paths.length > 0 ? parsed.paths : null,
          { kind: parsed.kind }
        );
        if (parsed.readyForReview && typeof meetingRoom.createRoom === "function") {
          const recentEvents = await Promise.resolve(
            listEvents({ sessionId: parsed.sessionId, limit: 50 })
          ).catch(() => []);
          const changedFiles = Array.isArray(recentEvents)
            ? recentEvents
                .filter((e) => e && e.path && (e.sha_after || e.shaAfter))
                .map((e) => `${e.path} (${e.sha_after || e.shaAfter})`)
            : [];
          const fileSummary =
            changedFiles.length > 0
              ? changedFiles
              : parsed.paths.length > 0
                ? parsed.paths
                : ["(no hashed file events)"];
          const reviewRoom = await meetingRoom.createRoom({
            topic: parsed.roomTopic || `Review: ${parsed.sessionId}`,
            mode: "review",
            createdBy: parsed.sessionId,
            members: parsed.reviewers || [],
            projectRoot: parsed.projectRoot || parsed.cwd || "",
          });
          if (reviewRoom?.id && typeof meetingRoom.postMessage === "function") {
            await meetingRoom.postMessage({
              roomId: reviewRoom.id,
              from: parsed.sessionId,
              kind: "review",
              title: "Ready for review",
              body: `Changed files:\n${fileSummary.map((f) => `- ${f}`).join("\n")}`,
              refs: parsed.paths,
            });
          }
          notifyBoardMutation(parsed);
          return jsonResponse({ ...result, reviewRoom }, 200);
        }
        notifyBoardMutation(parsed);
        return jsonResponse(result, 200);
      }
      case "event.record": {
        const res = await recordFileEvent(parsed);
        if (
          parsed.sessionId &&
          ((parsed.taintFlag && VALID_TAINT_FLAGS.has(parsed.taintFlag)) ||
            /^(?:WebFetch|web_fetch|WebSearch|google_web_search|mcp__fetch__|mcp__exa__|mcp__tavily__)/i.test(
              String(parsed.tool || "")
            ))
        ) {
          recordSessionTaint(
            parsed.sessionId,
            parsed.taintFlag && VALID_TAINT_FLAGS.has(parsed.taintFlag)
              ? parsed.taintFlag
              : "externalWebFetch",
            { source: parsed.tool || "hook_post_tool", detail: parsed.path || "" }
          );
        }
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "conflict.check": {
        const taintContext =
          parsed.sessionId && parsed.sessionId !== "__anonymous__"
            ? getSessionTaint(parsed.sessionId)
            : null;
        const evalResult = parsed.command
          ? runShellEvaluation(parsed.command, {
              cwd: parsed.cwd || parsed.projectRoot || "",
              taintContext,
              sessionId: parsed.sessionId,
              challengeId: parsed.challengeId,
              approvalToken: parsed.approvalToken,
              readOnlyTestLock: parsed.readOnlyTestLock === true,
            })
          : null;
        const shellGuard = evalResult ? evalResult.findings : null;
        const taintBlockedFindings = Array.isArray(shellGuard)
          ? shellGuard.filter((f) => f && f.verdict === "block")
          : [];
        const isTestLockBlock = Boolean(
          evalResult &&
            evalResult.allowed === false &&
            typeof evalResult.op === "string" &&
            evalResult.op.endsWith("_test_lock")
        );
        const taintBlocked =
          taintBlockedFindings.length > 0 ||
          Boolean(evalResult && evalResult.allowed === false);
        const taintBlockReason = taintBlocked
          ? taintBlockedFindings.map((f) => f.reason).filter(Boolean).join("; ") ||
            String(evalResult?.reason || "")
          : "";
        const override = !taintBlocked ? consumeOverrideToken(parsed.sessionId) : null;
        const conflicts = await checkConflicts({
          ...parsed,
          readOnlyTestLock: undefined,
          challengeId: undefined,
          approvalToken: undefined,
        });

        const effectiveCwd = parsed.cwd || parsed.projectRoot || "";
        if (effectiveCwd && Array.isArray(parsed.paths) && parsed.paths.length > 0 && Array.isArray(conflicts)) {
          const wsProfile = getWorkspacePermissionProfile(effectiveCwd);
          if (wsProfile?.exists && wsProfile.rules.length > 0) {
            for (const targetPath of parsed.paths) {
              let resolvedTarget = targetPath;
              if (path.isAbsolute(targetPath)) {
                try {
                  resolvedTarget = fs.realpathSync(targetPath);
                } catch {
                  resolvedTarget = path.resolve(targetPath);
                }
              }
              const normRel = path.isAbsolute(resolvedTarget)
                ? path.relative(wsProfile.cwd, resolvedTarget).replace(/\\/g, "/")
                : resolvedTarget.replace(/\\/g, "/").replace(/^\.\//, "");
              if (evaluateOrderedPermissions(wsProfile.rules, [normRel]) === "deny") {
                conflicts.push({
                  path: targetPath,
                  otherSessionId: parsed.sessionId || "workspace-policy",
                  otherHarness: "workspace-policy",
                  otherTask: "",
                  reason: "workspace_permission_deny",
                  severity: "high",
                  detail: `Denied by workspace permission profile for ${wsProfile.cwd}`,
                });
              }
            }
          }
        }

        if (override) {
          if (typeof recordAudit === "function") {
            await recordAudit({
              action: "override_consumed",
              actor: parsed.sessionId,
              sessionId: parsed.sessionId,
              projectRoot: parsed.projectRoot || parsed.cwd || "",
              details: {
                token: override.token,
                reason: override.reason,
                paths: parsed.paths,
                hasCommand: Boolean(parsed.command),
              },
            });
          }
          notifyBoardMutation(parsed);
          return jsonResponse(
            {
              conflicts: [],
              suppressedConflicts: Array.isArray(conflicts) ? conflicts : [],
              overrideApplied: true,
              overrideToken: override.token,
              ...(shellGuard !== null
                ? {
                    shellGuard,
                    worktreeLevel: shellGuard.some((f) => f.worktreeLevel),
                    taintBlocked,
                  }
                : {}),
            },
            200
          );
        }

        let conflictRoom = null;
        if (Array.isArray(conflicts) && conflicts.length > 0) {
          const settings = await Promise.resolve(
            getBoardSettings(parsed.projectRoot || parsed.cwd || "")
          ).catch(() => null);
          const policy = settings?.conflict_policy || settings?.conflictPolicy;
          const autoOpen = Boolean(settings?.auto_open_on_conflict ?? settings?.autoOpenOnConflict);
          const first = conflicts[0];
          if (first?.conflictRoomId) {
            conflictRoom = { id: first.conflictRoomId, reused: true };
          } else if (
            autoOpen &&
            (policy === "warn" || policy === "block") &&
            typeof meetingRoom.createRoom === "function"
          ) {
            const members = [parsed.sessionId, first?.otherSessionId].filter(
              (m) => m && m !== "__anonymous__"
            );
            conflictRoom = await meetingRoom.createRoom({
              topic: `Conflict: ${first?.path || "worktree"}`,
              mode: "conflict-resolution",
              createdBy: parsed.sessionId,
              members,
              projectRoot: parsed.projectRoot || parsed.cwd || "",
            });
            if (conflictRoom?.id && typeof meetingRoom.postMessage === "function") {
              await meetingRoom.postMessage({
                roomId: conflictRoom.id,
                from: parsed.sessionId,
                kind: "conflict_report",
                title: `Conflict on ${first?.path || "worktree"}`,
                body: `Path: ${first?.path || ""}\nReason: ${first?.reason || "claimed"}\nOther session: ${first?.otherSessionId || ""}${first?.otherTask ? `\nOther task: ${first.otherTask}` : ""}`,
                refs: first?.path ? [first.path] : [],
                mentions: first?.otherSessionId ? [first.otherSessionId] : [],
              });
            }
          }
        }

        if ((Array.isArray(conflicts) && conflicts.length > 0) || conflictRoom) {
          notifyBoardMutation(parsed);
        }

        const scopeFenceBlocked =
          Array.isArray(conflicts) && conflicts.some((c) => c && c.reason === "scope_fence_violation");
        const workspaceBlocked =
          Array.isArray(conflicts) && conflicts.some((c) => c && c.reason === "workspace_permission_deny");
        const policyBlocked = scopeFenceBlocked || workspaceBlocked;

        if (shellGuard !== null) {
          const worktreeLevel =
            shellGuard.some((f) => f.worktreeLevel) ||
            (Array.isArray(conflicts) && conflicts.some((c) => c.reason === "worktree_destructive"));
          return jsonResponse(
            {
              conflicts,
              shellGuard,
              worktreeLevel,
              taintBlocked,
              ...(scopeFenceBlocked ? { scopeFenceBlocked: true } : {}),
              ...(workspaceBlocked ? { workspaceDenied: true } : {}),
              ...(taintBlocked || policyBlocked
                ? {
                    ...(taintBlocked ? { taintBlockReason } : {}),
                    policy: "block",
                    ...(taintBlocked && (isTestLockBlock || taintBlockReason) ? { reason: taintBlockReason } : {}),
                  }
                : {}),
              ...(conflictRoom ? { conflictRoom } : {}),
            },
            200
          );
        }
        if (policyBlocked) {
          return jsonResponse(
            {
              conflicts,
              policy: "block",
              ...(scopeFenceBlocked ? { scopeFenceBlocked: true } : {}),
              ...(workspaceBlocked ? { workspaceDenied: true } : {}),
              ...(conflictRoom ? { conflictRoom } : {}),
            },
            200
          );
        }
        if (conflictRoom) {
          return jsonResponse({ conflicts, conflictRoom }, 200);
        }
        return jsonResponse(conflicts, 200);
      }
      case "shadow.backup": {
        const res = shadowBackupFiles(parsed.paths, {
          baseDir: parsed.cwd || parsed.projectRoot || undefined,
          ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
          ...(parsed.checkpointId ? { checkpointId: parsed.checkpointId } : {}),
          ...(parsed.createdPaths ? { createdPaths: parsed.createdPaths } : {}),
        });
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "shadow.list":
        return jsonResponse(listShadowBackups(), 200);
      case "shadow.seal": {
        const res = sealShadowBackup(parsed.id, parsed.hashes, {
          baseDir: parsed.cwd || parsed.projectRoot || undefined,
        });
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "shadow.restore": {
        const res = restoreShadowBackup(parsed.id, {
          ...(parsed.onlyPaths ? { onlyPaths: parsed.onlyPaths } : {}),
          ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
          ...(parsed.dryRun !== undefined ? { dryRun: parsed.dryRun } : {}),
          ...(parsed.force !== undefined ? { force: parsed.force } : {}),
          ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
          ...(parsed.projectRoot ? { projectRoot: parsed.projectRoot } : {}),
        });
        if (typeof recordAudit === "function") {
          await recordAudit({
            action: "shadow_restore",
            actor: "human",
            details: {
              id: parsed.id,
              onlyPaths: parsed.onlyPaths || null,
              sessionId: parsed.sessionId || null,
              dryRun: Boolean(parsed.dryRun),
              force: Boolean(parsed.force),
            },
          });
        }
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "audit.list":
        return jsonResponse(
          await listAudit({
            action: parsed.auditAction,
            sessionId: parsed.sessionId,
            projectRoot: parsed.projectRoot,
            since: parsed.since,
            limit: parsed.limit,
          }),
          200
        );
      case "audit.export":
        return jsonResponse(
          await exportAudit({
            action: parsed.auditAction,
            sessionId: parsed.sessionId,
            projectRoot: parsed.projectRoot,
            since: parsed.since,
            limit: parsed.limit,
          }),
          200
        );
      case "settings.set": {
        const { action: _a, projectRoot, ...patch } = parsed;
        const res = await setBoardSettings(projectRoot, patch);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "settings.preset": {
        const patch =
          parsed.importJson !== undefined
            ? importSettingsJson(parsed.importJson)
            : { preset: parsed.preset, ...(parsed.overrides || {}) };
        const res = await setBoardSettings(parsed.projectRoot, patch);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "room.create": {
        const res = await meetingRoom.createRoom(parsed);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "room.join": {
        const res = await meetingRoom.joinRoom(parsed.roomId, parsed.sessionId, { role: parsed.role });
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "room.post": {
        const res = await meetingRoom.postMessage(parsed);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "room.read": {
        const result = await meetingRoom.readUnread(parsed);
        if (
          parsed.markAsRead &&
          parsed.roomId &&
          result &&
          typeof result.lastMessageId === "number" &&
          typeof meetingRoom.markRead === "function"
        ) {
          await meetingRoom.markRead(parsed.roomId, parsed.sessionId, result.lastMessageId);
        }
        return jsonResponse(result, 200);
      }
      case "room.ack": {
        const res = await meetingRoom.recordReceipt(
          parsed.roomId,
          parsed.messageId,
          parsed.sessionId,
          "acknowledged"
        );
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "room.respond": {
        const msg = await meetingRoom.postMessage({
          roomId: parsed.roomId,
          from: parsed.from,
          kind: parsed.kind,
          title: parsed.title,
          body: parsed.body,
          tldr: parsed.tldr,
          refs: parsed.refs,
          mentions: parsed.mentions,
          replyToId: parsed.messageId,
        });
        const receipt = await meetingRoom.recordReceipt(
          parsed.roomId,
          parsed.messageId,
          parsed.sessionId,
          "responded"
        );
        notifyBoardMutation(parsed);
        return jsonResponse({ message: msg, receipt }, 200);
      }
      case "room.quarantine.list":
        return jsonResponse(await meetingRoom.listQuarantine(parsed.roomId), 200);
      case "room.quarantine.approve": {
        const res = await meetingRoom.approveQuarantined(parsed.roomId, parsed.messageId, {
          approvedBy: parsed.approvedBy,
        });
        if (typeof recordAudit === "function") {
          await recordAudit({
            action: "quarantine_approve",
            actor: parsed.approvedBy,
            details: { roomId: parsed.roomId, messageId: parsed.messageId },
          });
        }
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "room.quarantine.mute": {
        const res = await meetingRoom.muteSender(parsed.roomId, parsed.memberId, {
          muted: parsed.muted,
        });
        if (typeof recordAudit === "function") {
          await recordAudit({
            action: "quarantine_mute",
            actor: "human",
            sessionId: parsed.memberId,
            details: { roomId: parsed.roomId, muted: parsed.muted },
          });
        }
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "handoff.create": {
        let handoffPayload = parsed;
        if (!parsed.roomId) {
          const room = await meetingRoom.createRoom({
            topic: `Shift handoff: ${parsed.from}`,
            mode: "handoff",
            createdBy: parsed.from,
            ...(parsed.projectRoot ? { projectRoot: parsed.projectRoot } : {}),
            members: [parsed.from],
          });
          handoffPayload = { ...parsed, roomId: room.id };
        }
        const res = await meetingRoom.createHandoff(handoffPayload);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "handoff.accept": {
        const res = await meetingRoom.acceptHandoff(parsed);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "override.approveOnce": {
        const now = Date.now();
        const expiresAt = now + OVERRIDE_TTL_MS;
        const token = crypto.randomBytes(12).toString("hex");
        overrideTokens.set(parsed.sessionId, {
          token,
          sessionId: parsed.sessionId,
          reason: parsed.reason,
          projectRoot: parsed.projectRoot,
          createdAt: now,
          expiresAt,
        });
        if (typeof recordAudit === "function") {
          await recordAudit({
            action: "override_approve_once",
            actor: "human",
            sessionId: parsed.sessionId,
            projectRoot: parsed.projectRoot,
            details: { token, reason: parsed.reason, expiresAt },
          });
        }
        notifyBoardMutation(parsed);
        return jsonResponse(
          {
            ok: true,
            sessionId: parsed.sessionId,
            token,
            expiresAt,
            ttlSeconds: Math.trunc(OVERRIDE_TTL_MS / 1000),
          },
          200
        );
      }
      case "room.vote": {
        const res = await meetingRoom.vote(parsed);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "room.close": {
        const res = await meetingRoom.closeRoom(parsed);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "setup.status": {
        invalidateSetupCache();
        return jsonResponse(getCachedSetupStatus(), 200);
      }
      case "setup.toggle": {
        const res = toggleSetupComponent(parsed.component, parsed.enabled);
        invalidateSetupCache();
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "setup.autoAll": {
        const res = runAutoSetupAll({ preferRust: parsed.preferRust });
        invalidateSetupCache();
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "steering.push": {
        const result = enqueueSteeringDirective(parsed.sessionId, parsed.directive, {
          ...(parsed.source !== undefined ? { source: parsed.source } : {}),
          ...(parsed.ttlMs !== undefined ? { ttlMs: parsed.ttlMs } : {}),
        });
        return jsonResponse({ ok: true, ...result }, 200);
      }
      case "steering.clear": {
        const result = clearSteeringSession(parsed.sessionId);
        return jsonResponse({ ok: true, ...result }, 200);
      }
      case "sandbox.status": {
        return jsonResponse({ ok: true, available: isBwrapAvailable() }, 200);
      }
      case "sandbox.run": {
        const validatedWorktree = resolveValidatedWorktreeDir(
          parsed.worktreeDir,
          parsed.projectRoot,
          parsed.cwd
        );
        if (!validatedWorktree) {
          return jsonResponse({ error: "Invalid worktreeDir outside projectRoot/cwd" }, 400);
        }
        const taintContext =
          parsed.sessionId && parsed.sessionId !== "__anonymous__"
            ? getSessionTaint(parsed.sessionId)
            : null;
        const guardCommand = formatCommandForGuard(parsed.command);
        const evalResult = runShellEvaluation(guardCommand, {
          cwd: validatedWorktree,
          taintContext,
          sessionId: parsed.sessionId,
          challengeId: parsed.challengeId,
          approvalToken: parsed.approvalToken,
          readOnlyTestLock: parsed.readOnlyTestLock,
        });
        if (evalResult.allowed === false) {
          return jsonResponse(
            {
              ok: false,
              blocked: true,
              taintBlocked: true,
              policy: "block",
              reason: evalResult.reason || "Blocked by shellGuard",
              shellGuard: evalResult.findings,
            },
            403
          );
        }
        const result = await runInBwrapSandbox({
          worktreeDir: validatedWorktree,
          readOnlyPaths: parsed.readOnlyPaths,
          allowNet: false,
          command: parsed.command,
          ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
          ...(parsed.env !== undefined ? { env: parsed.env } : {}),
        });
        return jsonResponse(
          { ok: result.ok, blocked: false, ...result },
          result.error === "bwrap_unavailable" ? 503 : 200
        );
      }
      case "build.lock.acquire": {
        const res = await acquireBuildLock(parsed);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "build.lock.release": {
        const res = await releaseBuildLock(parsed);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "build.lock.status":
        return jsonResponse({ locks: await getBuildLockStatus() }, 200);
      case "port.lease.acquire": {
        const res = await acquirePortLease(parsed);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "port.lease.release": {
        const res = await releasePortLease(parsed);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "port.lease.list":
        return jsonResponse({ leases: await listPortLeases() }, 200);
      case "worktree.ensure": {
        const res = await ensureAgentWorktree(parsed);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "merge.enqueue": {
        const res = await enqueueMerge(parsed);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "merge.process": {
        const res = await processMergeQueue(parsed);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "merge.list":
        return jsonResponse({ queue: await listMergeQueue(parsed) }, 200);
      case "conflict.prioritize": {
        const res = await prioritizeConflict(parsed);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "test.smart": {
        const res = selectAffectedTests({
          repoRoot: parsed.projectRoot || process.cwd(),
          files: parsed.files || null,
          diffBase: parsed.diffBase || "HEAD",
          maxTests: parsed.maxTests || 25,
        });
        return jsonResponse(res, 200);
      }
      case "remote.alert.raise": {
        const res = await raiseRemoteAlert(parsed);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "remote.alert.resolve": {
        const res = await resolveRemoteAlert(parsed.alertId, parsed.resolution);
        notifyBoardMutation(parsed);
        return jsonResponse(res, 200);
      }
      case "remote.alert.list":
        return jsonResponse({ alerts: await listRemoteAlerts(parsed) }, 200);
      default:
        return jsonResponse({ error: "Invalid request payload" }, 400);
    }
  } catch (err) {
    return mapErrorStatusResponse(err, "Failed to process native agents request");
  }
}
