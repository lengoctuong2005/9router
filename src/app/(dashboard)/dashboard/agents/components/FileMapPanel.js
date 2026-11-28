"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Badge, Button, Card } from "@/shared/components";
import { cn } from "@/shared/utils/cn";
import {
  CLAIM_MODE_META,
  CLAIM_SCOPE_META,
  CONFLICT_REASON_META,
  getHarnessLabel,
  projectLabel,
  shortPath,
} from "./boardUtils";

const CLAIM_PRIORITY = { editing: 4, planned: 3, done: 2, released: 1 };

function resolveFileStatusBadge(entry, untouchedSet) {
  if (entry.claimKind === "editing") {
    return { label: "Editing", variant: "primary", icon: "edit" };
  }
  if (entry.claimKind === "planned") {
    if (untouchedSet.has(entry.path) && !entry.hasActual) {
      return { label: "Planned (untouched)", variant: "info", icon: "checklist" };
    }
    return { label: "Planned", variant: "info", icon: "checklist" };
  }
  if (entry.claimKind === "done") {
    return { label: "Done", variant: "success", icon: "check_circle" };
  }
  if (entry.hasActual) {
    return { label: "Unplanned edit", variant: "warning", icon: "edit_off" };
  }
  return { label: "Released", variant: "default", icon: "check" };
}

