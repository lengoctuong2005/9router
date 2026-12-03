"use client";

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";

const NINE_REMOTE_URL = "https://9remote.cc";

function parseAlertPayload(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return {};
  }
}

export default function NineRemotePromoModal({ isOpen, onClose }) {
  const [state, setState] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState("");
  const [steerMap, setSteerMap] = useState({});
  const [feedback, setFeedback] = useState("");

  const loadRemoteState = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const res = await fetch("/api/native-agents/remote", { cache: "no-store" });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        setLoadError(errJson?.error || `Failed to load remote state (${res.status})`);
        return;
      }
      const data = await res.json();
      setState(data);
    } catch {
      setLoadError("Network error loading 9Remote status.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    document.body.style.overflow = "hidden";
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/native-agents/remote", { cache: "no-store" });
        if (cancelled) return;
        if (!res.ok) {
          const errJson = await res.json().catch(() => ({}));
          setLoadError(errJson?.error || `Failed to load remote state (${res.status})`);
          return;
        }
        const data = await res.json();
        if (!cancelled) {
          setLoadError("");
          setState(data);
        }
      } catch {
        if (!cancelled) setLoadError("Network error loading 9Remote status.");
      }
    })();
    const onEsc = (e) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onEsc);
    return () => {
      cancelled = true;
      document.body.style.overflow = "";
      document.removeEventListener("keydown", onEsc);
    };
  }, [isOpen, onClose]);

  const sendCommand = async (payload, okText, key) => {
    setBusyId(key);
    setFeedback("");
    try {
      const res = await fetch("/api/native-agents/remote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFeedback(json?.error || `Command failed (${res.status})`);
        return false;
      }
      setFeedback(okText);
      await loadRemoteState();
      return true;
    } catch {
      setFeedback("Network error sending remote command.");
      return false;
    } finally {
      setBusyId("");
    }
  };

  if (!isOpen) return null;

  const alerts = Array.isArray(state?.alerts) ? state.alerts : [];
  const agents = Array.isArray(state?.agents) ? state.agents : [];
  const buildLocks = Array.isArray(state?.buildLocks) ? state.buildLocks : [];
  const portLeases = Array.isArray(state?.portLeases) ? state.portLeases : [];
  const mergeQueue = Array.isArray(state?.mergeQueue) ? state.mergeQueue : [];
  const securityGate = state?.securityGate || null;

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-[2px] fade-in" onClick={onClose} />

      <div className="relative w-full max-w-lg max-h-[85vh] rounded-[14px] overflow-hidden shadow-[var(--shadow-elev)] fade-in flex flex-col bg-surface border border-border-subtle">
        <div className="flex items-center justify-between px-5 py-3 border-b border-border-subtle">
          <div className="flex items-center gap-3">
            <div className="w-7 h-7 rounded-[8px] flex items-center justify-center bg-primary">
              <span className="material-symbols-outlined text-white text-base">terminal</span>
            </div>
            <div>
              <span className="text-xs font-bold uppercase tracking-wider text-primary font-mono">
                9Remote Command Center
              </span>
              <div className="text-[11px] text-text-muted">
                {agents.length} active · {alerts.length} alerts · {buildLocks.length} locks ·{" "}
                {portLeases.length} ports · {mergeQueue.filter((m) => m.status === "queued").length} queued merges
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              onClick={loadRemoteState}
              disabled={loading}
              className="p-1.5 rounded-[10px] text-text-muted hover:bg-surface-2 hover:text-text-main transition-colors"
              title="Refresh"
            >
              <span className="material-symbols-outlined text-base">refresh</span>
            </button>
            <button
              onClick={onClose}
              className="p-1.5 rounded-[10px] text-text-muted hover:bg-surface-2 hover:text-text-main transition-colors"
            >
              <span className="material-symbols-outlined text-base">close</span>
            </button>
          </div>
        </div>

        <div className="p-5 overflow-y-auto flex flex-col gap-4">
          {loadError ? (
            <div className="p-3 rounded-[10px] border border-red-500/40 bg-red-500/10 text-xs text-red-700 dark:text-red-300">
              {loadError}
            </div>
          ) : securityGate && !securityGate.hardenedForExternal ? (
            <div className="p-3 rounded-[10px] border border-amber-500/40 bg-amber-500/10 text-xs text-text-main">
              <div className="font-semibold text-amber-600 dark:text-amber-300">
                Loopback-Only Mode Active
              </div>
              <p className="mt-1 text-text-muted leading-5">
                External 9Remote tunnels and chat bridges stay disabled until{" "}
                <span className="font-mono text-text-main">requireLogin</span> and{" "}
                <span className="font-mono text-text-main">requireApiKey</span> are both enabled in Settings.
              </p>
            </div>
          ) : securityGate ? (
            <div className="p-2.5 rounded-[10px] border border-emerald-500/35 bg-emerald-500/10 text-xs text-emerald-700 dark:text-emerald-300">
              Auth hardened: dashboard login and API key enforcement are both active.
            </div>
          ) : (
            <div className="p-2.5 rounded-[10px] border border-border-subtle bg-surface-2 text-xs text-text-muted">
              Loading remote command status...
            </div>
          )}

          {feedback && (
            <div className="px-3 py-2 rounded-[8px] border border-border-subtle bg-surface-2 text-xs text-text-main">
              {feedback}
            </div>
          )}

          <div>
            <div className="text-xs font-semibold text-text-main mb-2">
              Open Alerts ({alerts.length})
            </div>
            {alerts.length === 0 ? (
              <div className="text-xs text-text-muted p-3 rounded-[10px] border border-border-subtle bg-surface-2">
                No open alerts. Conflicts, context-rot warnings, and merge blocks appear here.
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {alerts.map((alert) => {
                  const meta = parseAlertPayload(alert.payload_json);
                  return (
                    <div
                      key={alert.id}
                      className="p-3 rounded-[10px] border border-red-500/30 bg-red-500/5 flex flex-col gap-2"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="text-xs font-semibold text-text-main">{alert.title}</div>
                          {alert.body && (
                            <div className="text-[11px] text-text-muted mt-0.5 break-words">{alert.body}</div>
                          )}
                        </div>
                        <button
                          onClick={() =>
                            sendCommand(
                              { action: "dismiss", alertId: alert.id, resolution: "dismissed" },
                              "Alert dismissed.",
                              `dismiss-${alert.id}`
                            )
                          }
                          disabled={busyId === `dismiss-${alert.id}`}
                          className="px-2 py-1 rounded-[6px] border border-border text-[11px] text-text-muted hover:text-text-main"
                        >
                          Dismiss
                        </button>
                      </div>
                      {meta.otherSessionId && alert.session_id && (
                        <div className="flex items-center gap-2 flex-wrap">
                          <button
                            onClick={() =>
                              sendCommand(
                                {
                                  action: "prioritize",
                                  winnerSessionId: alert.session_id,
                                  loserSessionId: meta.otherSessionId,
                                  filePath: meta.path || "",
                                  ...(meta.roomId ? { roomId: meta.roomId } : {}),
                                },
                                `Prioritized ${alert.session_id}.`,
                                `prio-a-${alert.id}`
                              )
                            }
                            disabled={busyId === `prio-a-${alert.id}`}
                            className="px-2 py-1 rounded-[6px] bg-primary text-white text-[11px] font-medium"
                          >
                            Prioritize {alert.session_id.slice(0, 12)}
                          </button>
                          <button
                            onClick={() =>
                              sendCommand(
                                {
                                  action: "prioritize",
                                  winnerSessionId: meta.otherSessionId,
                                  loserSessionId: alert.session_id,
                                  filePath: meta.path || "",
                                  ...(meta.roomId ? { roomId: meta.roomId } : {}),
                                },
                                `Prioritized ${meta.otherSessionId}.`,
                                `prio-b-${alert.id}`
                              )
                            }
                            disabled={busyId === `prio-b-${alert.id}`}
                            className="px-2 py-1 rounded-[6px] border border-border text-[11px] font-medium text-text-main"
                          >
                            Prioritize {meta.otherSessionId.slice(0, 12)}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div>
            <div className="text-xs font-semibold text-text-main mb-2">
              Quick Agent Steering ({agents.length})
            </div>
            {agents.length === 0 ? (
              <div className="text-xs text-text-muted p-3 rounded-[10px] border border-border-subtle bg-surface-2">
                No active agents registered.
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {agents.map((ag) => {
                  const paused = ag.status === "waiting" || ag.status === "idle";
                  const steerVal = steerMap[ag.sessionId] || "";
                  return (
                    <div
                      key={ag.sessionId}
                      className="p-2.5 rounded-[10px] border border-border-subtle bg-surface-2 flex flex-col gap-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-text-main truncate">
                            {ag.harness} · {ag.sessionId.slice(0, 16)}
                          </div>
                          <div className="text-[11px] text-text-muted truncate">
                            {ag.status} · Context {Math.round(ag.contextPct || 0)}%
                            {ag.branch ? ` · ${ag.branch}` : ""}
                          </div>
                        </div>
                        <button
                          onClick={() =>
                            sendCommand(
                              { action: paused ? "resume" : "pause", sessionId: ag.sessionId },
                              paused ? `Resumed ${ag.sessionId}` : `Paused ${ag.sessionId}`,
                              `toggle-${ag.sessionId}`
                            )
                          }
                          disabled={busyId === `toggle-${ag.sessionId}`}
                          className="px-2.5 py-1 rounded-[6px] border border-border bg-surface text-[11px] font-medium text-text-main"
                        >
                          {paused ? "Resume" : "Pause"}
                        </button>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={steerVal}
                          onChange={(e) =>
                            setSteerMap((prev) => ({ ...prev, [ag.sessionId]: e.target.value }))
                          }
                          placeholder="Send <operator_steering> directive..."
                          className="flex-1 h-7 px-2 rounded-[6px] border border-border bg-surface text-xs text-text-main"
                        />
                        <button
                          disabled={!steerVal.trim() || busyId === `steer-${ag.sessionId}`}
                          onClick={async () => {
                            const msg = steerVal.trim();
                            if (!msg) return;
                            const ok = await sendCommand(
                              { action: "steer", sessionId: ag.sessionId, directive: msg },
                              `Steer queued for ${ag.sessionId.slice(0, 12)}.`,
                              `steer-${ag.sessionId}`
                            );
                            if (ok) {
                              setSteerMap((prev) => ({ ...prev, [ag.sessionId]: "" }));
                            }
                          }}
                          className="px-2.5 h-7 rounded-[6px] bg-primary text-white text-[11px] font-medium disabled:opacity-50"
                        >
                          Steer
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {mergeQueue.length > 0 && (() => {
            const mergeRepoRoot =
              mergeQueue.find((m) => m.repoRoot || m.repo_root)?.repoRoot ||
              mergeQueue.find((m) => m.repo_root)?.repo_root ||
              "";
            return (
              <div>
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="text-xs font-semibold text-text-main">
                    Merge Queue ({mergeQueue.length})
                  </div>
                  <button
                    onClick={() =>
                      sendCommand(
                        { action: "merge.process", repoRoot: mergeRepoRoot },
                        "Merge queue processed.",
                        "merge-process"
                      )
                    }
                    disabled={!mergeRepoRoot || busyId === "merge-process"}
                    className="px-2.5 py-1 rounded-[6px] bg-primary text-white text-[11px] font-medium disabled:opacity-50"
                  >
                    {busyId === "merge-process" ? "Processing..." : "Process Merge Queue"}
                  </button>
                </div>
                <div className="flex flex-col gap-1.5">
                  {mergeQueue.map((item, idx) => (
                    <div
                      key={item.id || `${item.branch || "merge"}-${idx}`}
                      className="px-2.5 py-1.5 rounded-[8px] border border-border-subtle bg-surface-2 flex items-center justify-between gap-2 text-[11px]"
                    >
                      <span className="truncate font-mono text-text-main">
                        {item.branch || item.sessionId || item.id}
                      </span>
                      <span className="shrink-0 text-text-muted">{item.status || "queued"}</span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}

          {buildLocks.length > 0 && (
            <div>
              <div className="text-xs font-semibold text-text-main mb-2">
                Build Locks ({buildLocks.length})
              </div>
              <div className="flex flex-col gap-1.5">
                {buildLocks.map((lock, idx) => (
                  <div
                    key={lock.id || lock.key || `lock-${idx}`}
                    className="px-2.5 py-1.5 rounded-[8px] border border-border-subtle bg-surface-2 flex items-center justify-between gap-2 text-[11px]"
                  >
                    <span className="truncate font-mono text-text-main">
                      {lock.key || lock.lockKey || lock.repoRoot || lock.id}
                    </span>
                    <span className="shrink-0 text-text-muted">
                      {lock.owner || lock.sessionId || lock.status || "locked"}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {portLeases.length > 0 && (
            <div>
              <div className="text-xs font-semibold text-text-main mb-2">
                Port Leases ({portLeases.length})
              </div>
              <div className="flex flex-col gap-1.5">
                {portLeases.map((lease, idx) => (
                  <div
                    key={lease.id || lease.port || `port-${idx}`}
                    className="px-2.5 py-1.5 rounded-[8px] border border-border-subtle bg-surface-2 flex items-center justify-between gap-2 text-[11px]"
                  >
                    <span className="font-mono text-text-main">:{lease.port}</span>
                    <span className="truncate text-text-muted">
                      {lease.sessionId || lease.owner || (lease.pid ? `pid ${lease.pid}` : "leased")}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-2 border-t border-border-subtle">
            <Link
              href="/dashboard/agents"
              onClick={onClose}
              className="text-xs font-medium text-primary hover:underline"
            >
              Open Live Agent Office →
            </Link>
            <button
              onClick={() => window.open(NINE_REMOTE_URL, "_blank", "noopener,noreferrer")}
              className="px-3 py-1.5 flex items-center gap-1.5 text-xs font-semibold text-white rounded-[8px] bg-primary hover:bg-primary-hover"
            >
              <span className="material-symbols-outlined text-sm">open_in_new</span>
              Pair 9Remote App
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
