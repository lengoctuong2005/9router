"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Badge, Button, Card, Select } from "@/shared/components";
import AgentOfficeStage from "./components/AgentOfficeStage";
import AgentCoordinationPanel from "./components/AgentCoordinationPanel";
import AgentWorkflowToolsPanel from "./components/AgentWorkflowToolsPanel";
import AgentSetupPanel from "./components/AgentSetupPanel";
import AgentsTable from "./components/AgentsTable";
import AuditLogPanel from "./components/AuditLogPanel";
import DriftPanel from "./components/DriftPanel";
import EventTimeline from "./components/EventTimeline";
import FileMapPanel from "./components/FileMapPanel";
import MeetingRoomsPanel from "./components/MeetingRoomsPanel";
import ProjectSettingsForm from "./components/ProjectSettingsForm";
import ShadowBackupsPanel from "./components/ShadowBackupsPanel";
import { normalizeBoardPayload, projectLabel } from "./components/boardUtils";

const ENDPOINT = "/api/native-agents";
const STREAM_ENDPOINT = "/api/native-agents/stream";
const PUSH_STORAGE_KEY = "9router_agents_sse_push";
const POLL_INTERVAL_MS = 2000;
const FALLBACK_POLL_MS = 3000;
const SAFETY_POLL_MS = 15000;

function BoardSkeleton() {
  return (
    <div className="space-y-4" role="status" aria-live="polite" aria-busy="true">
      <Card padding="md">
        <div className="space-y-3">
          <div className="h-5 w-48 rounded-[10px] bg-surface-2 animate-pulse" />
          <div className="h-10 w-full rounded-[10px] bg-surface-2 animate-pulse" />
          <div className="h-10 w-full rounded-[10px] bg-surface-2 animate-pulse" />
          <div className="h-10 w-3/4 rounded-[10px] bg-surface-2 animate-pulse" />
        </div>
      </Card>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card padding="md">
          <div className="space-y-3">
            <div className="h-5 w-36 rounded-[10px] bg-surface-2 animate-pulse" />
            <div className="h-24 w-full rounded-[10px] bg-surface-2 animate-pulse" />
          </div>
        </Card>
        <Card padding="md">
          <div className="space-y-3">
            <div className="h-5 w-36 rounded-[10px] bg-surface-2 animate-pulse" />
            <div className="h-24 w-full rounded-[10px] bg-surface-2 animate-pulse" />
          </div>
        </Card>
      </div>
    </div>
  );
}

