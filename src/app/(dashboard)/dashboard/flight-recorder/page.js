"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Badge, Button, Card } from "@/shared/components";
import { cn } from "@/shared/utils/cn";
import RecorderActions from "./RecorderActions";
import {
  DEFAULT_EVENT_LIMIT,
  OBSERVED_EVENT_FIELDS,
  OBSERVED_SESSION_FIELDS,
  buildBundleUrl,
  buildEventsUrl,
  buildSessionsUrl,
  evaluateArenaState,
  getNextKeyboardIndex,
  getSessionId,
  parseEventsResponse,
  parseSessionsResponse,
  pickObservedFields,
} from "./flightRecorderModel";

const VIEW_TABS = [
  { id: "timeline", label: "Dòng thời gian", icon: "timeline" },
  { id: "table", label: "Bảng dữ liệu", icon: "table_rows" },
  { id: "arena", label: "So sánh Arena", icon: "compare_arrows" },
];

function formatObservedTime(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("vi-VN", {
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function getStatusVariant(status) {
  const normalized = String(status || "").toLowerCase();
  if (normalized === "ok" || normalized === "success" || normalized === "completed" || normalized === "200") {
    return "success";
  }
  if (normalized === "error" || normalized === "failed" || normalized === "blocked" || normalized === "403") {
    return "error";
  }
  if (normalized === "partial" || normalized === "warning") {
    return "warning";
  }
  return "default";
}

function FlightRecorderContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialSessionId = searchParams.get("sessionId") || "";

  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsState, setSessionsState] = useState({
    state: "loading",
    sessions: [],
    partial: false,
    enabled: false,
    error: "",
    warning: "",
    arena: null,
    providers: [],
  });

  const [selectedSessionId, setSelectedSessionId] = useState(initialSessionId);
  const [focusedSessionIndex, setFocusedSessionIndex] = useState(-1);

  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsLoadingMore, setEventsLoadingMore] = useState(false);
  const [eventsState, setEventsState] = useState({
    state: "idle",
    events: [],
    partial: false,
    hasMore: false,
    total: null,
    error: "",
    warning: "",
  });

  const [activeTab, setActiveTab] = useState("timeline");
  const [focusedEventIndex, setFocusedEventIndex] = useState(-1);
  const [expandedEventIds, setExpandedEventIds] = useState({});

  const [exportStatus, setExportStatus] = useState({ state: "idle", message: "" });

  const [egressConsent, setEgressConsent] = useState(false);
  const [selectedProviders, setSelectedProviders] = useState([]);
  const [arenaPrompt, setArenaPrompt] = useState("");
  const [arenaRunning, setArenaRunning] = useState(false);
  const [arenaResult, setArenaResult] = useState(null);
  const [arenaError, setArenaError] = useState("");

  const sessionRefs = useRef([]);
  const eventRefs = useRef([]);
  const eventsAbortRef = useRef(null);

  const fetchSessions = useCallback(async (showSpinner = true) => {
    if (showSpinner) {
      setSessionsLoading(true);
    }
    try {
      const res = await fetch(buildSessionsUrl(), { cache: "no-store" });
      let payload = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }
      const parsed = parseSessionsResponse(res.status, payload);
      setSessionsState(parsed);
      if (parsed.sessions.length > 0) {
        const hasInitial = initialSessionId && parsed.sessions.some((s) => getSessionId(s) === initialSessionId);
        if (!hasInitial && selectedSessionId && !parsed.sessions.some((s) => getSessionId(s) === selectedSessionId)) {
          setSelectedSessionId("");
        }
      }
    } catch {
      setSessionsState(parseSessionsResponse(0, null));
    } finally {
      setSessionsLoading(false);
    }
  }, [initialSessionId, selectedSessionId]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(buildSessionsUrl(), { cache: "no-store" });
        let payload = null;
        try {
          payload = await res.json();
        } catch {
          payload = null;
        }
        if (cancelled) return;
        const parsed = parseSessionsResponse(res.status, payload);
        setSessionsState(parsed);
      } catch {
        if (!cancelled) {
          setSessionsState(parseSessionsResponse(0, null));
        }
      } finally {
        if (!cancelled) {
          setSessionsLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const fetchEventsForSession = useCallback(async (sessionId, offset = 0, append = false) => {
    if (!sessionId) return;
    if (eventsAbortRef.current) {
      eventsAbortRef.current.abort();
    }
    const controller = new AbortController();
    eventsAbortRef.current = controller;

    if (append) {
      setEventsLoadingMore(true);
    } else {
      setEventsLoading(true);
      setFocusedEventIndex(-1);
      setExpandedEventIds({});
    }

    try {
      const res = await fetch(
        buildEventsUrl(sessionId, { limit: DEFAULT_EVENT_LIMIT, offset }),
        { cache: "no-store", signal: controller.signal }
      );
      let payload = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }
      const parsed = parseEventsResponse(res.status, payload);
      setEventsState((prev) => {
        if (!append) return parsed;
        return {
          ...parsed,
          events: [...prev.events, ...parsed.events],
          partial: prev.partial || parsed.partial,
        };
      });
    } catch (err) {
      if (err?.name === "AbortError") return;
      setEventsState(parseEventsResponse(0, null));
    } finally {
      setEventsLoading(false);
      setEventsLoadingMore(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedSessionId) return;
    if (sessionsState.state !== "ready" && sessionsState.state !== "partial") return;
    const controller = new AbortController();
    if (eventsAbortRef.current) {
      eventsAbortRef.current.abort();
    }
    eventsAbortRef.current = controller;
    (async () => {
      try {
        const res = await fetch(
          buildEventsUrl(selectedSessionId, { limit: DEFAULT_EVENT_LIMIT, offset: 0 }),
          { cache: "no-store", signal: controller.signal }
        );
        let payload = null;
        try {
          payload = await res.json();
        } catch {
          payload = null;
        }
        const parsed = parseEventsResponse(res.status, payload);
        setEventsState(parsed);
      } catch (err) {
        if (err?.name === "AbortError") return;
        setEventsState(parseEventsResponse(0, null));
      } finally {
        setEventsLoading(false);
        setEventsLoadingMore(false);
      }
    })();
    return () => {
      controller.abort();
    };
  }, [selectedSessionId, sessionsState.state]);

  useEffect(() => {
    return () => {
      if (eventsAbortRef.current) {
        eventsAbortRef.current.abort();
      }
    };
  }, []);

  const handleSelectSession = useCallback(
    (sessionId, index) => {
      if (!sessionId) return;
      setSelectedSessionId(sessionId);
      setFocusedSessionIndex(index);
      setEventsLoading(true);
      setFocusedEventIndex(-1);
      setExpandedEventIds({});
      setExportStatus({ state: "idle", message: "" });
      const params = new URLSearchParams(searchParams.toString());
      params.set("sessionId", sessionId);
      router.replace(`/dashboard/flight-recorder?${params.toString()}`, { scroll: false });
    },
    [router, searchParams]
  );

  const handleSessionListKeyDown = useCallback(
    (e) => {
      const total = sessionsState.sessions.length;
      if (total === 0) return;
      const nextIdx = getNextKeyboardIndex(focusedSessionIndex, e.key, total);
      if (nextIdx !== null) {
        e.preventDefault();
        setFocusedSessionIndex(nextIdx);
        const el = sessionRefs.current[nextIdx];
        if (el && typeof el.focus === "function") el.focus();
        return;
      }
      if ((e.key === "Enter" || e.key === " ") && focusedSessionIndex >= 0 && focusedSessionIndex < total) {
        e.preventDefault();
        const id = getSessionId(sessionsState.sessions[focusedSessionIndex]);
        handleSelectSession(id, focusedSessionIndex);
      }
    },
    [focusedSessionIndex, handleSelectSession, sessionsState.sessions]
  );

  const toggleEventExpanded = useCallback((eventKey) => {
    setExpandedEventIds((prev) => ({
      ...prev,
      [eventKey]: !prev[eventKey],
    }));
  }, []);

  const handleEventListKeyDown = useCallback(
    (e) => {
      const total = eventsState.events.length;
      if (total === 0) return;
      const nextIdx = getNextKeyboardIndex(focusedEventIndex, e.key, total);
      if (nextIdx !== null) {
        e.preventDefault();
        setFocusedEventIndex(nextIdx);
        const el = eventRefs.current[nextIdx];
        if (el && typeof el.focus === "function") el.focus();
        return;
      }
      if ((e.key === "Enter" || e.key === " ") && focusedEventIndex >= 0 && focusedEventIndex < total) {
        e.preventDefault();
        const evt = eventsState.events[focusedEventIndex];
        const key = String(evt?.id || evt?.eventId || evt?.seq || focusedEventIndex);
        toggleEventExpanded(key);
      }
    },
    [eventsState.events, focusedEventIndex, toggleEventExpanded]
  );

  const handleExportBundle = useCallback(async () => {
    if (!selectedSessionId) return;
    setExportStatus({ state: "loading", message: "Đang tạo gói metadata..." });
    try {
      const res = await fetch(buildBundleUrl(selectedSessionId), { cache: "no-store" });
      if (res.status === 403) {
        setExportStatus({ state: "error", message: "Không có quyền xuất metadata (403)." });
        return;
      }
      if (res.status === 503) {
        setExportStatus({ state: "error", message: "Chronos đang tắt, không thể xuất metadata." });
        return;
      }
      if (!res.ok) {
        setExportStatus({
          state: "error",
          message: `Xuất metadata thất bại (${res.status}). Endpoint chưa sẵn sàng hoặc phiên không tồn tại.`,
        });
        return;
      }
      const data = await res.json();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `flight-recorder-${selectedSessionId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setExportStatus({ state: "done", message: "Đã tải xuống metadata an toàn." });
    } catch {
      setExportStatus({ state: "error", message: "Lỗi kết nối khi xuất metadata." });
    }
  }, [selectedSessionId]);

  const selectedSession = useMemo(() => {
    if (!selectedSessionId) return null;
    return sessionsState.sessions.find((s) => getSessionId(s) === selectedSessionId) || null;
  }, [selectedSessionId, sessionsState.sessions]);

  const arenaEvaluation = useMemo(
    () =>
      evaluateArenaState({
        enabled: sessionsState.enabled,
        arenaBackend: sessionsState.arena,
        egressConsent,
        selectedProviders,
      }),
    [sessionsState.enabled, sessionsState.arena, egressConsent, selectedProviders]
  );

  const handleToggleProvider = (providerId) => {
    setEgressConsent(false);
    setSelectedProviders((prev) =>
      prev.includes(providerId) ? prev.filter((id) => id !== providerId) : [...prev, providerId]
    );
  };

  const handleRunArena = async () => {
    if (arenaRunning || !arenaEvaluation.canRun || !selectedProviders.every(id => sessionsState.providers.includes(id))) return;
    const trimmedPrompt = arenaPrompt.trim();
    if (!trimmedPrompt) {
      setArenaError("Cần nhập prompt để chạy so sánh Arena.");
      return;
    }
    setArenaRunning(true);
    setArenaError("");
    setArenaResult(null);
    try {
      setEgressConsent(false);
      const res = await fetch("/api/flight-recorder/arena", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: trimmedPrompt,
          models: selectedProviders,
          consentEgress: true,
        }),
      });
      if (!res.ok) {
        setArenaError(`Yêu cầu Arena thất bại (${res.status}).`);
        return;
      }
      const data = await res.json();
      setArenaResult(data);
    } catch {
      setArenaError("Không thể kết nối backend Arena.");
    } finally {
      setArenaRunning(false);
    }
  };

  return (
    <main className="space-y-4" aria-label="Hộp đen Chronos">
      <Card padding="sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="material-symbols-outlined text-primary text-[22px]">timeline</span>
            <div>
              <h2 className="text-base font-semibold text-text-main">Hộp đen Chronos</h2>
              <p className="text-xs text-text-muted">
                Theo dõi dòng thời gian metadata phiên làm việc và xuất gói chẩn đoán an toàn
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={
                sessionsState.state === "forbidden"
                  ? "error"
                  : sessionsState.state === "disabled"
                    ? "warning"
                    : sessionsState.enabled
                      ? "success"
                      : "default"
              }
              dot
            >
              {sessionsState.state === "forbidden"
                ? "403 Từ chối"
                : sessionsState.state === "disabled"
                  ? "Đang tắt"
                  : sessionsState.enabled
                    ? "Đang bật"
                    : "Đang kiểm tra"}
            </Badge>
            <Button
              variant="secondary"
              size="sm"
              icon="refresh"
              onClick={fetchSessions}
              disabled={sessionsLoading}
            >
              Tải lại
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon="download"
              onClick={handleExportBundle}
              disabled={!selectedSessionId || !sessionsState.enabled || exportStatus.state === "loading"}
            >
              Xuất metadata
            </Button>
          </div>
        </div>
        {exportStatus.message && (
          <p
            role="status"
            aria-live="polite"
            className={cn(
              "mt-2 text-xs",
              exportStatus.state === "error" ? "text-red-500" : "text-text-muted"
            )}
          >
            {exportStatus.message}
          </p>
        )}
      </Card>

      {sessionsState.state === "forbidden" && (
        <Card padding="md" className="border-red-500/40 bg-red-500/5">
          <div role="alert" className="flex items-start gap-3">
            <span className="material-symbols-outlined text-red-500 text-[22px]">gpp_maybe</span>
            <div>
              <h3 className="text-sm font-semibold text-text-main">Không có quyền truy cập (403)</h3>
              <p className="text-xs text-text-muted mt-1">{sessionsState.error}</p>
            </div>
          </div>
        </Card>
      )}

      {sessionsState.state === "disabled" && (
        <Card padding="md" className="border-yellow-500/40 bg-yellow-500/5">
          <div role="status" className="flex items-start gap-3">
            <span className="material-symbols-outlined text-yellow-500 text-[22px]">pause_circle</span>
            <div>
              <h3 className="text-sm font-semibold text-text-main">Chronos đang ở chế độ tắt</h3>
              <p className="text-xs text-text-muted mt-1">
                Không có hoạt động thu thập, ghi dữ liệu hay gọi upstream. Đặt{" "}
                <code className="px-1 py-0.5 rounded bg-surface-2 font-mono text-[11px]">CHRONOS_ENABLED=1</code>{" "}
                khi khởi động máy chủ để bật.
              </p>
              {sessionsState.warning && (
                <p className="text-xs text-text-muted mt-1">{sessionsState.warning}</p>
              )}
            </div>
          </div>
        </Card>
      )}

      {sessionsState.state === "error" && (
        <Card padding="md" className="border-red-500/40 bg-red-500/5">
          <div role="alert" className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <span className="material-symbols-outlined text-red-500 text-[20px]">error</span>
              <span className="text-sm text-text-main">{sessionsState.error}</span>
            </div>
            <Button variant="secondary" size="sm" onClick={fetchSessions}>
              Thử lại
            </Button>
          </div>
        </Card>
      )}

      {sessionsState.partial && (
        <Card padding="xs" className="border-yellow-500/40 bg-yellow-500/5">
          <div role="status" className="flex items-center gap-2 text-xs text-text-main">
            <span className="material-symbols-outlined text-yellow-500 text-[18px]">warning</span>
            <span>
              Dữ liệu một phần: {sessionsState.warning || "Một số bản ghi hoặc trường metadata chưa đầy đủ."}
            </span>
          </div>
        </Card>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <section className="lg:col-span-4 space-y-3" aria-label="Danh sách phiên ghi">
          <Card padding="sm" title="Phiên ghi" subtitle={`${sessionsState.sessions.length} phiên quan sát được`}>
            {sessionsLoading ? (
              <div className="space-y-2" role="status" aria-busy="true" aria-label="Đang tải danh sách phiên">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-14 rounded-[10px] bg-surface-2 animate-pulse" />
                ))}
              </div>
            ) : sessionsState.sessions.length === 0 ? (
              <div role="status" className="py-6 text-center text-xs text-text-muted">
                {sessionsState.state === "empty"
                  ? "Chưa có phiên ghi nào được lưu."
                  : "Không có dữ liệu phiên để hiển thị."}
              </div>
            ) : (
              <ul
                role="listbox"
                aria-label="Chọn phiên ghi bằng phím mũi tên và Enter"
                onKeyDown={handleSessionListKeyDown}
                className="space-y-2 max-h-[540px] overflow-y-auto pr-1"
              >
                {sessionsState.sessions.map((session, idx) => {
                  const id = getSessionId(session);
                  const isSelected = id === selectedSessionId;
                  const observed = pickObservedFields(session, OBSERVED_SESSION_FIELDS);
                  const timeLabel = formatObservedTime(
                    observed.updatedAt || observed.startedAt || observed.createdAt
                  );
                  return (
                    <li key={id || idx} role="presentation">
                      <button
                        ref={(el) => {
                          sessionRefs.current[idx] = el;
                        }}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        onClick={() => handleSelectSession(id, idx)}
                        onFocus={() => setFocusedSessionIndex(idx)}
                        className={cn(
                          "w-full text-left p-3 rounded-[10px] border transition-colors cursor-pointer focus:outline-none focus:ring-2 focus:ring-brand-500/40",
                          isSelected
                            ? "border-primary bg-primary/10"
                            : "border-border-subtle bg-surface-2 hover:border-brand-500/30"
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-text-main truncate">
                            {observed.title || id || "Phiên không tên"}
                          </span>
                          {observed.status && (
                            <Badge variant={getStatusVariant(observed.status)} size="sm">
                              {String(observed.status)}
                            </Badge>
                          )}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-text-muted">
                          {observed.source && <span>{String(observed.source)}</span>}
                          {observed.client && <span>{String(observed.client)}</span>}
                          {observed.model && <span className="font-mono">{String(observed.model)}</span>}
                          {typeof observed.eventCount === "number" && (
                            <span>{observed.eventCount} sự kiện</span>
                          )}
                          {timeLabel && <span>{timeLabel}</span>}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          {sessionsState.enabled && !sessionsState.error && (
            <RecorderActions key={selectedSessionId} session={selectedSession} />
          )}
        </section>

        <section className="lg:col-span-8 space-y-3" aria-label="Chi tiết phiên và dòng thời gian">
          <Card padding="sm">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
              <div role="tablist" aria-label="Chế độ xem Flight Recorder" className="flex items-center gap-1.5">
                {VIEW_TABS.map((tab) => {
                  const active = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      aria-controls={`panel-${tab.id}`}
                      id={`tab-${tab.id}`}
                      onClick={() => setActiveTab(tab.id)}
                      className={cn(
                        "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[8px] text-xs font-medium transition-colors cursor-pointer focus:outline-none focus:ring-2 focus:ring-brand-500/40",
                        active
                          ? "bg-primary/15 text-primary"
                          : "text-text-muted hover:bg-surface-2 hover:text-text-main"
                      )}
                    >
                      <span className="material-symbols-outlined text-[16px]">{tab.icon}</span>
                      {tab.label}
                    </button>
                  );
                })}
              </div>
              {selectedSession && (
                <span className="text-[11px] font-mono text-text-muted truncate max-w-xs">
                  {getSessionId(selectedSession)}
                </span>
              )}
            </div>

            {activeTab !== "arena" && (
              <div
                id={`panel-${activeTab}`}
                role="tabpanel"
                aria-labelledby={`tab-${activeTab}`}
                className="pt-3"
              >
                {!selectedSessionId ? (
                  <div role="status" className="py-10 text-center text-xs text-text-muted">
                    Chọn một phiên ở cột bên trái để tải tối đa {DEFAULT_EVENT_LIMIT} sự kiện metadata.
                  </div>
                ) : eventsLoading ? (
                  <div className="space-y-2" role="status" aria-busy="true" aria-label="Đang tải sự kiện">
                    {[0, 1, 2, 3].map((i) => (
                      <div key={i} className="h-12 rounded-[10px] bg-surface-2 animate-pulse" />
                    ))}
                  </div>
                ) : eventsState.state === "forbidden" ? (
                  <div role="alert" className="p-4 rounded-[10px] bg-red-500/5 border border-red-500/30 text-xs text-red-500">
                    {eventsState.error}
                  </div>
                ) : eventsState.state === "error" ? (
                  <div role="alert" className="p-4 rounded-[10px] bg-red-500/5 border border-red-500/30 flex items-center justify-between gap-2 text-xs text-red-500">
                    <span>{eventsState.error}</span>
                    <Button size="xs" variant="secondary" onClick={() => fetchEventsForSession(selectedSessionId, 0, false)}>
                      Thử lại
                    </Button>
                  </div>
                ) : eventsState.events.length === 0 ? (
                  <div role="status" className="py-10 text-center text-xs text-text-muted">
                    Không có sự kiện nào được ghi nhận cho phiên này.
                  </div>
                ) : activeTab === "timeline" ? (
                  <div className="space-y-2" onKeyDown={handleEventListKeyDown}>
                    {eventsState.partial && (
                      <div role="status" className="p-2.5 rounded-[8px] bg-yellow-500/10 text-xs text-text-main">
                        Dữ liệu sự kiện một phần: {eventsState.warning || "Danh sách đã bị cắt bớt."}
                      </div>
                    )}
                    <ol className="space-y-2" aria-label="Dòng thời gian sự kiện">
                      {eventsState.events.map((evt, idx) => {
                        const observed = pickObservedFields(evt, OBSERVED_EVENT_FIELDS);
                        const eventKey = String(observed.id || observed.eventId || observed.seq || idx);
                        const expanded = Boolean(expandedEventIds[eventKey]);
                        const timeText = formatObservedTime(observed.timestamp || observed.ts || observed.createdAt);
                        return (
                          <li key={eventKey} className="rounded-[10px] border border-border-subtle bg-surface-2">
                            <button
                              ref={(el) => {
                                eventRefs.current[idx] = el;
                              }}
                              type="button"
                              aria-expanded={expanded}
                              onClick={() => toggleEventExpanded(eventKey)}
                              onFocus={() => setFocusedEventIndex(idx)}
                              className="w-full text-left p-3 flex flex-wrap items-center justify-between gap-2 cursor-pointer focus:outline-none focus:ring-2 focus:ring-brand-500/40 rounded-[10px]"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="text-[11px] font-mono text-text-muted">
                                  #{observed.seq ?? idx + 1}
                                </span>
                                <span className="text-xs font-semibold text-text-main truncate">
                                  {observed.eventType || observed.type || observed.kind || observed.stage || "Sự kiện"}
                                </span>
                                {observed.provider && (
                                  <Badge variant="info" size="sm">
                                    {String(observed.provider)}
                                  </Badge>
                                )}
                                {observed.status !== undefined && (
                                  <Badge variant={getStatusVariant(observed.status)} size="sm">
                                    {String(observed.status)}
                                  </Badge>
                                )}
                              </div>
                              <div className="flex items-center gap-2 text-[11px] text-text-muted">
                                {typeof observed.durationMs === "number" && (
                                  <span className="font-mono">{observed.durationMs} ms</span>
                                )}
                                {timeText && <span>{timeText}</span>}
                              </div>
                            </button>
                            {expanded && (
                              <div className="px-3 pb-3 pt-1 border-t border-border-subtle text-xs space-y-1">
                                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1">
                                  {Object.entries(observed).map(([k, v]) => (
                                    <div key={k} className="flex items-baseline gap-2 min-w-0">
                                      <dt className="font-mono text-[11px] text-text-muted shrink-0">{k}:</dt>
                                      <dd className="font-mono text-[11px] text-text-main truncate">{String(v)}</dd>
                                    </div>
                                  ))}
                                </dl>
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ol>
                    {eventsState.hasMore && (
                      <div className="pt-2 flex justify-center">
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={eventsLoadingMore}
                          onClick={() => fetchEventsForSession(selectedSessionId, eventsState.events.length, true)}
                        >
                          Tải thêm sự kiện
                        </Button>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="overflow-x-auto" onKeyDown={handleEventListKeyDown}>
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-border-subtle text-text-muted">
                          <th scope="col" className="py-2 px-2 font-medium">#</th>
                          <th scope="col" className="py-2 px-2 font-medium">Loại</th>
                          <th scope="col" className="py-2 px-2 font-medium">Provider / Model</th>
                          <th scope="col" className="py-2 px-2 font-medium">Trạng thái</th>
                          <th scope="col" className="py-2 px-2 font-medium">Thời lượng</th>
                          <th scope="col" className="py-2 px-2 font-medium">Thời gian</th>
                        </tr>
                      </thead>
                      <tbody>
                        {eventsState.events.map((evt, idx) => {
                          const observed = pickObservedFields(evt, OBSERVED_EVENT_FIELDS);
                          const eventKey = String(observed.id || observed.eventId || observed.seq || idx);
                          const timeText = formatObservedTime(observed.timestamp || observed.ts || observed.createdAt);
                          return (
                            <tr
                              key={eventKey}
                              ref={(el) => {
                                eventRefs.current[idx] = el;
                              }}
                              tabIndex={0}
                              onFocus={() => setFocusedEventIndex(idx)}
                              className="border-b border-border-subtle/60 hover:bg-surface-2 focus:outline-none focus:ring-2 focus:ring-brand-500/40"
                            >
                              <td className="py-2 px-2 font-mono text-text-muted">{observed.seq ?? idx + 1}</td>
                              <td className="py-2 px-2 text-text-main">
                                {observed.eventType || observed.type || observed.kind || observed.stage || "—"}
                              </td>
                              <td className="py-2 px-2 font-mono text-text-muted">
                                {[observed.provider, observed.model].filter(Boolean).join(" / ") || "—"}
                              </td>
                              <td className="py-2 px-2">
                                {observed.status !== undefined ? String(observed.status) : "—"}
                              </td>
                              <td className="py-2 px-2 font-mono text-text-muted">
                                {typeof observed.durationMs === "number" ? `${observed.durationMs} ms` : "—"}
                              </td>
                              <td className="py-2 px-2 text-text-muted">{timeText || "—"}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    {eventsState.hasMore && (
                      <div className="pt-3 flex justify-center">
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={eventsLoadingMore}
                          onClick={() => fetchEventsForSession(selectedSessionId, eventsState.events.length, true)}
                        >
                          Tải thêm sự kiện
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {activeTab === "arena" && (
              <div id="panel-arena" role="tabpanel" aria-labelledby="tab-arena" className="pt-3 space-y-4">
                <div className="p-3 rounded-[10px] border border-border-subtle bg-surface-2 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-text-main">Arena so sánh provider</h3>
                    <Badge variant={arenaEvaluation.backendUsable ? "success" : "warning"} size="sm">
                      {arenaEvaluation.backendUsable ? "Đã cấu hình" : "Chưa khả dụng"}
                    </Badge>
                  </div>
                  <p className="text-xs text-text-muted">{arenaEvaluation.reason || "Chỉ gửi prompt bạn nhập tới các model đã chọn khi bạn bấm chạy."}</p>
                  {sessionsState.arena?.models?.map(entry => <p key={entry.id} className="text-xs text-text-muted"><code>{entry.id}</code>: {entry.ready ? "Đã cấu hình, chưa thử qua mạng" : entry.reason || "Chưa sẵn sàng"}</p>)}
                </div>

                <label className="flex items-start gap-2.5 text-xs text-text-main cursor-pointer">
                  <input
                    type="checkbox"
                    checked={egressConsent}
                    onChange={(e) => setEgressConsent(e.target.checked)}
                    disabled={!arenaEvaluation.backendUsable}
                    className="mt-0.5"
                    aria-label="Đồng ý gửi dữ liệu ra ngoài (egress)"
                  />
                  <span>
                    Tôi xác nhận đồng ý gửi dữ liệu ra ngoài (egress) tới các provider đã chọn. Không tự động sao chép prompt hoặc header nhạy cảm.
                  </span>
                </label>

                {arenaEvaluation.backendUsable && sessionsState.providers.length > 0 && (
                  <fieldset className="space-y-2">
                    <legend className="text-xs font-medium text-text-main">Chọn model so sánh</legend>
                    <div className="flex flex-wrap gap-2">
                      {sessionsState.providers.map((providerId) => (
                        <label
                          key={providerId}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[8px] border border-border-subtle bg-surface-2 text-xs cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={selectedProviders.includes(providerId)}
                            onChange={() => handleToggleProvider(providerId)}
                          />
                          <span className="font-mono">{providerId}</span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                )}

                {arenaEvaluation.backendUsable && (
                  <div className="space-y-1.5">
                    <label htmlFor="arena-prompt-input" className="block text-xs font-medium text-text-main">
                      Prompt so sánh (tối đa 2000 ký tự, tự động lọc secret)
                    </label>
                    <textarea
                      id="arena-prompt-input"
                      rows={3}
                      maxLength={2000}
                      value={arenaPrompt}
                      disabled={arenaRunning}
                      onChange={(e) => { setEgressConsent(false); setArenaPrompt(e.target.value); }}
                      placeholder="Nhập prompt ngắn để so sánh..."
                      className="w-full rounded-[8px] border border-border-subtle bg-surface-2 px-3 py-2 text-xs text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/40"
                    />
                  </div>
                )}

                <div className="flex items-center gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={handleRunArena}
                    disabled={!arenaEvaluation.canRun || !arenaPrompt.trim() || arenaRunning}
                    loading={arenaRunning}
                  >
                    Chạy so sánh Arena
                  </Button>
                </div>

                {arenaError && (
                  <p role="alert" className="text-xs text-red-500">
                    {arenaError}
                  </p>
                )}

                {arenaResult && (
                  <div className="p-3 rounded-[10px] border border-border-subtle bg-surface-2 text-xs font-mono overflow-x-auto">
                    <pre>{JSON.stringify(arenaResult, null, 2)}</pre>
                  </div>
                )}
              </div>
            )}
          </Card>
        </section>
      </div>
    </main>
  );
}

export default function FlightRecorderPage() {
  return (
    <Suspense
      fallback={
        <div role="status" aria-busy="true" className="p-6 text-xs text-text-muted">
          Đang tải Flight Recorder...
        </div>
      }
    >
      <FlightRecorderContent />
    </Suspense>
  );
}
