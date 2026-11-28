"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Card, Skeleton } from "@/shared/components";

function formatNum(val) {
  return Number(val || 0).toLocaleString();
}

export default function MemoryDbHealthPanel({ refreshNonce = 0, onBanner }) {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState(null);

  const fetchDbHealth = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/native-knowledge?tab=db-health", { cache: "no-store" });
      const json = await res.json();
      if (!res.ok) {
        onBanner?.({ type: "error", text: json.error || "Failed to load DB health" });
      } else {
        setData(json);
      }
    } catch {
      onBanner?.({ type: "error", text: "Network error loading DB health" });
    } finally {
      setLoading(false);
    }
  }, [onBanner]);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) fetchDbHealth();
    });
    return () => {
      cancelled = true;
    };
  }, [fetchDbHealth, refreshNonce]);

  if (loading) {
    return (
      <div className="space-y-3 min-w-0">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <Card padding="md">
            <Skeleton className="h-5 w-40 mb-3" />
            <Skeleton className="h-16 w-full" />
          </Card>
          <Card padding="md">
            <Skeleton className="h-5 w-40 mb-3" />
            <Skeleton className="h-16 w-full" />
          </Card>
        </div>
        <Card padding="md">
          <Skeleton className="h-24 w-full" />
        </Card>
      </div>
    );
  }

  const compliance = data?.compliance || {};
  const turnQueue = data?.turnQueue || {};
  const violations = Array.isArray(compliance.violations) ? compliance.violations : [];
  const scans = Array.isArray(compliance.scans) ? compliance.scans : [];
  const resourceLeases = Array.isArray(turnQueue.resourceLeases) ? turnQueue.resourceLeases : [];

  return (
    <div className="space-y-4 min-w-0">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 min-w-0">
        <Card padding="md" className="space-y-3 min-w-0">
          <div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
            <h2 className="text-sm font-semibold text-text-main">Compliance DB</h2>
            <Badge variant={compliance.exists ? "success" : "default"} size="sm">
              {compliance.exists ? "Connected" : "Not Initialized"}
            </Badge>
          </div>
          {compliance.path && (
            <div className="text-[11px] font-mono text-text-muted break-all">{compliance.path}</div>
          )}
          <div className="grid grid-cols-2 gap-2">
            <div className="p-2.5 rounded-lg bg-surface-2/60 border border-border-subtle">
              <div className="text-[11px] text-text-muted">Violations</div>
              <div className="text-base font-bold text-text-main tabular-nums">
                {formatNum(compliance.violationsCount)}
              </div>
            </div>
            <div className="p-2.5 rounded-lg bg-surface-2/60 border border-border-subtle">
              <div className="text-[11px] text-text-muted">Scans</div>
              <div className="text-base font-bold text-text-main tabular-nums">
                {formatNum(compliance.scansCount)}
              </div>
            </div>
          </div>
        </Card>

        <Card padding="md" className="space-y-3 min-w-0">
          <div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
            <h2 className="text-sm font-semibold text-text-main">Turn Queue DB</h2>
            <Badge variant={turnQueue.exists ? "success" : "default"} size="sm">
              {turnQueue.exists ? "Connected" : "Not Initialized"}
            </Badge>
          </div>
          {turnQueue.path && (
            <div className="text-[11px] font-mono text-text-muted break-all">{turnQueue.path}</div>
          )}
          <div className="grid grid-cols-3 gap-2">
            <div className="p-2.5 rounded-lg bg-surface-2/60 border border-border-subtle">
              <div className="text-[11px] text-text-muted">Leases</div>
              <div className="text-base font-bold text-text-main tabular-nums">
                {formatNum(turnQueue.leasesCount)}
              </div>
            </div>
            <div className="p-2.5 rounded-lg bg-surface-2/60 border border-border-subtle">
              <div className="text-[11px] text-text-muted">Wait Edges</div>
              <div className="text-base font-bold text-text-main tabular-nums">
                {formatNum(turnQueue.waitForEdgesCount)}
              </div>
            </div>
            <div className="p-2.5 rounded-lg bg-surface-2/60 border border-border-subtle">
              <div className="text-[11px] text-text-muted">Batch Receipts</div>
              <div className="text-base font-bold text-text-main tabular-nums">
                {formatNum(turnQueue.batchReceiptsCount)}
              </div>
            </div>
          </div>
        </Card>
      </div>

      <Card padding="none" className="overflow-hidden">
        <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2 flex-wrap min-w-0">
          <span className="text-sm font-semibold text-text-main">Recent Compliance Violations</span>
          <span className="text-xs font-mono text-text-muted tabular-nums">
            {formatNum(violations.length)} shown
          </span>
        </div>
        {violations.length === 0 ? (
          <div className="p-6 text-center text-xs text-text-muted">No compliance violations recorded.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-border-subtle bg-surface-2/60 text-text-muted">
                  <th className="py-2.5 px-4 font-medium">Severity</th>
                  <th className="py-2.5 px-4 font-medium">Category</th>
                  <th className="py-2.5 px-4 font-medium">Project</th>
                  <th className="py-2.5 px-4 font-medium">Detail</th>
                  <th className="py-2.5 px-4 font-medium">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {violations.map((v, idx) => (
                  <tr key={v.id ?? `${v.scanId}:${idx}`} className="hover:bg-surface-2/40">
                    <td className="py-2.5 px-4">
                      <Badge
                        variant={
                          String(v.severity).toLowerCase() === "error" ||
                          String(v.severity).toLowerCase() === "critical"
                            ? "error"
                            : "warning"
                        }
                        size="sm"
                      >
                        {v.severity}
                      </Badge>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-text-main">{v.category}</td>
                    <td className="py-2.5 px-4 text-text-muted">{v.project || "-"}</td>
                    <td className="py-2.5 px-4 text-text-main break-words max-w-md">
                      {v.detail}
                      {v.lineNumber ? ` (L${v.lineNumber})` : ""}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-text-muted whitespace-nowrap">
                      {v.createdAt || "-"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card padding="none" className="overflow-hidden">
        <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2 flex-wrap min-w-0">
          <span className="text-sm font-semibold text-text-main">Recent Compliance Scans</span>
          <span className="text-xs font-mono text-text-muted tabular-nums">
            {formatNum(scans.length)} shown
          </span>
        </div>
        {scans.length === 0 ? (
          <div className="p-6 text-center text-xs text-text-muted">No compliance scans recorded.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-border-subtle bg-surface-2/60 text-text-muted">
                  <th className="py-2.5 px-4 font-medium">Scan ID</th>
                  <th className="py-2.5 px-4 font-medium">Project</th>
                  <th className="py-2.5 px-4 font-medium">Violations</th>
                  <th className="py-2.5 px-4 font-medium">Text Length</th>
                  <th className="py-2.5 px-4 font-medium">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {scans.map((s) => (
                  <tr key={s.id} className="hover:bg-surface-2/40">
                    <td className="py-2.5 px-4 font-mono text-text-main">{s.id}</td>
                    <td className="py-2.5 px-4 text-text-muted">{s.project || "-"}</td>
                    <td className="py-2.5 px-4 font-mono tabular-nums">{formatNum(s.totalViolations)}</td>
                    <td className="py-2.5 px-4 font-mono tabular-nums">{formatNum(s.textLength)}</td>
                    <td className="py-2.5 px-4 font-mono text-text-muted whitespace-nowrap">
                      {s.createdAt || "-"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card padding="none" className="overflow-hidden">
        <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2 flex-wrap min-w-0">
          <span className="text-sm font-semibold text-text-main">Active Resource Leases</span>
          <span className="text-xs font-mono text-text-muted tabular-nums">
            {formatNum(resourceLeases.length)} shown
          </span>
        </div>
        {resourceLeases.length === 0 ? (
          <div className="p-6 text-center text-xs text-text-muted">No active resource leases.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-border-subtle bg-surface-2/60 text-text-muted">
                  <th className="py-2.5 px-4 font-medium">Resource</th>
                  <th className="py-2.5 px-4 font-medium">Holder Agent</th>
                  <th className="py-2.5 px-4 font-medium">Tier</th>
                  <th className="py-2.5 px-4 font-medium">Token</th>
                  <th className="py-2.5 px-4 font-medium">Expires</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {resourceLeases.map((lease, idx) => (
                  <tr key={`${lease.resourceId}:${lease.fencingToken}:${idx}`} className="hover:bg-surface-2/40">
                    <td className="py-2.5 px-4 font-mono text-text-main break-all">{lease.resourceId}</td>
                    <td className="py-2.5 px-4 font-mono text-text-muted">{lease.holderAgentId}</td>
                    <td className="py-2.5 px-4 font-mono tabular-nums">{lease.priorityTier}</td>
                    <td className="py-2.5 px-4 font-mono tabular-nums">{lease.fencingToken}</td>
                    <td className="py-2.5 px-4 font-mono text-text-muted whitespace-nowrap">
                      {lease.expiresAt || "-"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
