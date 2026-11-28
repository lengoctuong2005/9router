"use client";

import PropTypes from "prop-types";
import { Badge, Card } from "@/shared/components";
import {
  formatRelativeTime,
  getHarnessLabel,
  projectLabel,
  STATUS_META,
} from "./boardUtils";

export default function AgentsTable({ agents, claims, events, antigravityLeases, now }) {
  const claimCountsBySession = new Map();
  for (const row of claims?.claims || []) {
    const sid = row?.session_id || row?.sessionId;
    if (!sid) continue;
    if (row.kind === "planned" || row.kind === "editing") {
      if (!claimCountsBySession.has(sid)) claimCountsBySession.set(sid, new Set());
      if (row.path) claimCountsBySession.get(sid).add(row.path);
    }
  }

  const actualCountsBySession = new Map();
  const eventSource = (claims?.events && claims.events.length > 0) ? claims.events : events;
  for (const ev of eventSource || []) {
    const sid = ev?.session_id || ev?.sessionId;
    if (!sid || !ev?.path) continue;
    if (!actualCountsBySession.has(sid)) actualCountsBySession.set(sid, new Set());
    actualCountsBySession.get(sid).add(ev.path);
  }

  const leases = antigravityLeases?.leases || [];

  return (
    <Card
      title="Live Agents"
      subtitle={`${agents.length} registered ${agents.length === 1 ? "session" : "sessions"}`}
      icon="smart_toy"
      padding="md"
    >
      {agents.length === 0 ? (
        <div className="py-8 text-center text-sm text-text-muted">
          No active or recent agent sessions reported yet.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-border-subtle text-xs text-text-muted uppercase tracking-wider">
                <th scope="col" className="py-2.5 pr-4 font-semibold">Harness</th>
                <th scope="col" className="py-2.5 pr-4 font-semibold">Task</th>
                <th scope="col" className="py-2.5 pr-4 font-semibold">Project / CWD</th>
                <th scope="col" className="py-2.5 pr-4 font-semibold">Branch / Worktree</th>
                <th scope="col" className="py-2.5 pr-4 font-semibold">Status</th>
                <th scope="col" className="py-2.5 pr-4 font-semibold">Heartbeat</th>
                <th scope="col" className="py-2.5 font-semibold text-right">Planned / Actual</th>
              </tr>
            </thead>
            <tbody>
              {agents.map((agent) => {
                const sid = agent.session_id || agent.sessionId || "unknown";
                const statusInfo = STATUS_META[agent.status] || STATUS_META.active;
                const plannedCount = Array.isArray(agent.claims)
                  ? agent.claims.length
                  : (claimCountsBySession.get(sid)?.size || 0);
                const actualCount = actualCountsBySession.get(sid)?.size || 0;
                const projectText = agent.project_root || agent.cwd || "";
                const worktreeText = agent.worktree_root || agent.repo_root || "";
                const branchText = agent.branch || "";

                return (
                  <tr
                    key={sid}
                    className="border-b border-border-subtle last:border-b-0 hover:bg-surface-2/50 transition-colors"
                  >
                    <td className="py-3 pr-4 align-top">
                      <div className="flex flex-col gap-0.5 min-w-0">
                        <span className="font-medium text-text-main">
                          {getHarnessLabel(agent.harness)}
                        </span>
                        <span className="text-[11px] font-mono text-text-muted truncate max-w-[150px]" title={sid}>
                          {sid}
                        </span>
                        {agent.model && (
                          <span className="text-[11px] text-text-muted truncate max-w-[150px]" title={agent.model}>
                            {agent.model}
                          </span>
                        )}
                        {Number.isFinite(Number(agent.pid)) && Number(agent.pid) > 0 && (
                          <span className="text-[11px] font-mono text-text-muted">
                            pid {agent.pid}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 pr-4 align-top max-w-[220px]">
                      <p className="text-text-main break-words">
                        {agent.task || <span className="text-text-muted italic">No task reported</span>}
                      </p>
                      {agent.parent_session_id && (
                        <span className="text-[11px] text-text-muted font-mono">
                          parent: {agent.parent_session_id}
                        </span>
                      )}
                    </td>
                    <td className="py-3 pr-4 align-top max-w-[200px]">
                      <div className="flex flex-col gap-0.5 min-w-0">
                        <span className="text-xs font-medium text-text-main truncate" title={projectText}>
                          {projectLabel(agent.project_root || agent.cwd)}
                        </span>
                        {projectText && (
                          <span className="text-[11px] font-mono text-text-muted truncate" title={projectText}>
                            {projectText}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 pr-4 align-top max-w-[200px]">
                      <div className="flex flex-col gap-1 min-w-0">
                        {branchText ? (
                          <Badge variant="default" size="sm" icon="commit">
                            <span className="truncate max-w-[140px]" title={branchText}>
                              {branchText}
                            </span>
                          </Badge>
                        ) : (
                          <span className="text-xs text-text-muted">—</span>
                        )}
                        {worktreeText && (
                          <span className="text-[11px] font-mono text-text-muted truncate" title={worktreeText}>
                            {projectLabel(worktreeText)}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 pr-4 align-top whitespace-nowrap">
                      <Badge variant={statusInfo.variant} size="sm" icon={statusInfo.icon}>
                        {statusInfo.label}
                      </Badge>
                    </td>
                    <td className="py-3 pr-4 align-top whitespace-nowrap text-xs text-text-muted">
                      {formatRelativeTime(agent.last_heartbeat, now)}
                    </td>
                    <td className="py-3 align-top text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <Badge variant="info" size="sm" icon="checklist">
                          {plannedCount} planned
                        </Badge>
                        <Badge variant={actualCount > plannedCount ? "warning" : "default"} size="sm" icon="edit_note">
                          {actualCount} actual
                        </Badge>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {leases.length > 0 && (
        <div className="mt-4 pt-4 border-t border-border-subtle">
          <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-[16px] text-text-muted">lock_clock</span>
              <span className="text-xs font-semibold text-text-main">
                Antigravity Resource Leases (read-only)
              </span>
            </div>
            <Badge variant="default" size="sm">
              {leases.length} {leases.length === 1 ? "lease" : "leases"}
            </Badge>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {leases.map((lease, idx) => (
              <div
                key={`${lease.resourceId}-${lease.holderAgentId}-${idx}`}
                className="flex items-center justify-between gap-2 px-3 py-2 rounded-[10px] bg-bg border border-border-subtle text-xs"
              >
                <div className="min-w-0">
                  <div className="font-mono text-text-main truncate" title={lease.resourceId}>
                    {lease.resourceId}
                  </div>
                  <div className="text-[11px] text-text-muted truncate">
                    holder: {lease.holderAgentId}
                  </div>
                </div>
                <Badge variant="info" size="sm">
                  P{lease.priorityTier}
                </Badge>
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

AgentsTable.propTypes = {
  agents: PropTypes.array.isRequired,
  claims: PropTypes.object,
  events: PropTypes.array,
  antigravityLeases: PropTypes.object,
  now: PropTypes.number.isRequired,
};