export default function FileMapPanel({ agents, claims, conflicts, events, onAction }) {
  const [approvingKey, setApprovingKey] = useState("");
  const [actionFeedback, setActionFeedback] = useState(null);

  const agentBySession = new Map();
  const knownRoots = new Set();
  for (const agent of agents || []) {
    const sid = agent.session_id || agent.sessionId;
    if (sid) agentBySession.set(sid, agent);
    if (agent.project_root) knownRoots.add(agent.project_root);
  }
  const sortedRoots = [...knownRoots].sort((a, b) => b.length - a.length);

  const resolveProjectRoot = (sessionId, filePath, explicitRoot) => {
    if (explicitRoot) return explicitRoot;
    const agent = agentBySession.get(sessionId);
    if (agent?.project_root) return agent.project_root;
    for (const root of sortedRoots) {
      if (filePath.startsWith(root)) return root;
    }
    return "";
  };

  const untouchedSet = new Set(claims?.untouchedPlanned || []);
  const conflictsByPath = new Map();
  for (const c of conflicts || []) {
    if (!c?.path) continue;
    if (!conflictsByPath.has(c.path)) conflictsByPath.set(c.path, []);
    conflictsByPath.get(c.path).push(c);
  }

  const projectGroups = new Map();
  const ensureFileEntry = (projectRoot, filePath) => {
    const groupKey = projectRoot || "";
    if (!projectGroups.has(groupKey)) {
      projectGroups.set(groupKey, new Map());
    }
    const fileMap = projectGroups.get(groupKey);
    if (!fileMap.has(filePath)) {
      fileMap.set(filePath, {
        path: filePath,
        claimKind: null,
        hasActual: false,
        claims: [],
        lastOp: null,
      });
    }
    return fileMap.get(filePath);
  };

  for (const row of claims?.claims || []) {
    if (!row?.path) continue;
    const sid = row.session_id || row.sessionId || "";
    const root = resolveProjectRoot(sid, row.path, row.worktree_root || "");
    const entry = ensureFileEntry(root, row.path);
    const currentPriority = CLAIM_PRIORITY[entry.claimKind] || 0;
    const nextPriority = CLAIM_PRIORITY[row.kind] || 0;
    if (nextPriority > currentPriority) {
      entry.claimKind = row.kind;
    }
    entry.claims.push({
      sessionId: sid,
      harness: agentBySession.get(sid)?.harness || "other",
      kind: row.kind,
      scope: row.scope || "file",
      mode: row.mode || "exclusive",
      advisory: Boolean(row.advisory),
      intent: row.intent || "",
    });
  }

  const eventSource = (claims?.events && claims.events.length > 0) ? claims.events : events;
  for (const ev of eventSource || []) {
    if (!ev?.path) continue;
    const sid = ev.session_id || ev.sessionId || "";
    const root = resolveProjectRoot(sid, ev.path, ev.project_root || ev.worktree_root || "");
    const entry = ensureFileEntry(root, ev.path);
    entry.hasActual = true;
    entry.lastOp = ev.op || entry.lastOp;
  }

  const groups = [...projectGroups.entries()].map(([root, fileMap]) => {
    const files = [...fileMap.values()].sort((a, b) => {
      const aConf = (conflictsByPath.get(a.path) || []).length > 0 ? 1 : 0;
      const bConf = (conflictsByPath.get(b.path) || []).length > 0 ? 1 : 0;
      if (aConf !== bConf) return bConf - aConf;
      return a.path.localeCompare(b.path);
    });
    return { root, files };
  });

  const totalFiles = groups.reduce((acc, g) => acc + g.files.length, 0);

  const handleApproveOnce = async (conflict, filePath, projectRoot, conflictKey) => {
    if (!onAction || approvingKey) return;
    setApprovingKey(conflictKey);
    setActionFeedback(null);
    const res = await onAction({
      action: "override.approveOnce",
      sessionId: conflict.sessionId || conflict.otherSessionId || "",
      ...(projectRoot ? { projectRoot } : {}),
      reason: conflict.reason || "manual_approve_once",
    });
    setApprovingKey("");
    if (res.ok) {
      setActionFeedback({ type: "success", text: `One-time override approved for ${shortPath(filePath, projectRoot)}.` });
    } else {
      setActionFeedback({ type: "error", text: res.error || "Failed to approve override." });
    }
  };

  return (
    <Card
      title="File Map"
      subtitle={`${totalFiles} tracked ${totalFiles === 1 ? "file" : "files"} across ${groups.length} ${groups.length === 1 ? "project" : "projects"}`}
      icon="folder_open"
      padding="md"
    >
      {actionFeedback && (
        <div
          role={actionFeedback.type === "error" ? "alert" : "status"}
          className={cn(
            "mb-3 px-3 py-2 rounded-[10px] border text-xs flex items-center justify-between gap-2",
            actionFeedback.type === "error"
              ? "border-red-500/40 bg-red-500/10 text-red-500"
              : "border-green-500/40 bg-green-500/10 text-green-600 dark:text-green-400"
          )}
        >
          <span>{actionFeedback.text}</span>
          <button
            type="button"
            onClick={() => setActionFeedback(null)}
            className="text-xs underline cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {groups.length === 0 ? (
        <div className="py-8 text-center text-sm text-text-muted">
          No planned claims or file edits recorded yet.
        </div>
      ) : (
        <div className="space-y-4">
          {groups.map((group) => (
            <div key={group.root || "__unscoped__"} className="space-y-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="material-symbols-outlined text-[16px] text-text-muted">
                    folder
                  </span>
                  <span className="text-xs font-semibold text-text-main truncate">
                    {projectLabel(group.root)}
                  </span>
                  {group.root && (
                    <span className="text-[11px] font-mono text-text-muted truncate max-w-[360px]" title={group.root}>
                      {group.root}
                    </span>
                  )}
                </div>
                <Badge variant="default" size="sm">
                  {group.files.length} {group.files.length === 1 ? "file" : "files"}
                </Badge>
              </div>

              <div className="space-y-1.5">
                {group.files.map((entry) => {
                  const fileConflicts = conflictsByPath.get(entry.path) || [];
                  const hasConflict = fileConflicts.length > 0;
                  const hasHighConflict = fileConflicts.some((c) => c.severity === "high" || c.blocked);
                  const statusBadge = resolveFileStatusBadge(entry, untouchedSet);

                  return (
                    <div
                      key={entry.path}
                      className={cn(
                        "flex flex-col lg:flex-row lg:items-center justify-between gap-2 px-3 py-2.5 rounded-[10px] border transition-colors",
                        hasConflict
                          ? hasHighConflict
                            ? "border-red-500/40 bg-red-500/5"
                            : "border-amber-500/40 bg-amber-500/5"
                          : "border-border-subtle bg-bg"
                      )}
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <code
                            className="text-xs font-mono text-text-main break-all"
                            title={entry.path}
                          >
                            {shortPath(entry.path, group.root)}
                          </code>
                          <Badge variant={statusBadge.variant} size="sm" icon={statusBadge.icon}>
                            {statusBadge.label}
                          </Badge>
                          {entry.hasActual && entry.claimKind && entry.claimKind !== "done" && (
                            <Badge variant="default" size="sm" icon="edit_note">
                              Actual edit{entry.lastOp ? `: ${entry.lastOp}` : ""}
                            </Badge>
                          )}
                        </div>

                        {entry.claims.length > 0 && (
                          <div className="flex items-center gap-2 flex-wrap text-[11px] text-text-muted">
                            {entry.claims.map((c, idx) => {
                              const scopeMeta = CLAIM_SCOPE_META[c.scope] || CLAIM_SCOPE_META.file;
                              const modeMeta = CLAIM_MODE_META[c.mode] || CLAIM_MODE_META.exclusive;
                              return (
                                <span key={`${c.sessionId}-${idx}`} className="inline-flex items-center gap-1.5 flex-wrap">
                                  <span className="font-medium text-text-main">
                                    {getHarnessLabel(c.harness)}
                                  </span>
                                  <span className="font-mono">({c.sessionId.slice(0, 12)})</span>
                                  <Badge variant={scopeMeta.variant} size="sm" icon={scopeMeta.icon}>
                                    {scopeMeta.label}
                                  </Badge>
                                  <Badge variant={modeMeta.variant} size="sm" icon={modeMeta.icon}>
                                    {modeMeta.label}
                                  </Badge>
                                  {c.advisory && (
                                    <Badge variant="warning" size="sm">
                                      advisory
                                    </Badge>
                                  )}
                                  {c.intent && <span>· {c.intent}</span>}
                                </span>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      {hasConflict && (
                        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                          {fileConflicts.map((conflict, idx) => {
                            const meta = CONFLICT_REASON_META[conflict.reason] || {
                              label: conflict.reason || "Conflict",
                              variant: "error",
                              icon: "warning",
                            };
                            const cKey = `${entry.path}-${conflict.otherSessionId || idx}-${conflict.reason || idx}`;
                            const isBlocked = conflict.severity === "high" || conflict.blocked || conflict.policy === "block";
                            return (
                              <div key={cKey} className="inline-flex items-center gap-1.5 flex-wrap">
                                <Badge
                                  variant={meta.variant}
                                  size="sm"
                                  icon={meta.icon}
                                >
                                  {meta.label} ({getHarnessLabel(conflict.otherHarness)})
                                </Badge>
                                {isBlocked && onAction && (
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="xs"
                                    icon="verified_user"
                                    loading={approvingKey === cKey}
                                    disabled={Boolean(approvingKey)}
                                    onClick={() => handleApproveOnce(conflict, entry.path, group.root, cKey)}
                                  >
                                    Approve Once
                                  </Button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

FileMapPanel.propTypes = {
  agents: PropTypes.array.isRequired,
  claims: PropTypes.object,
  conflicts: PropTypes.array.isRequired,
  events: PropTypes.array.isRequired,
  onAction: PropTypes.func,
};
