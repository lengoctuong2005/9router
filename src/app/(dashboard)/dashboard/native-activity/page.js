"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Badge, Button, Card } from "@/shared/components";
import { cn } from "@/shared/utils/cn";

const ENDPOINT = "/api/native-activity";
const MEASUREMENTS_ENDPOINT = "/api/native-activity/measurements";
const DIFF_RISK_ENDPOINT = "/api/native-activity/diff-risk";
const POLL_INTERVAL_MS = 5000;
const KIND_OPTIONS = [
  { id: "all", label: "All" },
  { id: "mcp", label: "MCP" },
  { id: "cmd", label: "CMD" },
  { id: "edit", label: "Edit" },
  { id: "guard", label: "Guard" },
];
const STATUS_OPTIONS = [
  { id: "all", label: "All" },
  { id: "ok", label: "OK" },
  { id: "error", label: "Error" },
  { id: "blocked", label: "Blocked" },
];

const KIND_BADGE_VARIANT = {
  mcp: "info",
  cmd: "default",
  edit: "primary",
  guard: "warning",
};

const STATUS_BADGE_VARIANT = {
  ok: "success",
  error: "error",
  blocked: "warning",
};

function normalizePayload(payload) {
  if (!payload || typeof payload !== "object") return null;

  const events = Array.isArray(payload.events) ? payload.events : [];
  const rawSummary = payload.summary && typeof payload.summary === "object" ? payload.summary : {};
  const topTools = Array.isArray(payload.topTools) ? payload.topTools : [];
  const bySource = Array.isArray(payload.bySource) ? payload.bySource : [];

  return {
    events,
    totalMatched: typeof payload.totalMatched === "number" ? payload.totalMatched : events.length,
    summary: {
      total: typeof rawSummary.total === "number" ? rawSummary.total : events.length,
      mcp: typeof rawSummary.mcp === "number" ? rawSummary.mcp : 0,
      cmd: typeof rawSummary.cmd === "number" ? rawSummary.cmd : 0,
      edit: typeof rawSummary.edit === "number" ? rawSummary.edit : 0,
      guard: typeof rawSummary.guard === "number" ? rawSummary.guard : 0,
      ok: typeof rawSummary.ok === "number" ? rawSummary.ok : 0,
      error: typeof rawSummary.error === "number" ? rawSummary.error : 0,
      blocked: typeof rawSummary.blocked === "number" ? rawSummary.blocked : 0,
      avgDurationMs: typeof rawSummary.avgDurationMs === "number" ? rawSummary.avgDurationMs : 0,
    },
    topTools,
    bySource,
  };
}

