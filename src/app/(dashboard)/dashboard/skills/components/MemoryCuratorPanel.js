"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge, Card, ConfirmModal, Skeleton } from "@/shared/components";

const LIFECYCLE_FILTERS = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "stale", label: "Stale" },
  { id: "archived", label: "Archived" },
  { id: "quarantined", label: "Quarantined" },
];

function formatNum(val) {
  return Number(val || 0).toLocaleString();
}

function lifecycleBadgeVariant(lifecycle) {
  if (lifecycle === "active") return "success";
  if (lifecycle === "stale") return "warning";
  if (lifecycle === "quarantined") return "error";
  return "default";
}

export default function MemoryCuratorPanel({ refreshNonce = 0, onBanner, onOverviewUpdate }) {
  const [statusFilter, setStatusFilter] = useState("all");
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(true);
  const [mutatingKey, setMutatingKey] = useState("");
  const [archiveTarget, setArchiveTarget] = useState(null);
  const [data, setData] = useState({
    counts: { total: 0, active: 0, stale: 0, archived: 0, quarantined: 0, pinned: 0 },
    thresholds: { staleDays: 14, archiveDays: 30 },
    items: [],
    ledger: [],
    ledgerTotal: 0,
    pendingMemory: { count: 0, proposals: [] },
    boundedMemory: null,
  });

  const fetchCurator = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        tab: "curator",
        status: statusFilter,
        q,
      });
      const res = await fetch(`/api/native-knowledge?${params.toString()}`, { cache: "no-store" });
      const json = await res.json();
      if (!res.ok) {
        onBanner?.({ type: "error", text: json.error || "Failed to load curator state" });
      } else {
        setData(json);
      }
    } catch {
      onBanner?.({ type: "error", text: "Network error loading curator state" });
    } finally {
      setLoading(false);
    }
  }, [statusFilter, q, onBanner]);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) fetchCurator();
    });
    return () => {
      cancelled = true;
    };
  }, [fetchCurator, refreshNonce]);

  const runCuratorPost = useCallback(
    async (payload, successMsg) => {
      const key = `${payload.action}:${payload.assetId || payload.opId || payload.proposalId || ""}`;
      setMutatingKey(key);
      try {
        const res = await fetch("/api/native-knowledge", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const json = await res.json();
        if (!res.ok) {
          onBanner?.({ type: "error", text: json.error || "Curator operation failed" });
          return false;
        }
        if (json.overview) {
          onOverviewUpdate?.(json.overview);
        }
        if (successMsg) {
          onBanner?.({ type: "success", text: successMsg });
        }
        await fetchCurator();
        return true;
      } catch {
        onBanner?.({ type: "error", text: "Network error executing curator action" });
        return false;
      } finally {
        setMutatingKey("");
      }
    },
    [fetchCurator, onBanner, onOverviewUpdate]
  );

  const handleConfirmArchive = async () => {
    if (!archiveTarget) return;
    const srcPath = archiveTarget.path || archiveTarget.sourcePath || "";
    const ok = await runCuratorPost(
      {
        action: "curator.archive",
        assetId: archiveTarget.id,
        srcPath,
        reason: archiveTarget.lifecycle === "stale" ? "stale" : "manual",
        dryRun: false,
      },
      `Archived "${archiveTarget.name || archiveTarget.id}"`
    );
    if (ok) {
      setArchiveTarget(null);
    }
  };

  const handleApprove = (item) => {
    runCuratorPost(
      { action: "curator.approve", assetId: item.id },
      `Approved "${item.name || item.id}"`
    );
  };

  const handleRollback = (entry) => {
    runCuratorPost(
      { action: "curator.rollback", opId: entry.opId },
      `Rolled back operation ${entry.opId}`
    );
  };

  const handleApproveMemory = (proposal) => {
    runCuratorPost(
      { action: "memory.approvePending", proposalId: proposal.id },
      `Approved memory write to ${proposal.target}`
    );
  };

  const handleRejectMemory = (proposal) => {
    runCuratorPost(
      { action: "memory.rejectPending", proposalId: proposal.id },
      `Rejected memory proposal for ${proposal.target}`
    );
  };

  const rolledBackOpIds = useMemo(() => {
    const ids = new Set();
    for (const entry of data.ledger || []) {
      if (entry.action === "rollback" && entry.targetOpId) {
        ids.add(entry.targetOpId);
      }
    }
    return ids;
  }, [data.ledger]);

  const counts = data.counts || {};
  const items = Array.isArray(data.items) ? data.items : [];
  const ledger = Array.isArray(data.ledger) ? [...data.ledger].reverse() : [];
  const proposals = Array.isArray(data.pendingMemory?.proposals) ? data.pendingMemory.proposals : [];
  const boundedFiles = data.boundedMemory?.files || null;

  return (
    <div className="space-y-4 min-w-0">
      <Card padding="sm" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            {LIFECYCLE_FILTERS.map((f) => {
              const active = statusFilter === f.id;
              const countVal = f.id === "all" ? counts.total : counts[f.id];
              return (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setStatusFilter(f.id)}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                    active
                      ? "bg-primary text-white"
                      : "border border-border-subtle bg-bg text-text-muted hover:text-text-main hover:bg-surface-2"
                  }`}
                >
                  <span>{f.label}</span>
                  <span className="text-[10px] font-mono tabular-nums opacity-85">
                    {formatNum(countVal)}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="relative min-w-0 flex-1 basis-52 max-w-sm">
            <span className="material-symbols-outlined text-[16px] text-text-muted absolute left-3 top-1/2 -translate-y-1/2">
              search
            </span>
            <input
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Filter curator assets..."
              aria-label="Filter curator assets"
              className="w-full min-w-0 pl-9 pr-3 py-1.5 rounded-lg bg-bg border border-border-subtle text-xs text-text-main focus:outline-none focus:border-primary"
            />
          </div>
        </div>
      </Card>

      <Card padding="none" className="overflow-hidden">
        <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2 flex-wrap min-w-0">
          <span className="text-sm font-semibold text-text-main">Curator Lifecycle Assets</span>
          <span className="text-xs font-mono text-text-muted tabular-nums">
            stale &ge; {data.thresholds?.staleDays ?? 14}d · archive &ge; {data.thresholds?.archiveDays ?? 30}d
          </span>
        </div>

        {loading ? (
          <div className="p-4 space-y-2.5">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : items.length === 0 ? (
          <div className="p-8 text-center text-xs text-text-muted">
            No curator assets match this filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-border-subtle bg-surface-2/60 text-text-muted">
                  <th className="py-2.5 px-4 font-medium">Asset</th>
                  <th className="py-2.5 px-4 font-medium">Lifecycle</th>
                  <th className="py-2.5 px-4 font-medium">Category</th>
                  <th className="py-2.5 px-4 font-medium">Age</th>
                  <th className="py-2.5 px-4 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {items.map((item) => {
                  const srcPath = item.path || item.sourcePath || "";
                  const approveKey = `curator.approve:${item.id}`;
                  const archiveKey = `curator.archive:${item.id}`;
                  const ageText =
                    typeof item.ageDays === "number" ? `${Math.round(item.ageDays)}d` : "-";
                  return (
                    <tr key={item.id} className="hover:bg-surface-2/40">
                      <td className="py-2.5 px-4 min-w-0">
                        <div className="font-mono font-medium text-text-main break-words">
                          {item.name || item.id}
                        </div>
                        {item.quarantineReason && (
                          <div className="text-[11px] text-red-600 dark:text-red-400">
                            {item.quarantineReason}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <Badge variant={lifecycleBadgeVariant(item.lifecycle)} size="sm">
                            {item.lifecycle}
                          </Badge>
                          {item.approved && (
                            <Badge variant="primary" size="sm">approved</Badge>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-4 text-text-muted">{item.category || "-"}</td>
                      <td className="py-2.5 px-4 font-mono text-text-muted tabular-nums">{ageText}</td>
                      <td className="py-2.5 px-4 text-right">
                        <div className="inline-flex items-center gap-1.5 flex-wrap justify-end">
                          {(!item.approved || item.lifecycle === "quarantined") && (
                            <button
                              type="button"
                              disabled={mutatingKey === approveKey}
                              onClick={() => handleApprove(item)}
                              className="px-2.5 py-1 rounded-lg bg-primary text-white text-[11px] font-medium hover:bg-primary/90 cursor-pointer disabled:opacity-50"
                            >
                              Approve
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={!srcPath || mutatingKey === archiveKey}
                            onClick={() => setArchiveTarget(item)}
                            title={srcPath ? `Archive ${srcPath}` : "No source path available"}
                            className="px-2.5 py-1 rounded-lg border border-amber-500/40 text-amber-600 dark:text-amber-400 hover:bg-amber-500/10 text-[11px] font-medium cursor-pointer disabled:opacity-40"
                          >
                            Archive
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 min-w-0">
        <Card padding="none" className="overflow-hidden">
          <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2 flex-wrap min-w-0">
            <span className="text-sm font-semibold text-text-main">Pending Memory Proposals</span>
            <Badge variant="primary" size="sm">
              {formatNum(data.pendingMemory?.count ?? proposals.length)} pending
            </Badge>
          </div>
          {boundedFiles && (
            <div className="px-4 py-2.5 border-b border-border-subtle bg-surface-2/40 flex flex-wrap items-center gap-3 text-[11px] font-mono text-text-muted">
              <span>
                MEMORY.md: {formatNum(boundedFiles.memory?.chars)}/{formatNum(boundedFiles.memory?.cap)} chars
              </span>
              <span>
                USER.md: {formatNum(boundedFiles.user?.chars)}/{formatNum(boundedFiles.user?.cap)} chars
              </span>
            </div>
          )}
          {loading ? (
            <div className="p-4 space-y-2">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          ) : proposals.length === 0 ? (
            <div className="p-6 text-center text-xs text-text-muted">
              No pending bounded memory proposals.
            </div>
          ) : (
            <div className="divide-y divide-border-subtle">
              {proposals.map((p) => {
                const approveMemKey = `memory.approvePending:${p.id}`;
                const rejectMemKey = `memory.rejectPending:${p.id}`;
                const isMutatingMem = mutatingKey === approveMemKey || mutatingKey === rejectMemKey;
                return (
                  <div key={p.id} className="p-3.5 space-y-1.5 min-w-0">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <Badge variant="info" size="sm">{p.target}</Badge>
                        <Badge variant="default" size="sm">{p.operation}</Badge>
                        <Badge variant="warning" size="sm">{p.status || "pending"}</Badge>
                      </div>
                      <span className="text-[11px] font-mono text-text-muted tabular-nums">
                        {p.currentChars} &rarr; {p.projectedChars}/{p.cap} chars
                      </span>
                    </div>
                    {(p.content || p.oldSubstring) && (
                      <pre className="p-2 rounded-lg bg-bg border border-border-subtle text-[11px] font-mono text-text-main whitespace-pre-wrap break-words">
                        {p.content || p.oldSubstring}
                      </pre>
                    )}
                    <div className="flex items-center justify-between gap-2 flex-wrap pt-1">
                      <span className="text-[10px] font-mono text-text-muted">{p.ts || ""}</span>
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isMutatingMem}
                          onClick={() => handleApproveMemory(p)}
                          className="px-2.5 py-1 rounded-lg bg-primary text-white text-[11px] font-medium hover:bg-primary/90 cursor-pointer disabled:opacity-50"
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          disabled={isMutatingMem}
                          onClick={() => handleRejectMemory(p)}
                          className="px-2.5 py-1 rounded-lg border border-red-500/40 text-red-600 dark:text-red-400 hover:bg-red-500/10 text-[11px] font-medium cursor-pointer disabled:opacity-50"
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        <Card padding="none" className="overflow-hidden">
          <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2 flex-wrap min-w-0">
            <span className="text-sm font-semibold text-text-main">Curator Ledger</span>
            <span className="text-xs font-mono text-text-muted tabular-nums">
              {formatNum(data.ledgerTotal ?? ledger.length)} operations
            </span>
          </div>
          {loading ? (
            <div className="p-4 space-y-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : ledger.length === 0 ? (
            <div className="p-6 text-center text-xs text-text-muted">
              No curator archive or rollback operations recorded.
            </div>
          ) : (
            <div className="divide-y divide-border-subtle max-h-96 overflow-y-auto">
              {ledger.map((entry) => {
                const isArchive = entry.action === "archive";
                const isRolledBack = isArchive && rolledBackOpIds.has(entry.opId);
                const rollbackKey = `curator.rollback:${entry.opId}`;
                return (
                  <div key={entry.opId} className="p-3.5 flex items-center justify-between gap-3 min-w-0">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <Badge variant={isArchive ? "warning" : "success"} size="sm">
                          {entry.action}
                        </Badge>
                        <span className="text-xs font-mono font-medium text-text-main truncate">
                          {entry.assetId}
                        </span>
                        {isRolledBack && (
                          <Badge variant="default" size="sm">rolled back</Badge>
                        )}
                      </div>
                      <div className="text-[11px] font-mono text-text-muted truncate">
                        {entry.opId} · {entry.ts}
                      </div>
                    </div>
                    {isArchive && !isRolledBack && (
                      <button
                        type="button"
                        disabled={mutatingKey === rollbackKey}
                        onClick={() => handleRollback(entry)}
                        className="px-2.5 py-1 rounded-lg border border-border-subtle bg-surface hover:bg-surface-2 text-[11px] font-medium text-text-main cursor-pointer shrink-0 disabled:opacity-50"
                      >
                        Rollback
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      </div>

      <ConfirmModal
        isOpen={Boolean(archiveTarget)}
        onClose={() => setArchiveTarget(null)}
        onConfirm={handleConfirmArchive}
        title="Confirm Archive Asset"
        message={
          archiveTarget
            ? `Archive "${archiveTarget.name || archiveTarget.id}"? It will be moved to the curator archive and can be restored via Rollback.`
            : ""
        }
        confirmText="Archive"
        cancelText="Cancel"
        variant="danger"
        loading={Boolean(archiveTarget && mutatingKey === `curator.archive:${archiveTarget.id}`)}
      />
    </div>
  );
}
