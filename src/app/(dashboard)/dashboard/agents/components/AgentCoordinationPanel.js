"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Badge, Button, Card } from "@/shared/components";
import { cn } from "@/shared/utils/cn";

export default function AgentCoordinationPanel({ selectedProject }) {
  const [padEntries, setPadEntries] = useState([]);
  const [padKey, setPadKey] = useState("");
  const [padValue, setPadValue] = useState("");
  const [padTtlMin, setPadTtlMin] = useState("240");
  const [driftAlerts, setDriftAlerts] = useState([]);
  const [slices, setSlices] = useState([]);
  const [sliceVerifyByIdx, setSliceVerifyByIdx] = useState({});
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const querySuffix = selectedProject ? `?repoRoot=${encodeURIComponent(selectedProject)}` : "";

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMessage("");
    try {
      const [padRes, driftRes, sliceRes] = await Promise.all([
        fetch(`/api/native-agents/shared-pad${querySuffix}`, { cache: "no-store", headers: { Accept: "application/json" } }),
        fetch(`/api/native-agents/contract-drift${querySuffix}`, { cache: "no-store", headers: { Accept: "application/json" } }),
        fetch(`/api/native-agents/git-slice${querySuffix}`, { cache: "no-store", headers: { Accept: "application/json" } }),
      ]);
      if (!mountedRef.current) return;
      const [padData, driftData, sliceData] = await Promise.all([
        padRes.json().catch(() => null),
        driftRes.json().catch(() => null),
        sliceRes.json().catch(() => null),
      ]);
      if (!mountedRef.current) return;
      if (padRes.ok && Array.isArray(padData?.entries)) setPadEntries(padData.entries);
      if (driftRes.ok && Array.isArray(driftData?.alerts)) setDriftAlerts(driftData.alerts);
      if (sliceRes.ok && Array.isArray(sliceData?.slices)) setSlices(sliceData.slices);
    } catch {
      if (mountedRef.current) setErrorMessage("Unable to load coordination data.");
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [querySuffix]);

  useEffect(() => {
    const id = setTimeout(() => {
      loadAll();
    }, 0);
    return () => clearTimeout(id);
  }, [loadAll]);

  const handleSetPad = async (e) => {
    e.preventDefault();
    const key = padKey.trim();
    if (!key || busyAction) return;
    setBusyAction("pad.set");
    setErrorMessage("");
    try {
      const ttlNum = Math.max(1, Number(padTtlMin) || 240);
      const res = await fetch("/api/native-agents/shared-pad", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          ...(selectedProject ? { repoRoot: selectedProject } : {}),
          key,
          value: padValue,
          ttlMs: ttlNum * 60_000,
        }),
      });
      const body = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setErrorMessage(body?.error || `HTTP ${res.status}`);
        return;
      }
      setPadKey("");
      setPadValue("");
      await loadAll();
    } catch {
      if (mountedRef.current) setErrorMessage("Failed to update shared_pad.");
    } finally {
      if (mountedRef.current) setBusyAction("");
    }
  };

  const handleDeletePad = async (key) => {
    if (!key || busyAction) return;
    setBusyAction(`pad.del:${key}`);
    setErrorMessage("");
    try {
      const res = await fetch("/api/native-agents/shared-pad", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          action: "delete",
          ...(selectedProject ? { repoRoot: selectedProject } : {}),
          key,
        }),
      });
      if (!res.ok && mountedRef.current) {
        const body = await res.json().catch(() => null);
        setErrorMessage(body?.error || `HTTP ${res.status}`);
        return;
      }
      await loadAll();
    } catch {
      if (mountedRef.current) setErrorMessage("Failed to delete shared_pad entry.");
    } finally {
      if (mountedRef.current) setBusyAction("");
    }
  };

  const handleAckDrift = async () => {
    if (busyAction) return;
    setBusyAction("drift.ack");
    setErrorMessage("");
    try {
      const res = await fetch("/api/native-agents/contract-drift", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          action: "acknowledge",
          ...(selectedProject ? { repoRoot: selectedProject } : {}),
        }),
      });
      if (!res.ok && mountedRef.current) {
        const body = await res.json().catch(() => null);
        setErrorMessage(body?.error || `HTTP ${res.status}`);
        return;
      }
      await loadAll();
    } catch {
      if (mountedRef.current) setErrorMessage("Failed to acknowledge contract drift.");
    } finally {
      if (mountedRef.current) setBusyAction("");
    }
  };

  const handleVerifySlice = async (idx, slice) => {
    if (busyAction || !Array.isArray(slice?.files) || slice.files.length === 0) return;
    setBusyAction(`slice.verify:${idx}`);
    setErrorMessage("");
    try {
      const res = await fetch("/api/native-agents/git-slice", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          ...(selectedProject ? { repoRoot: selectedProject } : {}),
          files: slice.files,
        }),
      });
      const body = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setErrorMessage(body?.error || `HTTP ${res.status}`);
        return;
      }
      setSliceVerifyByIdx((prev) => ({ ...prev, [idx]: body }));
    } catch {
      if (mountedRef.current) setErrorMessage("Failed to verify git slice.");
    } finally {
      if (mountedRef.current) setBusyAction("");
    }
  };

  return (
    <Card
      title="Shared Pad, Contract Drift & Git Slices"
      subtitle="TTL-bounded coordination notes, exported API signature alerts, and session commit slices"
      icon="hub"
      padding="md"
    >
      <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <Badge variant={padEntries.length > 0 ? "info" : "default"} size="sm">
            {padEntries.length} pad {padEntries.length === 1 ? "entry" : "entries"}
          </Badge>
          <Badge variant={driftAlerts.length > 0 ? "warning" : "success"} size="sm">
            {driftAlerts.length} contract drift
          </Badge>
          <Badge variant={slices.length > 0 ? "primary" : "default"} size="sm">
            {slices.length} git {slices.length === 1 ? "slice" : "slices"}
          </Badge>
        </div>
        <Button type="button" variant="secondary" size="sm" icon="refresh" loading={loading} onClick={loadAll}>
          Refresh
        </Button>
      </div>

      {errorMessage && (
        <div className="mb-3 px-3 py-2 rounded-[8px] border border-red-500/40 bg-red-500/5 text-xs text-red-500">
          {errorMessage}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <div className="p-3 rounded-[10px] border border-border-subtle bg-bg space-y-2 min-w-0">
          <span className="text-xs font-semibold text-text-main block">Shared Pad</span>
          <form onSubmit={handleSetPad} className="space-y-1.5">
            <div className="flex gap-1.5">
              <input
                type="text"
                value={padKey}
                onChange={(e) => setPadKey(e.target.value)}
                placeholder="key"
                aria-label="Shared pad key"
                className="flex-1 min-w-0 h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
              />
              <input
                type="number"
                min="1"
                max="1440"
                value={padTtlMin}
                onChange={(e) => setPadTtlMin(e.target.value)}
                aria-label="Shared pad TTL minutes"
                className="w-16 h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
              />
            </div>
            <div className="flex gap-1.5">
              <input
                type="text"
                value={padValue}
                onChange={(e) => setPadValue(e.target.value)}
                placeholder="value (secrets auto-redacted)"
                aria-label="Shared pad value"
                className="flex-1 min-w-0 h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
              />
              <Button type="submit" variant="primary" size="sm" loading={busyAction === "pad.set"} disabled={!padKey.trim()}>
                Set
              </Button>
            </div>
          </form>
          {padEntries.length === 0 ? (
            <p className="text-xs text-text-muted">No active shared pad entries.</p>
          ) : (
            <ul className="space-y-1.5 max-h-[160px] overflow-y-auto custom-scrollbar">
              {padEntries.map((item) => (
                <li key={item.key} className="p-2 rounded-[8px] border border-border-subtle bg-surface-1 text-xs flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-mono font-semibold text-text-main break-all">{item.key}</div>
                    <div className="text-text-muted break-all">{item.value}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDeletePad(item.key)}
                    disabled={busyAction === `pad.del:${item.key}`}
                    className="text-[11px] text-red-500 hover:underline shrink-0"
                  >
                    Del
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div
          className={cn(
            "p-3 rounded-[10px] border space-y-2 min-w-0",
            driftAlerts.length > 0 ? "border-amber-500/40 bg-amber-500/5" : "border-border-subtle bg-bg"
          )}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-text-main">Contract Drift Alerts</span>
            {driftAlerts.length > 0 && (
              <Button type="button" variant="secondary" size="sm" loading={busyAction === "drift.ack"} onClick={handleAckDrift}>
                Acknowledge
              </Button>
            )}
          </div>
          {driftAlerts.length === 0 ? (
            <p className="text-xs text-text-muted">No unacknowledged export signature changes.</p>
          ) : (
            <ul className="space-y-1.5 max-h-[200px] overflow-y-auto custom-scrollbar">
              {driftAlerts.map((alert) => (
                <li key={alert.id} className="p-2 rounded-[8px] border border-border-subtle bg-surface-1 text-[11px] space-y-0.5">
                  <div className="font-mono font-semibold text-text-main break-all">{alert.sourceFile}</div>
                  <div className="text-text-muted break-words">{alert.summary}</div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="p-3 rounded-[10px] border border-border-subtle bg-bg space-y-2 min-w-0">
          <span className="text-xs font-semibold text-text-main block">Git Commit Slices</span>
          {slices.length === 0 ? (
            <p className="text-xs text-text-muted">Working tree is clean or no slices available.</p>
          ) : (
            <ul className="space-y-1.5 max-h-[200px] overflow-y-auto custom-scrollbar">
              {slices.map((slice, idx) => {
                const verifyState = sliceVerifyByIdx[idx];
                return (
                  <li key={`${slice.sessionId}-${slice.type}-${idx}`} className="p-2 rounded-[8px] border border-border-subtle bg-surface-1 text-[11px] space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-semibold text-text-main truncate" title={slice.suggestedMessage}>
                        {slice.suggestedMessage}
                      </span>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        loading={busyAction === `slice.verify:${idx}`}
                        onClick={() => handleVerifySlice(idx, slice)}
                      >
                        Verify
                      </Button>
                    </div>
                    <div className="text-text-muted truncate">
                      {slice.sessionId} · {slice.files?.length || 0} files
                    </div>
                    {verifyState && (
                      <Badge variant={verifyState.ok ? "success" : "error"} size="sm">
                        {verifyState.ok ? "Checks passed" : "Check failed"}
                      </Badge>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </Card>
  );
}

AgentCoordinationPanel.propTypes = {
  selectedProject: PropTypes.string,
};