function formatTimestamp(ts) {
  if (!ts) return "--:--:--";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "--:--:--";
  return d.toLocaleTimeString("en-GB", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatTokenCount(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "-";
  return `${Math.round(num).toLocaleString("en-US")} tok`;
}

function formatTokenDelta(before, after) {
  const b = Number(before);
  const a = Number(after);
  if (!Number.isFinite(b) || !Number.isFinite(a)) {
    return { text: "-", tone: "neutral" };
  }
  const diff = Math.round(a - b);
  if (diff === 0) return { text: "0 tok", tone: "neutral" };
  const pct = b > 0 ? Math.round((diff / b) * 100) : null;
  const sign = diff > 0 ? "+" : "";
  const pctText = pct !== null ? ` (${sign}${pct}%)` : "";
  return {
    text: `${sign}${diff.toLocaleString("en-US")} tok${pctText}`,
    tone: diff < 0 ? "improved" : "regressed",
  };
}

function buildMeasurementRows(baseline, latest) {
  if (!baseline || !latest) return [];
  return [
    {
      id: "claude-static",
      label: "Claude Static Always-Loaded",
      before: baseline?.static?.claude?.totalAlwaysLoadedTokens,
      after: latest?.static?.claude?.totalAlwaysLoadedTokens,
    },
    {
      id: "gemini-static",
      label: "Gemini Static Always-Loaded",
      before: baseline?.static?.gemini?.totalAlwaysLoadedTokens,
      after: latest?.static?.gemini?.totalAlwaysLoadedTokens,
    },
    {
      id: "gemini-other",
      label: "Gemini Reference / Other Rules",
      before: baseline?.static?.gemini?.otherRulesTokens,
      after: latest?.static?.gemini?.otherRulesTokens,
    },
    {
      id: "total-static",
      label: "Total Static Always-Loaded",
      before: baseline?.static?.totalAlwaysLoadedTokens,
      after: latest?.static?.totalAlwaysLoadedTokens,
    },
    {
      id: "routing-avg",
      label: "Native-Guide Avg Routed (10 prompts)",
      before: baseline?.routing?.avgInjectedTokens,
      after: latest?.routing?.avgInjectedTokens,
    },
  ];
}

export default function NativeActivityPage() {
  const [data, setData] = useState(null);
  const [status, setStatus] = useState("loading");
  const [errorMessage, setErrorMessage] = useState("");
  const [kindFilter, setKindFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [liveEnabled, setLiveEnabled] = useState(true);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [measurementsData, setMeasurementsData] = useState(null);
  const [measurementsError, setMeasurementsError] = useState("");
  const [diffRisk, setDiffRisk] = useState(null);
  const [diffRiskLoading, setDiffRiskLoading] = useState(false);
  const [diffRiskError, setDiffRiskError] = useState("");

  const mountedRef = useRef(false);
  const clearingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const abortRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchInput);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const applyErrorResponse = useCallback(async (res, fallbackMessage, seq) => {
    const errBody = await res.json().catch(() => ({}));
    if (!mountedRef.current || seq !== requestSeqRef.current) return;

    const apiError = typeof errBody?.error === "string" && errBody.error.trim() ? errBody.error.trim() : "";

    if (res.status === 401) {
      setStatus("unauthorized");
      setErrorMessage(apiError || fallbackMessage);
      return;
    }

    if (res.status === 502 || res.status === 504 || (res.status === 503 && !apiError)) {
      setStatus("offline");
      setErrorMessage(apiError || fallbackMessage);
      return;
    }

    setStatus("failed");
    setErrorMessage(apiError || fallbackMessage);
  }, []);

  const loadActivity = useCallback(
    async ({ silent = false } = {}) => {
      if (clearingRef.current) return null;

      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        setStatus("offline");
        setErrorMessage("Browser is offline. Reconnect to reach the local 9Router server.");
        return null;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeqRef.current;

      if (!silent) {
        setErrorMessage("");
        setStatus("loading");
      }

      const params = new URLSearchParams({ limit: "150" });
      if (kindFilter !== "all") params.set("kind", kindFilter);
      if (statusFilter !== "all") params.set("status", statusFilter);
      if (debouncedQuery.trim()) params.set("q", debouncedQuery.trim());

      try {
        const res = await fetch(`${ENDPOINT}?${params.toString()}`, {
          method: "GET",
          cache: "no-store",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });

        if (!mountedRef.current || seq !== requestSeqRef.current) return null;

        if (!res.ok) {
          await applyErrorResponse(res, `Failed to load activity (HTTP ${res.status}).`, seq);
          return null;
        }

        const raw = await res.json().catch(() => null);
        if (!mountedRef.current || seq !== requestSeqRef.current) return null;

        const normalized = normalizePayload(raw);
        if (!normalized) {
          setStatus("failed");
          setErrorMessage("Failed to parse activity response.");
          return null;
        }

        setData(normalized);
        setStatus("ready");
        setErrorMessage("");
        return normalized;
      } catch (error) {
        if (error?.name === "AbortError" || !mountedRef.current || seq !== requestSeqRef.current) {
          return null;
        }
        setStatus("offline");
        setErrorMessage("Unable to reach 9Router server. Check that the server is running and try again.");
        return null;
      }
    },
    [applyErrorResponse, kindFilter, statusFilter, debouncedQuery]
  );

  const loadMeasurements = useCallback(async () => {
    try {
      const res = await fetch(MEASUREMENTS_ENDPOINT, {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!mountedRef.current) return null;
      if (!res.ok) {
        if (res.status !== 401) {
          setMeasurementsError(`Failed to load measurements (HTTP ${res.status}).`);
        }
        return null;
      }
      const payload = await res.json().catch(() => null);
      if (!mountedRef.current) return null;
      if (payload && typeof payload === "object") {
        setMeasurementsData({
          count: typeof payload.count === "number" ? payload.count : 0,
          baseline: payload.baseline || null,
          latest: payload.latest || null,
        });
        setMeasurementsError("");
      }
      return payload;
    } catch {
      if (mountedRef.current) {
        setMeasurementsError("Unable to load token measurements.");
      }
      return null;
    }
  }, []);

  const loadDiffRisk = useCallback(async () => {
    setDiffRiskLoading(true);
    try {
      const res = await fetch(DIFF_RISK_ENDPOINT, {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!mountedRef.current) return null;
      if (!res.ok) {
        if (res.status !== 401) {
          setDiffRiskError(`Failed to load diff risk (HTTP ${res.status}).`);
        }
        return null;
      }
      const payload = await res.json().catch(() => null);
      if (!mountedRef.current) return null;
      if (payload && typeof payload === "object") {
        setDiffRisk(payload);
        setDiffRiskError("");
      }
      return payload;
    } catch {
      if (mountedRef.current) {
        setDiffRiskError("Unable to compute diff risk.");
      }
      return null;
    } finally {
      if (mountedRef.current) {
        setDiffRiskLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (!active) return;
      loadActivity();
      loadMeasurements();
      loadDiffRisk();
    });
    return () => {
      active = false;
    };
  }, [loadActivity, loadMeasurements, loadDiffRisk]);

  useEffect(() => {
    if (!liveEnabled || status === "unauthorized" || status === "offline") return undefined;

    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      loadActivity({ silent: true });
    }, POLL_INTERVAL_MS);

    return () => clearInterval(timer);
  }, [liveEnabled, status, loadActivity]);

  useEffect(() => {
    const handleOffline = () => {
      if (clearingRef.current || !mountedRef.current) return;
      setStatus("offline");
      setErrorMessage("Network connection lost. Waiting to reconnect.");
    };
    const handleOnline = () => {
      if (clearingRef.current || !mountedRef.current) return;
      loadActivity();
    };
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, [loadActivity]);

  const handleClearLog = async () => {
    if (clearingRef.current) return;

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setStatus("offline");
      setErrorMessage("Cannot clear activity log while offline.");
      return;
    }

    clearingRef.current = true;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setClearing(true);
    setErrorMessage("");

    try {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ action: "activity.clear" }),
        signal: controller.signal,
      });

      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      if (!res.ok) {
        await applyErrorResponse(res, `Failed to clear activity log (HTTP ${res.status}).`, seq);
        return;
      }

      setConfirmClear(false);
      await loadActivity();
    } catch (error) {
      if (error?.name === "AbortError" || !mountedRef.current || seq !== requestSeqRef.current) {
        return;
      }
      setStatus("offline");
      setErrorMessage("Server is offline or unreachable. Activity log could not be cleared.");
    } finally {
      clearingRef.current = false;
      if (mountedRef.current) {
        setClearing(false);
      }
    }
  };

  const isBusy = clearing || status === "loading";
  const maxToolCount = data?.topTools?.length
    ? Math.max(...data.topTools.map((t) => Number(t.count) || 0), 1)
    : 1;
  const measurementRows = buildMeasurementRows(measurementsData?.baseline, measurementsData?.latest);

  return (
    <div className="max-w-4xl mx-auto space-y-4">
      <Card padding="md">
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-3 min-w-0">
            <div className="size-10 rounded-[10px] bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[20px]">history</span>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg font-semibold text-text-main">Tool &amp; Command Activity</h2>
                {data && (
                  <>
                    <Badge variant="default" size="sm">
                      {data.summary.total} events
                    </Badge>
                    <Badge variant="default" size="sm">
                      {data.summary.avgDurationMs}ms avg
                    </Badge>
                  </>
                )}
              </div>
              <p className="text-xs text-text-muted mt-0.5">
                Monitor MCP tool calls, shell commands, file edits, and security guard blocks.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              aria-pressed={liveEnabled}
              onClick={() => setLiveEnabled((prev) => !prev)}
              className={cn(
                "inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[8px] text-xs font-semibold border transition-colors cursor-pointer",
                liveEnabled
                  ? "border-green-500/30 bg-green-500/10 text-green-600 dark:text-green-400"
                  : "border-border bg-surface-2 text-text-muted hover:text-text-main"
              )}
            >
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  liveEnabled ? "bg-green-500 animate-pulse" : "bg-gray-500"
                )}
              />
              Live {liveEnabled ? "On" : "Off"}
            </button>

            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon="refresh"
              loading={status === "loading"}
              disabled={isBusy}
              onClick={() => {
                loadActivity();
                loadMeasurements();
              }}
            >
              Refresh
            </Button>

            {confirmClear ? (
              <div className="inline-flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  loading={clearing}
                  disabled={isBusy}
                  onClick={handleClearLog}
                >
                  Confirm Clear
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={clearing}
                  onClick={() => setConfirmClear(false)}
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                icon="delete_sweep"
                disabled={isBusy || !data || data.summary.total === 0}
                onClick={() => setConfirmClear(true)}
              >
                Clear Log
              </Button>
            )}
          </div>
        </div>
      </Card>

      {status === "loading" && !data && (
        <Card padding="md" role="status" aria-live="polite" aria-busy="true">
          <div className="flex items-center justify-center gap-3 py-8 text-sm text-text-muted">
            <span className="material-symbols-outlined animate-spin text-[20px] text-primary">
              progress_activity
            </span>
            <span>Loading tool and command activity...</span>
          </div>
        </Card>
      )}

      {status === "offline" && (
        <Card padding="md" role="alert" className="border-amber-500/40 bg-amber-500/5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <span className="material-symbols-outlined text-amber-500 text-[22px] shrink-0">
                cloud_off
              </span>
              <div>
                <h3 className="text-sm font-semibold text-text-main">Offline</h3>
                <p className="text-xs text-text-muted mt-0.5">
                  {errorMessage || "Server is offline or unreachable."}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon="refresh"
              disabled={clearing}
              onClick={() => loadActivity()}
            >
              Retry
            </Button>
          </div>
        </Card>
      )}

      {status === "unauthorized" && (
        <Card padding="md" role="alert" className="border-red-500/40 bg-red-500/5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <span className="material-symbols-outlined text-red-500 text-[22px] shrink-0">
                lock
              </span>
              <div>
                <h3 className="text-sm font-semibold text-text-main">Unauthorized</h3>
                <p className="text-xs text-text-muted mt-0.5">
                  {errorMessage || "Authentication is required to view activity."}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Link
                href="/login"
                className="inline-flex items-center justify-center h-7 px-3 text-xs font-semibold rounded-[8px] bg-brand-500 hover:bg-brand-600 text-white transition-colors"
              >
                Sign In
              </Link>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={clearing}
                onClick={() => loadActivity()}
              >
                Retry
              </Button>
            </div>
          </div>
        </Card>
      )}

      {status === "failed" && (
        <Card padding="md" role="alert" className="border-red-500/40 bg-red-500/5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <span className="material-symbols-outlined text-red-500 text-[22px] shrink-0">
                error
              </span>
              <div>
                <h3 className="text-sm font-semibold text-text-main">Request Failed</h3>
                <p className="text-xs text-text-muted mt-0.5">
                  {errorMessage || "Failed to communicate with /api/native-activity."}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon="refresh"
              disabled={clearing}
              onClick={() => loadActivity()}
            >
              Retry
            </Button>
          </div>
        </Card>
      )}

      {data && status !== "unauthorized" && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            {[
              { label: "MCP Calls", value: data.summary.mcp, icon: "handyman" },
              { label: "Commands", value: data.summary.cmd, icon: "terminal" },
              { label: "File Edits", value: data.summary.edit, icon: "edit_document" },
              { label: "Guard Blocks", value: data.summary.guard, icon: "shield" },
              { label: "Errors", value: data.summary.error, icon: "error" },
            ].map((tile) => (
              <Card key={tile.label} padding="sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-text-muted truncate">
                    {tile.label}
                  </span>
                  <span className="material-symbols-outlined text-[15px] text-primary shrink-0">
                    {tile.icon}
                  </span>
                </div>
                <div className="text-lg font-semibold font-mono text-text-main mt-1">
                  {tile.value}
                </div>
              </Card>
            ))}
          </div>

          <Card padding="md">
            <div className="flex items-center justify-between gap-2 mb-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  bar_chart
                </span>
                <h3 className="text-sm font-semibold text-text-main">Top Tools &amp; Commands</h3>
              </div>
              {data.bySource.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  {data.bySource.map((src) => (
                    <Badge key={src.source} variant="default" size="sm">
                      {src.source}: {src.count}
                    </Badge>
                  ))}
                </div>
              )}
            </div>

            {data.topTools.length === 0 ? (
              <p className="text-xs text-text-muted py-3 text-center">
                No tool or command activity recorded yet.
              </p>
            ) : (
              <div className="space-y-2.5">
                {data.topTools.map((tool) => {
                  const pct = Math.max(4, Math.round(((Number(tool.count) || 0) / maxToolCount) * 100));
                  return (
                    <div key={`${tool.kind}-${tool.server || ""}-${tool.name}`} className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2 min-w-0">
                          <Badge variant={KIND_BADGE_VARIANT[tool.kind] || "default"} size="sm">
                            {tool.kind}
                          </Badge>
                          <span className="font-mono font-medium text-text-main truncate">
                            {tool.name}
                          </span>
                          {tool.server && (
                            <span className="text-[11px] font-mono text-text-muted truncate">
                              @{tool.server}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2.5 shrink-0 font-mono text-[11px] text-text-muted">
                          <span>{tool.count}x</span>
                          {tool.errors > 0 && (
                            <span className="text-red-500">{tool.errors} err</span>
                          )}
                          <span>{tool.avgDurationMs ?? 0}ms</span>
                        </div>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-surface-2 overflow-hidden">
                        <div
                          className="h-full rounded-full bg-primary transition-all duration-300"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Card>

          <Card padding="md">
            <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  analytics
                </span>
                <h3 className="text-sm font-semibold text-text-main">Hub Token Measurements</h3>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                <Badge variant="default" size="sm">
                  {measurementsData?.count ?? 0} snapshots
                </Badge>
                {measurementsData?.baseline?.ts && (
                  <span className="text-[11px] font-mono text-text-muted">
                    Before: {formatTimestamp(measurementsData.baseline.ts)}
                  </span>
                )}
                {measurementsData?.latest?.ts && (
                  <span className="text-[11px] font-mono text-text-muted">
                    After: {formatTimestamp(measurementsData.latest.ts)}
                  </span>
                )}
              </div>
            </div>

            {measurementsError ? (
              <p className="text-xs text-red-500 py-2">{measurementsError}</p>
            ) : measurementRows.length === 0 ? (
              <p className="text-xs text-text-muted py-3 text-center">
                No token measurements recorded yet. Run{" "}
                <code className="font-mono text-text-main">node scripts/measure-hub-tokens.mjs --append</code>{" "}
                to record a snapshot.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-border-subtle text-left text-[11px] font-medium text-text-muted">
                      <th className="py-2 pr-3">Metric</th>
                      <th className="py-2 px-3 text-right">Before</th>
                      <th className="py-2 px-3 text-right">After</th>
                      <th className="py-2 pl-3 text-right">Delta</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle">
                    {measurementRows.map((row) => {
                      const delta = formatTokenDelta(row.before, row.after);
                      return (
                        <tr key={row.id}>
                          <td className="py-2 pr-3 text-text-main font-medium">{row.label}</td>
                          <td className="py-2 px-3 text-right font-mono text-text-muted">
                            {formatTokenCount(row.before)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-text-main">
                            {formatTokenCount(row.after)}
                          </td>
                          <td
                            className={cn(
                              "py-2 pl-3 text-right font-mono font-medium",
                              delta.tone === "improved"
                                ? "text-green-600 dark:text-green-400"
                                : delta.tone === "regressed"
                                  ? "text-red-500"
                                  : "text-text-muted"
                            )}
                          >
                            {delta.text}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card padding="md">
            <div className="flex flex-col gap-3">
              <div className="relative">
                <span className="material-symbols-outlined absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted text-[16px] pointer-events-none">
                  search
                </span>
                <input
                  type="text"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder="Filter by tool, command, server, or path..."
                  aria-label="Filter activity"
                  className="w-full h-8 pl-8 pr-8 rounded-[8px] border border-border bg-surface text-xs text-text-main placeholder:text-text-muted focus:outline-none focus:border-primary/50 transition-colors"
                />
                {searchInput && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setSearchInput("")}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-main p-0.5 rounded cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[16px]">close</span>
                  </button>
                )}
              </div>

              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label="Filter by kind">
                  <span className="text-[11px] font-medium text-text-muted mr-1">Kind</span>
                  {KIND_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setKindFilter(opt.id)}
                      className={cn(
                        "px-2.5 py-1 text-xs font-medium rounded-[6px] transition-colors cursor-pointer",
                        kindFilter === opt.id
                          ? "bg-primary/15 text-primary"
                          : "bg-surface-2 text-text-muted hover:text-text-main"
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label="Filter by status">
                  <span className="text-[11px] font-medium text-text-muted mr-1">Status</span>
                  {STATUS_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setStatusFilter(opt.id)}
                      className={cn(
                        "px-2.5 py-1 text-xs font-medium rounded-[6px] transition-colors cursor-pointer",
                        statusFilter === opt.id
                          ? "bg-primary/15 text-primary"
                          : "bg-surface-2 text-text-muted hover:text-text-main"
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </Card>

          <Card padding="md">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  fact_check
                </span>
                <h3 className="text-sm font-semibold text-text-main">Diff Risk Scorecard</h3>
                {diffRisk && (
                  diffRisk.gitAvailable === false ? (
                    <Badge variant="default" size="sm">
                      No Git Repo
                    </Badge>
                  ) : (
                    <>
                      <Badge
                        variant={
                          diffRisk.clean
                            ? "success"
                            : diffRisk.flags?.some((f) => f.severity === "high")
                              ? "error"
                              : "warning"
                        }
                        size="sm"
                      >
                        {diffRisk.clean ? "Clean" : "Flagged"}
                      </Badge>
                      <Badge variant="default" size="sm">
                        Score: {diffRisk.score ?? 0}
                      </Badge>
                      <Badge variant="default" size="sm">
                        Risks: {diffRisk.riskCount ?? diffRisk.flags?.length ?? 0}
                      </Badge>
                      <span className="text-[11px] font-mono text-text-muted">
                        {diffRisk.durationMs ?? 0}ms
                      </span>
                    </>
                  )
                )}
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                icon="refresh"
                loading={diffRiskLoading}
                disabled={diffRiskLoading}
                onClick={loadDiffRisk}
              >
                Rescan Diff
              </Button>
            </div>

            {diffRiskLoading && !diffRisk && (
              <p className="text-xs text-text-muted mt-2">Scanning git diff...</p>
            )}

            {diffRisk?.gitAvailable === false && !diffRiskError && (
              <p className="text-xs text-text-muted mt-2">
                {diffRisk.reason || "Not a git repository."} Diff risk scanning is skipped outside a git repository.
              </p>
            )}

            {diffRiskError && (
              <p className="text-xs text-red-500 mt-2">{diffRiskError}</p>
            )}

            {Array.isArray(diffRisk?.flags) && diffRisk.flags.length > 0 && (
              <div className="mt-3 max-h-56 overflow-y-auto divide-y divide-border-subtle rounded-[8px] border border-border-subtle">
                {diffRisk.flags.map((flag, idx) => (
                  <div
                    key={`${flag.type}-${flag.file || ""}-${flag.line ?? idx}-${idx}`}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 px-3 py-2 text-xs"
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      <Badge
                        variant={
                          flag.severity === "high"
                            ? "error"
                            : flag.severity === "medium"
                              ? "warning"
                              : "default"
                        }
                        size="sm"
                      >
                        {flag.severity || "low"}
                      </Badge>
                      <Badge variant="default" size="sm">
                        {flag.type || "flag"}
                      </Badge>
                      <span className="font-mono text-text-main truncate">
                        {flag.file || "(unknown)"}
                        {typeof flag.line === "number" ? `:${flag.line}` : ""}
                      </span>
                    </div>
                    <span className="text-[11px] text-text-muted">{flag.message || flag.type}</span>
                  </div>
                ))}
              </div>
            )}
          </Card>

          <Card padding="none">
            <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-primary">list_alt</span>
                <h3 className="text-sm font-semibold text-text-main">Activity Feed</h3>
              </div>
              <Badge variant="default" size="sm">
                {data.totalMatched} matched
              </Badge>
            </div>

            {data.events.length === 0 ? (
              <div className="p-8 text-center space-y-1.5">
                <span className="material-symbols-outlined text-[28px] text-text-muted/60">
                  history_toggle_off
                </span>
                <p className="text-sm font-medium text-text-main">No activity events</p>
                <p className="text-xs text-text-muted">
                  {kindFilter !== "all" || statusFilter !== "all" || debouncedQuery.trim()
                    ? "Try clearing your search or filter selections."
                    : "Tool calls, commands, edits, and guard events will appear here."}
                </p>
              </div>
            ) : (
              <div className="divide-y divide-border-subtle" role="list" aria-label="Activity Events">
                {data.events.map((event, idx) => (
                  <div
                    key={event.id || `${event.ts}-${event.name}-${idx}`}
                    role="listitem"
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-4 py-2.5 hover:bg-surface-2/40 transition-colors"
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap sm:flex-nowrap">
                      <span className="text-[11px] font-mono text-text-muted shrink-0">
                        {formatTimestamp(event.ts)}
                      </span>
                      <Badge variant={KIND_BADGE_VARIANT[event.kind] || "default"} size="sm">
                        {event.kind || "event"}
                      </Badge>
                      {event.source && (
                        <Badge variant="default" size="sm">
                          {event.source}
                        </Badge>
                      )}
                      <span className="text-xs font-mono font-semibold text-text-main shrink-0">
                        {event.name || "unknown"}
                      </span>
                      {event.kind === "mcp" && event.server && (
                        <Badge variant="info" size="sm">
                          {event.server}
                        </Badge>
                      )}
                      {event.detail && (
                        <code className="text-[11px] font-mono text-text-muted truncate min-w-0 flex-1">
                          {event.detail}
                        </code>
                      )}
                    </div>

                    <div className="flex items-center gap-2.5 shrink-0 self-end sm:self-center">
                      <span className="text-[11px] font-mono text-text-muted">
                        {typeof event.durationMs === "number" ? `${event.durationMs}ms` : "-"}
                      </span>
                      <Badge variant={STATUS_BADGE_VARIANT[event.status] || "default"} size="sm">
                        {event.status || "unknown"}
                      </Badge>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
