"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Card } from "@/shared/components";

const BUCKETS = [
  { key: "healthy", label: "Healthy", variant: "success", dotClass: "bg-emerald-500" },
  { key: "cooling", label: "Cooling", variant: "warning", dotClass: "bg-amber-500" },
  { key: "expiring", label: "Expiring <24h", variant: "warning", dotClass: "bg-orange-500" },
  { key: "quarantined", label: "Quarantined", variant: "error", dotClass: "bg-red-500" },
];

const EXPIRED_BUCKET = { key: "expired", label: "Expired", variant: "error", dotClass: "bg-rose-600" };

export default function ProviderHealthHeatmap() {
  const [heatmap, setHeatmap] = useState(null);
  const [loading, setLoading] = useState(true);
  const [probing, setProbing] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState("");

  const fetchHeatmap = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/providers/health", { cache: "no-store" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error || `HTTP ${res.status}`);
      }
      const data = await res.json();
      setHeatmap(data);
    } catch (err) {
      setError(err?.message || "Failed to load provider health");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/providers/health", { cache: "no-store" });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body?.error || `HTTP ${res.status}`);
        }
        const data = await res.json();
        if (!cancelled) setHeatmap(data);
      } catch (err) {
        if (!cancelled) setError(err?.message || "Failed to load provider health");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleUnquarantine = useCallback(
    async (connectionId) => {
      setBusyId(connectionId);
      setError("");
      try {
        const res = await fetch("/api/providers/health", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "unquarantine", connectionId }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body?.error || `HTTP ${res.status}`);
        }
        await fetchHeatmap();
      } catch (err) {
        setError(err?.message || "Failed to unquarantine provider");
      } finally {
        setBusyId(null);
      }
    },
    [fetchHeatmap]
  );

  const handleProbeQuarantined = useCallback(async () => {
    setProbing(true);
    setError("");
    try {
      const res = await fetch("/api/providers/health", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "probe_quarantined" }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body?.error || `HTTP ${res.status}`);
      }
      if (body?.heatmap) {
        setHeatmap(body.heatmap);
      } else {
        await fetchHeatmap();
      }
    } catch (err) {
      setError(err?.message || "Failed to probe quarantined providers");
    } finally {
      setProbing(false);
    }
  }, [fetchHeatmap]);

  const summary = heatmap?.summary || { total: 0, healthy: 0, cooling: 0, expiring: 0, expired: 0, quarantined: 0 };
  const hasProbeTargets =
    (summary.quarantined || 0) + (summary.expiring || 0) + (summary.expired || 0) > 0 ||
    (heatmap?.buckets?.quarantined?.length || 0) +
      (heatmap?.buckets?.expiring?.length || 0) +
      (heatmap?.buckets?.expired?.length || 0) >
      0;
  const visibleBuckets = (heatmap?.buckets?.expired?.length || 0) > 0 ? [...BUCKETS, EXPIRED_BUCKET] : BUCKETS;

  return (
    <Card className="p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-base font-semibold">Provider Health Heatmap</h3>
          <Badge variant="default">{summary.total} total</Badge>
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            onClick={handleProbeQuarantined}
            disabled={!hasProbeTargets || probing || loading}
          >
            {probing ? "Probing..." : "Probe Quarantined"}
          </Button>
          <Button size="sm" variant="secondary" onClick={fetchHeatmap} disabled={loading || probing}>
            {loading ? "Refreshing..." : "Refresh"}
          </Button>
        </div>
      </div>

      {error && <div className="text-xs text-red-500">{error}</div>}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        {visibleBuckets.map((bucket) => {
          const list = heatmap?.buckets?.[bucket.key] || [];
          return (
            <section key={bucket.key} className="min-w-0 overflow-hidden rounded-lg border border-black/10 dark:border-white/10">
              <div className="flex items-center justify-between gap-2 border-b border-black/5 px-3 py-3 dark:border-white/10">
                <h4 className="flex min-w-0 items-center gap-2 text-sm font-medium">
                  <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${bucket.dotClass}`} />
                  {bucket.label}
                </h4>
                <Badge variant={bucket.variant}>{list.length}</Badge>
              </div>
              {list.length === 0 ? (
                <p className="px-3 py-4 text-xs text-text-muted">None</p>
              ) : (
                <ul aria-label={bucket.label} className="max-h-96 overflow-y-auto divide-y divide-black/5 dark:divide-white/5">
                  {list.map((item) => (
                    <li key={item.id} className="flex min-w-0 items-center gap-2 px-3 py-2.5 text-xs">
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium" title={item.name || item.email || item.id}>{item.name || item.email || item.id}</div>
                        <div className="mt-0.5 truncate text-text-muted" title={item.provider}>
                          {item.provider}
                          {item.strikes > 0 ? ` · strikes:${item.strikes}` : ""}
                          {item.probeReady ? " · probe ready" : ""}
                        </div>
                      </div>
                      {bucket.key === "quarantined" && (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => handleUnquarantine(item.id)}
                          disabled={busyId === item.id}
                        >
                          {busyId === item.id ? "..." : "Unquarantine"}
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
    </Card>
  );
}
