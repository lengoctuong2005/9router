"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Badge, Button, Card } from "@/shared/components";
import { cn } from "@/shared/utils/cn";
import WebPromptLibrary from "./WebPromptLibrary";

const ENDPOINT = "/api/native-prompts";
const DEFAULT_CLIENTS = ["claude-code", "hermes", "gemini-cli", "api"];

function formatTimestamp(ts) {
  if (!ts) return "-";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleString("en-GB", {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatRelative(ts) {
  if (!ts) return "-";
  const ms = new Date(ts).getTime();
  if (!Number.isFinite(ms)) return "-";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function SessionsSkeleton() {
  return (
    <div className="space-y-2" role="status" aria-busy="true">
      {[0, 1, 2, 3].map((i) => (
        <div
          key={i}
          className="p-3 rounded-[10px] border border-border-subtle bg-surface-2 space-y-2"
        >
          <div className="h-4 w-2/3 rounded bg-surface animate-pulse" />
          <div className="h-3 w-1/2 rounded bg-surface animate-pulse" />
        </div>
      ))}
    </div>
  );
}

function TimelineSkeleton() {
  return (
    <div className="space-y-3" role="status" aria-busy="true">
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          className="p-4 rounded-[10px] border border-border-subtle bg-surface-2 space-y-2"
        >
          <div className="h-4 w-1/3 rounded bg-surface animate-pulse" />
          <div className="h-16 w-full rounded bg-surface animate-pulse" />
        </div>
      ))}
    </div>
  );
}

function PromptVaultContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const urlSessionId = searchParams.get("sessionId") || "";

  const [enabled, setEnabled] = useState(true);
  const [totalSessions, setTotalSessions] = useState(0);
  const [totalEntries, setTotalEntries] = useState(0);
  const [sessions, setSessions] = useState([]);
  const [workspaces, setWorkspaces] = useState([]);
  const [clients, setClients] = useState([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState("");

  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [activeOnly, setActiveOnly] = useState(false);
  const [clientFilter, setClientFilter] = useState("all");
  const [workspaceFilter, setWorkspaceFilter] = useState("all");

  const [selectedSessionId, setSelectedSessionId] = useState(urlSessionId);
  const [sessionDetail, setSessionDetail] = useState(null);
  const [entries, setEntries] = useState([]);
  const [entriesLoading, setEntriesLoading] = useState(false);
  const [entriesError, setEntriesError] = useState("");
  const [pinnedOnly, setPinnedOnly] = useState(false);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [confirmDeleteSessionId, setConfirmDeleteSessionId] = useState("");
  const [copiedId, setCopiedId] = useState(null);
  const [importing, setImporting] = useState(false);
  const [togglingEnabled, setTogglingEnabled] = useState(false);
  const [actionBanner, setActionBanner] = useState(null);

  const mountedRef = useRef(false);
  const sessionsAbortRef = useRef(null);
  const detailAbortRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionsAbortRef.current?.abort();
      detailAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchInput);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (urlSessionId) {
      Promise.resolve().then(() => {
        if (mountedRef.current) setSelectedSessionId(urlSessionId);
      });
    }
  }, [urlSessionId]);

  const loadSessions = useCallback(async () => {
    sessionsAbortRef.current?.abort();
    const controller = new AbortController();
    sessionsAbortRef.current = controller;

    setSessionsLoading(true);
    setSessionsError("");

    const params = new URLSearchParams({ view: "sessions" });
    if (debouncedQuery.trim()) params.set("q", debouncedQuery.trim());
    if (clientFilter !== "all") params.set("client", clientFilter);
    if (workspaceFilter !== "all") params.set("workspace", workspaceFilter);
    if (activeOnly) params.set("activeOnly", "1");

    try {
      const res = await fetch(`${ENDPOINT}?${params.toString()}`, {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setSessionsError(body?.error || `Failed to load sessions (HTTP ${res.status}).`);
        setSessionsLoading(false);
        return;
      }
      const data = await res.json();
      if (!mountedRef.current) return;
      const list = Array.isArray(data?.sessions) ? data.sessions : [];
      setEnabled(data?.enabled !== false);
      setTotalSessions(Number(data?.sessionCount ?? data?.totalSessions) || list.length);
      setTotalEntries(Number(data?.entryCount ?? data?.totalEntries) || 0);
      setSessions(list);
      setWorkspaces(Array.isArray(data?.workspaces) ? data.workspaces : []);
      setClients(Array.isArray(data?.clients) ? data.clients : []);
      setSessionsLoading(false);

      setSelectedSessionId((prev) => {
        if (prev && list.some((s) => s.session_id === prev)) return prev;
        if (urlSessionId && list.some((s) => s.session_id === urlSessionId)) return urlSessionId;
        return list[0]?.session_id || "";
      });
    } catch (err) {
      if (err?.name === "AbortError" || !mountedRef.current) return;
      setSessionsError("Unable to reach /api/native-prompts.");
      setSessionsLoading(false);
    }
  }, [debouncedQuery, clientFilter, workspaceFilter, activeOnly, urlSessionId]);

  const loadSessionDetail = useCallback(async () => {
    if (!selectedSessionId) {
      setSessionDetail(null);
      setEntries([]);
      setEntriesLoading(false);
      return;
    }

    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;

    setEntriesLoading(true);
    setEntriesError("");

    const params = new URLSearchParams({ sessionId: selectedSessionId });
    if (debouncedQuery.trim()) params.set("q", debouncedQuery.trim());
    if (pinnedOnly) params.set("pinnedOnly", "1");

    try {
      const res = await fetch(`${ENDPOINT}?${params.toString()}`, {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setEntriesError(body?.error || `Failed to load prompts (HTTP ${res.status}).`);
        setEntriesLoading(false);
        return;
      }
      const data = await res.json();
      if (!mountedRef.current) return;
      setSessionDetail(data?.session || null);
      setEntries(Array.isArray(data?.entries) ? data.entries : []);
      setEntriesLoading(false);
    } catch (err) {
      if (err?.name === "AbortError" || !mountedRef.current) return;
      setEntriesError("Unable to load prompt timeline.");
      setEntriesLoading(false);
    }
  }, [selectedSessionId, debouncedQuery, pinnedOnly]);

  useEffect(() => {
    const timer = setTimeout(() => {
      loadSessions();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadSessions]);

  useEffect(() => {
    const timer = setTimeout(() => {
      loadSessionDetail();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadSessionDetail]);

  const postAction = useCallback(async (payload) => {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `Request failed (HTTP ${res.status})`);
    }
    return data;
  }, []);

  const handleToggleEnabled = async () => {
    if (togglingEnabled) return;
    setTogglingEnabled(true);
    try {
      const data = await postAction({ action: "setEnabled", enabled: !enabled });
      setEnabled(Boolean(data?.enabled));
      setActionBanner({
        type: "success",
        text: data?.enabled ? "Prompt recording resumed." : "Prompt recording paused.",
      });
    } catch (err) {
      setActionBanner({ type: "error", text: err.message });
    } finally {
      if (mountedRef.current) setTogglingEnabled(false);
    }
  };

  const handleImportLegacy = async () => {
    if (importing) return;
    setImporting(true);
    setActionBanner(null);
    try {
      const data = await postAction({ action: "importLegacy" });
      setActionBanner({
        type: "success",
        text: `Imported ${data?.importedSessions ?? 0} sessions and ${data?.importedEntries ?? 0} prompts (${data?.skipped ?? 0} skipped).`,
      });
      await loadSessions();
      await loadSessionDetail();
    } catch (err) {
      setActionBanner({ type: "error", text: err.message });
    } finally {
      if (mountedRef.current) setImporting(false);
    }
  };

  const handleSelectSession = (sessionId) => {
    setSelectedSessionId(sessionId);
    setEditingTitle(false);
    setConfirmDeleteSessionId("");
    router.replace(`/dashboard/prompts?sessionId=${encodeURIComponent(sessionId)}`, { scroll: false });
  };

  const handleRenameSession = async (e) => {
    e.preventDefault();
    if (!selectedSessionId || !titleDraft.trim()) return;
    try {
      await postAction({
        action: "renameSession",
        sessionId: selectedSessionId,
        title: titleDraft.trim(),
      });
      setEditingTitle(false);
      await loadSessions();
      await loadSessionDetail();
    } catch (err) {
      setActionBanner({ type: "error", text: err.message });
    }
  };

  const handleTogglePinSession = async () => {
    if (!sessionDetail) return;
    try {
      await postAction({
        action: sessionDetail.pinned ? "unpinSession" : "pinSession",
        sessionId: sessionDetail.session_id,
      });
      await loadSessions();
      await loadSessionDetail();
    } catch (err) {
      setActionBanner({ type: "error", text: err.message });
    }
  };

  const handleDeleteSession = async (sessionId) => {
    try {
      await postAction({ action: "deleteSession", sessionId });
      setConfirmDeleteSessionId("");
      if (selectedSessionId === sessionId || urlSessionId === sessionId) {
        setSelectedSessionId("");
        setSessionDetail(null);
        setEntries([]);
        router.replace("/dashboard/prompts", { scroll: false });
      }
      await loadSessions();
    } catch (err) {
      setActionBanner({ type: "error", text: err.message });
    }
  };

  const handleExportMarkdown = async () => {
    if (!selectedSessionId) return;
    try {
      const data = await postAction({ action: "exportMarkdown", sessionId: selectedSessionId });
      const blob = new Blob([data?.markdown || ""], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = data?.filename || `prompts-${selectedSessionId}.md`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      setActionBanner({ type: "error", text: err.message });
    }
  };

  const handleTogglePinEntry = async (entry) => {
    try {
      await postAction({
        action: entry.pinned ? "unpin" : "pin",
        id: entry.id,
      });
      await loadSessionDetail();
    } catch (err) {
      setActionBanner({ type: "error", text: err.message });
    }
  };

  const handleDeleteEntry = async (id) => {
    try {
      await postAction({ action: "deleteEntry", id });
      await loadSessions();
      await loadSessionDetail();
    } catch (err) {
      setActionBanner({ type: "error", text: err.message });
    }
  };

  const handleCopyPrompt = async (entry) => {
    try {
      await navigator.clipboard.writeText(entry.prompt_text || "");
      setCopiedId(entry.id);
      setTimeout(() => {
        if (mountedRef.current) setCopiedId((prev) => (prev === entry.id ? null : prev));
      }, 1500);
    } catch {
      setActionBanner({ type: "error", text: "Clipboard access denied." });
    }
  };

  const clientOptions = useMemo(() => {
    const set = new Set([...DEFAULT_CLIENTS, ...clients]);
    return Array.from(set).filter(Boolean).sort();
  }, [clients]);

  return (
    <div className="max-w-7xl mx-auto space-y-4 min-w-0">
      <Card padding="md">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="size-10 rounded-[10px] bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[20px]">forum</span>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg font-semibold text-text-main">Prompt Vault</h2>
                <Badge variant="default" size="sm">
                  {totalSessions} {totalSessions === 1 ? "session" : "sessions"}
                </Badge>
                <Badge variant="default" size="sm">
                  {totalEntries} {totalEntries === 1 ? "prompt" : "prompts"}
                </Badge>
              </div>
              <p className="text-xs text-text-muted mt-0.5">
                Searchable session prompt history with automatic secret redaction.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap shrink-0">
            <button
              type="button"
              aria-pressed={enabled}
              disabled={togglingEnabled}
              onClick={handleToggleEnabled}
              className={cn(
                "inline-flex items-center gap-1.5 h-8 px-3 rounded-[8px] text-xs font-semibold border transition-colors cursor-pointer",
                enabled
                  ? "border-green-500/30 bg-green-500/10 text-green-600 dark:text-green-400"
                  : "border-border bg-surface-2 text-text-muted hover:text-text-main"
              )}
            >
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  enabled ? "bg-green-500 animate-pulse" : "bg-gray-500"
                )}
              />
              {enabled ? "Recording" : "Paused"}
            </button>

            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon="history"
              loading={importing}
              onClick={handleImportLegacy}
            >
              Import Existing History
            </Button>

            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon="refresh"
              loading={sessionsLoading}
              onClick={() => {
                loadSessions();
                loadSessionDetail();
              }}
            >
              Refresh
            </Button>
          </div>
        </div>

        {actionBanner && (
          <div
            role="status"
            className={cn(
              "mt-3 flex items-center justify-between gap-2 px-3 py-2 rounded-[10px] border text-xs",
              actionBanner.type === "error"
                ? "bg-red-500/5 border-red-500/30 text-red-600 dark:text-red-400"
                : "bg-green-500/5 border-green-500/30 text-green-600 dark:text-green-400"
            )}
          >
            <span>{actionBanner.text}</span>
            <button
              type="button"
              onClick={() => setActionBanner(null)}
              className="opacity-70 hover:opacity-100 cursor-pointer"
              aria-label="Dismiss"
            >
              <span className="material-symbols-outlined text-[16px]">close</span>
            </button>
          </div>
        )}
      </Card>

      <WebPromptLibrary />

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <Card padding="md" className="lg:col-span-4 space-y-3 min-w-0">
          <div className="space-y-2">
            <div className="relative">
              <span className="material-symbols-outlined text-[16px] text-text-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none">
                search
              </span>
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search prompts or sessions..."
                className="w-full h-8 pl-8 pr-3 rounded-[8px] bg-bg border border-border text-xs text-text-main placeholder:text-text-muted focus:outline-none focus:border-primary"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <select
                aria-label="Filter by client"
                value={clientFilter}
                onChange={(e) => setClientFilter(e.target.value)}
                className="h-8 px-2 rounded-[8px] bg-bg border border-border text-xs text-text-main focus:outline-none focus:border-primary"
              >
                <option value="all">All Clients</option>
                {clientOptions.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by workspace"
                value={workspaceFilter}
                onChange={(e) => setWorkspaceFilter(e.target.value)}
                className="h-8 px-2 rounded-[8px] bg-bg border border-border text-xs text-text-main focus:outline-none focus:border-primary"
              >
                <option value="all">All Workspaces</option>
                {workspaces.map((w) => (
                  <option key={w} value={w}>
                    {w.split("/").filter(Boolean).pop() || w}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                aria-pressed={activeOnly}
                onClick={() => setActiveOnly((prev) => !prev)}
                className={cn(
                  "h-7 px-2.5 rounded-[8px] text-xs font-medium border transition-colors cursor-pointer",
                  activeOnly
                    ? "border-primary/40 bg-primary/10 text-primary"
                    : "border-border bg-surface-2 text-text-muted hover:text-text-main"
                )}
              >
                {activeOnly ? "Active Only" : "All Sessions"}
              </button>
              <span className="text-[11px] text-text-muted">
                {sessions.length} shown
              </span>
            </div>
          </div>

          {sessionsError ? (
            <div className="p-3 rounded-[10px] border border-red-500/30 bg-red-500/5 text-xs text-red-500">
              {sessionsError}
            </div>
          ) : sessionsLoading && sessions.length === 0 ? (
            <SessionsSkeleton />
          ) : sessions.length === 0 ? (
            <div className="py-8 text-center text-xs text-text-muted">
              No matching prompt sessions found.
            </div>
          ) : (
            <div className="space-y-1.5 max-h-[640px] overflow-y-auto custom-scrollbar pr-1">
              {sessions.map((session) => {
                const selected = session.session_id === selectedSessionId;
                const confirming = confirmDeleteSessionId === session.session_id;
                return (
                  <div
                    key={session.session_id}
                    className={cn(
                      "group rounded-[10px] border p-2.5 transition-colors",
                      selected
                        ? "border-primary/50 bg-primary/5"
                        : "border-border-subtle bg-surface-2 hover:border-border"
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => handleSelectSession(session.session_id)}
                      className="w-full text-left cursor-pointer space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className={cn(
                              "size-2 rounded-full shrink-0",
                              session.isActive ? "bg-green-500" : "bg-text-muted/40"
                            )}
                            title={session.isActive ? "Active session" : "Inactive session"}
                          />
                          <span className="text-xs font-semibold text-text-main truncate">
                            {session.title || session.session_id}
                          </span>
                        </div>
                        {Boolean(session.pinned) && (
                          <span className="material-symbols-outlined text-[14px] text-amber-500 shrink-0">
                            push_pin
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap">
                        {session.client && (
                          <Badge variant="info" size="sm">
                            {session.client}
                          </Badge>
                        )}
                        {(session.workspace_name || session.workspace_path) && (
                          <Badge variant="default" size="sm">
                            {session.workspace_name || session.workspace_path.split("/").filter(Boolean).pop()}
                          </Badge>
                        )}
                        <span className="text-[11px] font-mono text-text-muted ml-auto">
                          {session.prompt_count}
                        </span>
                      </div>
                    </button>

                    <div className="flex items-center justify-between gap-2 mt-1.5 pt-1.5 border-t border-border-subtle/60 text-[11px] text-text-muted">
                      <span>{formatRelative(session.last_prompt_at)}</span>
                      {confirming ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleDeleteSession(session.session_id)}
                            className="text-red-500 font-semibold hover:underline cursor-pointer"
                          >
                            Confirm
                          </button>
                          <span>/</span>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteSessionId("")}
                            className="hover:text-text-main cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteSessionId(session.session_id)}
                          className="opacity-0 group-hover:opacity-100 text-text-muted hover:text-red-500 transition-opacity cursor-pointer"
                          aria-label={`Delete session ${session.title || session.session_id}`}
                        >
                          <span className="material-symbols-outlined text-[14px]">delete</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        <Card padding="md" className="lg:col-span-8 space-y-4 min-w-0">
          {!selectedSessionId ? (
            <div className="py-16 text-center text-sm text-text-muted">
              Select a session on the left to inspect its prompt timeline.
            </div>
          ) : (
            <>
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 pb-3 border-b border-border-subtle">
                <div className="min-w-0 flex-1 space-y-1">
                  {editingTitle ? (
                    <form onSubmit={handleRenameSession} className="flex items-center gap-2">
                      <input
                        type="text"
                        value={titleDraft}
                        onChange={(e) => setTitleDraft(e.target.value)}
                        className="flex-1 h-8 px-2.5 rounded-[8px] bg-bg border border-primary text-sm text-text-main focus:outline-none"
                        autoFocus
                      />
                      <Button type="submit" variant="primary" size="sm">
                        Save
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setEditingTitle(false)}
                      >
                        Cancel
                      </Button>
                    </form>
                  ) : (
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="text-base font-semibold text-text-main truncate">
                        {sessionDetail?.title || selectedSessionId}
                      </h3>
                      <button
                        type="button"
                        onClick={() => {
                          setTitleDraft(sessionDetail?.title || selectedSessionId);
                          setEditingTitle(true);
                        }}
                        className="text-text-muted hover:text-primary cursor-pointer"
                        aria-label="Rename session"
                      >
                        <span className="material-symbols-outlined text-[16px]">edit</span>
                      </button>
                    </div>
                  )}

                  {sessionDetail?.workspace_path && (
                    <p className="text-xs font-mono text-text-muted truncate" title={sessionDetail.workspace_path}>
                      {sessionDetail.workspace_path}
                    </p>
                  )}
                </div>

                <div className="flex items-center gap-2 flex-wrap shrink-0">
                  <button
                    type="button"
                    aria-pressed={pinnedOnly}
                    onClick={() => setPinnedOnly((prev) => !prev)}
                    className={cn(
                      "h-7 px-2.5 rounded-[8px] text-xs font-medium border transition-colors cursor-pointer",
                      pinnedOnly
                        ? "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                        : "border-border bg-surface-2 text-text-muted hover:text-text-main"
                    )}
                  >
                    Pinned Only
                  </button>

                  {sessionDetail && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      icon="push_pin"
                      onClick={handleTogglePinSession}
                    >
                      {sessionDetail.pinned ? "Unpin Session" : "Pin Session"}
                    </Button>
                  )}

                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon="download"
                    onClick={handleExportMarkdown}
                  >
                    Export Markdown
                  </Button>
                </div>
              </div>

              {entriesError ? (
                <div className="p-3 rounded-[10px] border border-red-500/30 bg-red-500/5 text-xs text-red-500">
                  {entriesError}
                </div>
              ) : entriesLoading ? (
                <TimelineSkeleton />
              ) : entries.length === 0 ? (
                <div className="py-12 text-center text-xs text-text-muted">
                  No prompts recorded for this filter.
                </div>
              ) : (
                <div className="space-y-3">
                  {entries.map((entry) => (
                    <div
                      key={entry.id}
                      className="p-3.5 rounded-[10px] border border-border-subtle bg-surface-2 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-mono font-semibold text-primary">
                            #{entry.seq}
                          </span>
                          <span className="text-xs text-text-muted">
                            {formatTimestamp(entry.created_at)}
                          </span>
                          {entry.model && (
                            <Badge variant="default" size="sm">
                              {entry.model}
                            </Badge>
                          )}
                          {Boolean(entry.redacted) && (
                            <Badge variant="warning" size="sm">
                              Redacted
                            </Badge>
                          )}
                          {Boolean(entry.pinned) && (
                            <Badge variant="info" size="sm">
                              Pinned
                            </Badge>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            icon={copiedId === entry.id ? "check" : "content_copy"}
                            onClick={() => handleCopyPrompt(entry)}
                          >
                            {copiedId === entry.id ? "Copied" : "Copy"}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            icon="push_pin"
                            onClick={() => handleTogglePinEntry(entry)}
                          >
                            {entry.pinned ? "Unpin" : "Pin"}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            icon="delete"
                            onClick={() => handleDeleteEntry(entry.id)}
                          >
                            Delete
                          </Button>
                        </div>
                      </div>

                      <pre className="whitespace-pre-wrap break-words font-mono text-xs text-text-main bg-bg p-3 rounded-[8px] border border-border-subtle overflow-x-auto">
                        {entry.prompt_text}
                      </pre>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </Card>
      </div>
    </div>
  );
}

export default function PromptsPage() {
  return (
    <Suspense
      fallback={
        <div className="max-w-7xl mx-auto space-y-4">
          <Card padding="md">
            <div className="h-10 w-56 rounded-[10px] bg-surface-2 animate-pulse" />
          </Card>
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            <Card padding="md" className="lg:col-span-4">
              <SessionsSkeleton />
            </Card>
            <Card padding="md" className="lg:col-span-8">
              <TimelineSkeleton />
            </Card>
          </div>
        </div>
      }
    >
      <PromptVaultContent />
    </Suspense>
  );
}