export default function AgentsDashboardPage() {
  const [board, setBoard] = useState(() => normalizeBoardPayload(null));
  const [setup, setSetup] = useState(null);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [status, setStatus] = useState("loading");
  const [errorMessage, setErrorMessage] = useState("");
  const [selectedProject, setSelectedProject] = useState("");
  const [isTabHidden, setIsTabHidden] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [sweeping, setSweeping] = useState(false);
  const [now, setNow] = useState(0);
  const [pushEnabled, setPushEnabled] = useState(true);
  const [pushState, setPushState] = useState("connecting");
  const [pushLatencyMs, setPushLatencyMs] = useState(null);

  const mountedRef = useRef(false);
  const seqRef = useRef(0);
  const abortRef = useRef(null);
  const revRef = useRef(null);
  const setupFetchedRef = useRef(false);
  const pushDebounceRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    const syncId = setTimeout(() => {
      if (!mountedRef.current) return;
      if (typeof document !== "undefined") {
        setIsTabHidden(document.visibilityState === "hidden");
      }
      setNow(Date.now());
      try {
        const enabled = localStorage.getItem(PUSH_STORAGE_KEY) !== "false";
        setPushEnabled(enabled);
        setPushState(enabled ? "connecting" : "disabled");
      } catch {}
    }, 0);
    return () => {
      clearTimeout(syncId);
      mountedRef.current = false;
      abortRef.current?.abort();
      if (pushDebounceRef.current) clearTimeout(pushDebounceRef.current);
    };
  }, []);

  useEffect(() => {
    revRef.current = null;
  }, [selectedProject]);

  const loadBoard = useCallback(
    async ({ manual = false, force = false, useSinceRev = false } = {}) => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        if (mountedRef.current) {
          setStatus("offline");
          setErrorMessage("Browser is offline. Reconnect to reach the local 9Router server.");
        }
        return;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++seqRef.current;

      if (manual && mountedRef.current) {
        setRefreshing(true);
      }

      try {
        const params = new URLSearchParams();
        if (selectedProject) params.set("projectRoot", selectedProject);
        if (useSinceRev && !force && !manual && revRef.current !== null && revRef.current !== undefined) {
          params.set("sinceRev", String(revRef.current));
        }
        const qs = params.toString();
        const query = qs ? `?${qs}` : "";
        const res = await fetch(`${ENDPOINT}${query}`, {
          method: "GET",
          cache: "no-store",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });

        if (!mountedRef.current || seq !== seqRef.current) return;

        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          const apiError =
            typeof errBody?.error === "string" && errBody.error.trim()
              ? errBody.error.trim()
              : `HTTP ${res.status}`;
          if (res.status === 401) {
            setStatus("unauthorized");
            setErrorMessage(apiError);
            return;
          }
          if (res.status === 502 || res.status === 503 || res.status === 504) {
            setStatus("offline");
            setErrorMessage(apiError);
            return;
          }
          setStatus("failed");
          setErrorMessage(apiError);
          return;
        }

        const data = await res.json().catch(() => null);
        if (!mountedRef.current || seq !== seqRef.current) return;

        if (data && typeof data === "object" && data.unchanged === true) {
          if (data.rev !== undefined) revRef.current = data.rev;
          setStatus("ready");
          setErrorMessage("");
          setNow(Date.now());
          return;
        }

        let mergedData = data;
        if (
          mergedData &&
          typeof mergedData === "object" &&
          mergedData.shadowBackups === undefined &&
          mergedData.backups === undefined &&
          mergedData.unchanged !== true
        ) {
          try {
            const shadowRes = await fetch(ENDPOINT, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
              },
              body: JSON.stringify({ action: "shadow.list" }),
              signal: controller.signal,
            });
            if (!mountedRef.current || seq !== seqRef.current) return;
            if (shadowRes.ok) {
              const shadowData = await shadowRes.json().catch(() => null);
              if (Array.isArray(shadowData)) {
                mergedData = { ...mergedData, shadowBackups: shadowData };
              } else if (shadowData && Array.isArray(shadowData.backups)) {
                mergedData = { ...mergedData, shadowBackups: shadowData.backups };
              }
            }
          } catch (shadowErr) {
            if (shadowErr?.name === "AbortError") throw shadowErr;
          }
        }

        if (mergedData && typeof mergedData === "object") {
          if (mergedData.rev !== undefined) {
            revRef.current = mergedData.rev;
          }
          if (mergedData.setup !== undefined) {
            setupFetchedRef.current = true;
            setSetup(mergedData.setup);
          } else if (!setupFetchedRef.current) {
            setupFetchedRef.current = true;
            try {
              const setupRes = await fetch(ENDPOINT, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Accept: "application/json",
                },
                body: JSON.stringify({ action: "setup.status" }),
                signal: controller.signal,
              });
              if (setupRes.ok && mountedRef.current) {
                const setupData = await setupRes.json().catch(() => null);
                if (setupData && typeof setupData === "object") {
                  setSetup(setupData.setup || setupData);
                }
              }
            } catch (setupErr) {
              if (setupErr?.name === "AbortError") throw setupErr;
            }
          }
        }

        setBoard(normalizeBoardPayload(mergedData));
        setHasLoaded(true);
        setStatus("ready");
        setErrorMessage("");
        setNow(Date.now());
      } catch (err) {
        if (err?.name === "AbortError" || !mountedRef.current || seq !== seqRef.current) {
          return;
        }
        setStatus("offline");
        setErrorMessage("Server is offline or unreachable.");
      } finally {
        if (mountedRef.current && manual) {
          setRefreshing(false);
        }
      }
    },
    [selectedProject]
  );

  useEffect(() => {
    const handleVisibility = () => {
      const hidden = document.visibilityState === "hidden";
      setIsTabHidden(hidden);
      if (!hidden) {
        loadBoard({ force: true });
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [loadBoard]);

  useEffect(() => {
    const id = setTimeout(() => {
      loadBoard({ force: true });
    }, 0);
    return () => clearTimeout(id);
  }, [loadBoard]);

  const isUnauthorized = status === "unauthorized";

  useEffect(() => {
    if (!pushEnabled || isTabHidden || isUnauthorized || typeof EventSource === "undefined") {
      return undefined;
    }

    const es = new EventSource(STREAM_ENDPOINT);

    es.addEventListener("ready", () => {
      if (!mountedRef.current) return;
      setPushState("connected");
    });

    es.addEventListener("board", (event) => {
      if (!mountedRef.current) return;
      setPushState("connected");
      let payload = null;
      try {
        payload = JSON.parse(event.data);
      } catch {
        payload = null;
      }
      const tsNum = Number(payload?.ts);
      if (Number.isFinite(tsNum) && tsNum > 0) {
        setPushLatencyMs(Math.min(9999, Math.max(1, Date.now() - tsNum)));
      }
      if (payload?.rev === undefined || payload.rev !== revRef.current) {
        if (pushDebounceRef.current) clearTimeout(pushDebounceRef.current);
        pushDebounceRef.current = setTimeout(() => {
          loadBoard({ force: true });
        }, 80);
      }
    });

    es.onerror = () => {
      if (!mountedRef.current) return;
      setPushState("fallback");
    };

    return () => {
      es.close();
      if (pushDebounceRef.current) {
        clearTimeout(pushDebounceRef.current);
        pushDebounceRef.current = null;
      }
    };
  }, [pushEnabled, isTabHidden, isUnauthorized, loadBoard]);

  useEffect(() => {
    if (isTabHidden) return undefined;
    const intervalMs = !pushEnabled
      ? POLL_INTERVAL_MS
      : pushState === "connected"
        ? SAFETY_POLL_MS
        : FALLBACK_POLL_MS;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      loadBoard({ useSinceRev: true });
    }, intervalMs);
    return () => clearInterval(timer);
  }, [isTabHidden, pushEnabled, pushState, loadBoard]);

  const handleTogglePush = useCallback((nextEnabled) => {
    const val = Boolean(nextEnabled);
    setPushEnabled(val);
    setPushState(val ? "connecting" : "disabled");
    try {
      localStorage.setItem(PUSH_STORAGE_KEY, String(val));
    } catch {
    }
  }, []);

  const handleAction = useCallback(
    async (payload) => {
      try {
        const res = await fetch(ENDPOINT, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          return {
            ok: false,
            error:
              typeof data?.error === "string" && data.error.trim()
                ? data.error.trim()
                : `Request failed (HTTP ${res.status})`,
          };
        }
        if (data?.setup && typeof data.setup === "object") {
          setupFetchedRef.current = true;
          setSetup(data.setup);
        }
        await loadBoard({ force: true });
        return { ok: true, data };
      } catch {
        return { ok: false, error: "Network error communicating with /api/native-agents." };
      }
    },
    [loadBoard]
  );

  const handleSweep = useCallback(async () => {
    if (sweeping) return;
    setSweeping(true);
    try {
      await handleAction({ action: "agent.sweep" });
    } finally {
      if (mountedRef.current) setSweeping(false);
    }
  }, [sweeping, handleAction]);

  const knownProjects = useMemo(() => {
    const set = new Set();
    for (const a of board.agents) {
      if (a.project_root) set.add(a.project_root);
    }
    for (const r of board.rooms) {
      if (r.project_root) set.add(r.project_root);
    }
    for (const e of board.events) {
      if (e.project_root) set.add(e.project_root);
    }
    if (board.settings?.project_root) {
      set.add(board.settings.project_root);
    }
    return [...set].sort();
  }, [board]);

  const activeAgentsCount = useMemo(
    () =>
      board.agents.filter(
        (a) => a.status !== "done" && a.status !== "completed" && a.status !== "stale"
      ).length,
    [board.agents]
  );
  const openRoomsCount = useMemo(
    () => board.rooms.filter((r) => r.status !== "closed").length,
    [board.rooms]
  );

  const projectFilterOptions = [
    { value: "", label: "All Projects" },
    ...knownProjects.map((root) => ({
      value: root,
      label: projectLabel(root),
    })),
  ];

  return (
    <div className="max-w-7xl mx-auto space-y-4 min-w-0">
      <Card padding="md">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-3 min-w-0">
            <div className="size-10 rounded-[10px] bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[20px]">groups</span>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg font-semibold text-text-main">
                  Agent Board &amp; Meeting Room
                </h2>
                <Badge
                  variant={
                    isTabHidden
                      ? "warning"
                      : pushEnabled && pushState === "connected"
                        ? "success"
                        : !pushEnabled
                          ? "info"
                          : "warning"
                  }
                  size="sm"
                  icon={
                    isTabHidden
                      ? "pause_circle"
                      : pushEnabled && pushState === "connected"
                        ? "bolt"
                        : "sync"
                  }
                >
                  {isTabHidden
                    ? "Paused"
                    : pushEnabled && pushState === "connected"
                      ? pushLatencyMs
                        ? `Push Live · ${pushLatencyMs}ms`
                        : "Push Live"
                      : !pushEnabled
                        ? "Polling 2s"
                        : "Fallback 3s"}
                </Badge>
                <Badge variant="info" size="sm" icon="smart_toy">
                  {activeAgentsCount} active
                </Badge>
                {board.conflicts.length > 0 && (
                  <Badge variant="error" size="sm" icon="warning">
                    {board.conflicts.length} {board.conflicts.length === 1 ? "Conflict" : "Conflicts"}
                  </Badge>
                )}
                <Badge variant="default" size="sm" icon="forum">
                  {openRoomsCount} open {openRoomsCount === 1 ? "room" : "rooms"}
                </Badge>
              </div>
              <p className="text-xs text-text-muted mt-0.5">
                Track active coding agents, planned vs actual file edits, conflict warnings, and meeting rooms.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap shrink-0">
            <div className="w-48">
              <Select
                aria-label="Filter by project"
                value={selectedProject}
                onChange={(e) => setSelectedProject(e.target.value)}
                options={projectFilterOptions}
                placeholder="All Projects"
              />
            </div>
            <Link
              href="/dashboard/prompts"
              className="inline-flex items-center gap-1.5 h-9 px-3 rounded-[8px] border border-border bg-surface-2 hover:border-primary/50 text-xs font-semibold text-text-main transition-colors"
            >
              <span className="material-symbols-outlined text-[16px] text-primary">forum</span>
              Prompt Vault
            </Link>
            <Button
              type="button"
              variant="secondary"
              size="md"
              icon="refresh"
              loading={refreshing}
              onClick={() => loadBoard({ manual: true })}
            >
              Refresh
            </Button>
          </div>
        </div>
      </Card>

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
                  {errorMessage || "Authentication is required to view the Agent Board."}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Link
                href="/login"
                className="inline-flex items-center justify-center h-8 px-3 text-xs font-semibold rounded-[8px] bg-brand-500 hover:bg-brand-600 text-white transition-colors"
              >
                Sign In
              </Link>
              <Button type="button" variant="secondary" size="sm" onClick={() => loadBoard({ manual: true })}>
                Retry
              </Button>
            </div>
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
            <Button type="button" variant="secondary" size="sm" icon="refresh" onClick={() => loadBoard({ manual: true })}>
              Retry
            </Button>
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
                  {errorMessage || "Failed to load /api/native-agents."}
                </p>
              </div>
            </div>
            <Button type="button" variant="secondary" size="sm" icon="refresh" onClick={() => loadBoard({ manual: true })}>
              Retry
            </Button>
          </div>
        </Card>
      )}

      {!hasLoaded && status === "loading" ? (
        <BoardSkeleton />
      ) : (
        status !== "unauthorized" && (
          <div className="space-y-4">
            <AgentOfficeStage
              agents={board.agents}
              claims={board.claims}
              events={board.events}
              conflicts={board.conflicts}
              rooms={board.rooms}
              now={now}
              onAction={handleAction}
              shadowBackups={board.shadowBackups}
              selectedProject={selectedProject}
            />

            <AgentSetupPanel
              setup={setup}
              transportMode={pushEnabled ? "sse" : "polling"}
              pushState={pushEnabled ? pushState : "disabled"}
              pushLatencyMs={pushLatencyMs}
              onTogglePush={handleTogglePush}
              onAction={handleAction}
              onSweep={handleSweep}
              sweeping={sweeping}
            />

            <AgentsTable
              agents={board.agents}
              claims={board.claims}
              events={board.events}
              antigravityLeases={board.antigravityLeases}
              now={now}
            />

            {board.agents.length > 0 && (
              <Card padding="sm">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-xs font-semibold text-text-muted">
                    Session Prompt Histories
                  </span>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {board.agents.map((agent) => {
                      const sid = agent.session_id || agent.sessionId;
                      if (!sid) return null;
                      return (
                        <Link
                          key={sid}
                          href={`/dashboard/prompts?sessionId=${encodeURIComponent(sid)}`}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[8px] border border-border-subtle bg-surface-2 hover:border-primary/50 text-xs text-text-main transition-colors"
                          title={sid}
                        >
                          <span className="material-symbols-outlined text-[14px] text-primary">forum</span>
                          <span className="font-mono max-w-[140px] truncate">{sid}</span>
                          <span className="text-text-muted">Prompts</span>
                        </Link>
                      );
                    })}
                  </div>
                </div>
              </Card>
            )}

            <FileMapPanel
              agents={board.agents}
              claims={board.claims}
              conflicts={board.conflicts}
              events={board.events}
              onAction={handleAction}
            />

            <DriftPanel
              drift={board.drift}
              selectedProject={selectedProject}
            />

            <AgentCoordinationPanel selectedProject={selectedProject} />

            <AgentWorkflowToolsPanel selectedProject={selectedProject} />

            <MeetingRoomsPanel
              rooms={board.rooms}
              agents={board.agents}
              selectedProject={selectedProject}
              onAction={handleAction}
              now={now}
            />

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <ShadowBackupsPanel
                shadowBackups={board.shadowBackups}
                onAction={handleAction}
                now={now}
              />

              <EventTimeline events={board.events} now={now} />
            </div>

            <AuditLogPanel
              auditEvents={board.auditEvents}
              onAction={handleAction}
              now={now}
            />

            <ProjectSettingsForm
              key={`${selectedProject}|${board.settings?.project_root || ""}|${board.settings?.updated_at || 0}`}
              settings={board.settings}
              knownProjects={knownProjects}
              selectedProject={selectedProject}
              onSelectProject={setSelectedProject}
              onAction={handleAction}
            />
          </div>
        )
      )}
    </div>
  );
}
