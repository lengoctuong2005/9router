"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Badge, Button, Card } from "@/shared/components";
import { cn } from "@/shared/utils/cn";

const ENDPOINT = "/api/native-hooks";
const BATCH_CHUNK_SIZE = 100;

const GROUP_DISPLAY_NAMES = {
  claude: "Claude Code",
  "antigravity:antigravity-core": "Antigravity Core",
  "antigravity:orca-status": "Antigravity Orca",
  gemini: "Gemini CLI",
  hermes: "Hermes",
  "hermes:gateway": "Hermes Gateway",
};

function getGroupDisplayName(groupKey) {
  if (GROUP_DISPLAY_NAMES[groupKey]) return GROUP_DISPLAY_NAMES[groupKey];
  if (typeof groupKey === "string" && groupKey.startsWith("hermes:")) {
    return `Hermes (${groupKey.slice("hermes:".length)})`;
  }
  return groupKey;
}

function normalizeHooksPayload(payload) {
  if (!payload || !Array.isArray(payload.hooks)) return null;
  const hooks = payload.hooks
    .filter((item) => item && typeof item.id === "string" && item.id.trim().length > 0)
    .map((item) => ({
      id: item.id.trim(),
      source: typeof item.source === "string" ? item.source.trim() : "",
      profile: typeof item.profile === "string" ? item.profile.trim() : "",
      groupKey:
        typeof item.groupKey === "string" && item.groupKey.trim()
          ? item.groupKey.trim()
          : typeof item.source === "string" && item.source.trim()
            ? item.source.trim()
            : "other",
      event: typeof item.event === "string" ? item.event.trim() : "",
      matcher: typeof item.matcher === "string" ? item.matcher.trim() : "",
      label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : item.id.trim(),
      commandPreview: typeof item.commandPreview === "string" ? item.commandPreview.trim() : "",
      timeout: typeof item.timeout === "number" && Number.isFinite(item.timeout) ? item.timeout : null,
      enabled: Boolean(item.enabled),
      dryRun: Boolean(item.dryRun),
      category: typeof item.category === "string" ? item.category.trim().toLowerCase() : "automation",
      scriptExists: item.scriptExists !== false,
      toggleable: item.toggleable !== false && item.toggle !== false,
      failClosed: Boolean(item.failClosed),
    }));

  const rawSummary = payload.summary && typeof payload.summary === "object" ? payload.summary : null;
  const summary = {
    total: typeof rawSummary?.total === "number" ? rawSummary.total : hooks.length,
    enabled:
      typeof rawSummary?.enabled === "number"
        ? rawSummary.enabled
        : hooks.filter((h) => h.enabled).length,
    disabled:
      typeof rawSummary?.disabled === "number"
        ? rawSummary.disabled
        : hooks.filter((h) => !h.enabled).length,
    securityEnabled:
      typeof rawSummary?.securityEnabled === "number"
        ? rawSummary.securityEnabled
        : hooks.filter((h) => h.category === "security" && h.enabled).length,
    missingTimeout:
      typeof rawSummary?.missingTimeout === "number"
        ? rawSummary.missingTimeout
        : hooks.filter((h) => h.timeout == null).length,
    missingScript:
      typeof rawSummary?.missingScript === "number"
        ? rawSummary.missingScript
        : hooks.filter((h) => h.scriptExists === false).length,
    dryRun:
      typeof rawSummary?.dryRun === "number"
        ? rawSummary.dryRun
        : hooks.filter((h) => h.dryRun).length,
  };

  const auditEvents = Array.isArray(payload.auditEvents) ? payload.auditEvents : [];

  return { hooks, summary, auditEvents };
}

export default function NativeHooksPage() {
  const [hooks, setHooks] = useState([]);
  const [auditEvents, setAuditEvents] = useState([]);
  const [summary, setSummary] = useState({
    total: 0,
    enabled: 0,
    disabled: 0,
    securityEnabled: 0,
    missingTimeout: 0,
    missingScript: 0,
    dryRun: 0,
  });
  const [status, setStatus] = useState("loading");
  const [errorMessage, setErrorMessage] = useState("");
  const [pendingTarget, setPendingTarget] = useState(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [expandedGroups, setExpandedGroups] = useState(() => new Set());

  const mountedRef = useRef(false);
  const pendingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const loadAbortRef = useRef(null);
  const confirmAbortRef = useRef(null);
  const initializedExpandRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
      confirmAbortRef.current?.abort();
    };
  }, []);

  const applyErrorResponse = useCallback(async (res, fallbackMessage, seq) => {
    const errBody = await res.json().catch(() => ({}));
    if (!mountedRef.current || seq !== requestSeqRef.current) return;

    const apiError =
      typeof errBody?.error === "string" && errBody.error.trim() ? errBody.error.trim() : "";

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

  const loadHooks = useCallback(async () => {
    if (pendingRef.current) return null;

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setStatus("offline");
      setErrorMessage("Browser is offline. Reconnect to reach the local 9Router server.");
      return null;
    }

    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setErrorMessage("");
    setStatus("loading");

    try {
      const res = await fetch(ENDPOINT, {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });

      if (!mountedRef.current || seq !== requestSeqRef.current) return null;

      if (!res.ok) {
        await applyErrorResponse(res, `Failed to load lifecycle hooks (HTTP ${res.status}).`, seq);
        return null;
      }

      const data = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== requestSeqRef.current) return null;

      const normalized = normalizeHooksPayload(data);
      if (!normalized) {
        setStatus("failed");
        setErrorMessage("Failed to parse lifecycle hooks response.");
        return null;
      }

      if (!initializedExpandRef.current && normalized.hooks.length > 0) {
        const distinctGroups = new Set(normalized.hooks.map((item) => item.groupKey));
        setExpandedGroups(distinctGroups.size <= 4 ? distinctGroups : new Set());
        initializedExpandRef.current = true;
      }

      setHooks(normalized.hooks);
      setSummary(normalized.summary);
      setAuditEvents(normalized.auditEvents);
      setStatus(normalized.hooks.length === 0 ? "empty" : "ready");
      return normalized.hooks;
    } catch (error) {
      if (error?.name === "AbortError" || !mountedRef.current || seq !== requestSeqRef.current) {
        return null;
      }
      setStatus("offline");
      setErrorMessage("Unable to reach 9Router server. Check that the server is running and try again.");
      return null;
    }
  }, [applyErrorResponse]);

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => active && loadHooks());
    return () => {
      active = false;
    };
  }, [loadHooks]);

  useEffect(() => {
    const handleOffline = () => {
      if (pendingRef.current || !mountedRef.current) return;
      setStatus("offline");
      setErrorMessage("Network connection lost. Waiting to reconnect.");
    };
    const handleOnline = () => {
      if (pendingRef.current || !mountedRef.current) return;
      loadHooks();
    };
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, [loadHooks]);

  const handleToggle = async (hook) => {
    if (!hook?.id || hook.toggleable === false || pendingRef.current) return;

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setStatus("offline");
      setErrorMessage("Cannot update hook state while offline.");
      return;
    }

    pendingRef.current = true;
    loadAbortRef.current?.abort();
    confirmAbortRef.current?.abort();
    const controller = new AbortController();
    confirmAbortRef.current = controller;
    const seq = ++requestSeqRef.current;

    const nextEnabled = !Boolean(hook.enabled);
    setPendingTarget(`hook:${hook.id}`);
    setErrorMessage("");

    try {
      const postRes = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ id: hook.id, enabled: Boolean(nextEnabled) }),
        signal: controller.signal,
      });

      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      if (!postRes.ok) {
        await applyErrorResponse(postRes, `Failed to update ${hook.label} (HTTP ${postRes.status}).`, seq);
        return;
      }

      const confirmRes = await fetch(ENDPOINT, {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });

      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      if (!confirmRes.ok) {
        await applyErrorResponse(
          confirmRes,
          `Failed to confirm updated state for ${hook.label} (HTTP ${confirmRes.status}).`,
          seq
        );
        return;
      }

      const confirmData = await confirmRes.json().catch(() => null);
      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      const confirmed = normalizeHooksPayload(confirmData);
      if (!confirmed) {
        setStatus("failed");
        setErrorMessage("Confirmation fetch returned an invalid hooks payload.");
        return;
      }

      setHooks(confirmed.hooks);
      setSummary(confirmed.summary);
      setAuditEvents(confirmed.auditEvents);
      const confirmedHook = confirmed.hooks.find((item) => item.id === hook.id);
      if (!confirmedHook || Boolean(confirmedHook.enabled) !== nextEnabled) {
        setStatus("failed");
        setErrorMessage(`State confirmation failed for ${hook.label}.`);
        return;
      }

      setStatus(confirmed.hooks.length === 0 ? "empty" : "ready");
    } catch (error) {
      if (error?.name === "AbortError" || !mountedRef.current || seq !== requestSeqRef.current) {
        return;
      }
      setStatus("offline");
      setErrorMessage("Server is offline or unreachable. Changes could not be confirmed.");
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) {
        setPendingTarget(null);
      }
    }
  };

  const handleToggleDryRun = async (hook) => {
    if (!hook?.id || hook.toggleable === false || pendingRef.current) return;

    pendingRef.current = true;
    loadAbortRef.current?.abort();
    confirmAbortRef.current?.abort();
    const controller = new AbortController();
    confirmAbortRef.current = controller;
    const seq = ++requestSeqRef.current;

    const nextDryRun = !Boolean(hook.dryRun);
    setPendingTarget(`dryrun:${hook.id}`);
    setErrorMessage("");

    try {
      const postRes = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ id: hook.id, dryRun: Boolean(nextDryRun) }),
        signal: controller.signal,
      });

      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      if (!postRes.ok) {
        await applyErrorResponse(postRes, `Failed to toggle dry-run for ${hook.label} (HTTP ${postRes.status}).`, seq);
        return;
      }

      const confirmRes = await fetch(ENDPOINT, {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      if (confirmRes.ok) {
        const confirmData = await confirmRes.json().catch(() => null);
        const confirmed = normalizeHooksPayload(confirmData);
        if (confirmed && mountedRef.current) {
          setHooks(confirmed.hooks);
          setSummary(confirmed.summary);
          setAuditEvents(confirmed.auditEvents);
        }
      }
    } catch (error) {
      if (error?.name === "AbortError" || !mountedRef.current || seq !== requestSeqRef.current) {
        return;
      }
      setStatus("offline");
      setErrorMessage("Server is offline or unreachable. Dry-run state could not be confirmed.");
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) {
        setPendingTarget(null);
      }
    }
  };

  const handleGroupToggle = async (group) => {
    if (!group || group.toggleableIds.length === 0 || pendingRef.current) return;

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setStatus("offline");
      setErrorMessage("Cannot update group hooks while offline.");
      return;
    }

    pendingRef.current = true;
    loadAbortRef.current?.abort();
    confirmAbortRef.current?.abort();
    const controller = new AbortController();
    confirmAbortRef.current = controller;
    const seq = ++requestSeqRef.current;

    const nextEnabled = group.toggleableEnabledInGroup < group.toggleableIds.length;
    setPendingTarget(`group:${group.groupKey}`);
    setErrorMessage("");

    try {
      for (let offset = 0; offset < group.toggleableIds.length; offset += BATCH_CHUNK_SIZE) {
        const chunk = group.toggleableIds.slice(offset, offset + BATCH_CHUNK_SIZE);
        const postRes = await fetch(ENDPOINT, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ ids: chunk, enabled: Boolean(nextEnabled) }),
          signal: controller.signal,
        });

        if (!mountedRef.current || seq !== requestSeqRef.current) return;

        if (!postRes.ok) {
          await applyErrorResponse(
            postRes,
            `Failed to update ${getGroupDisplayName(group.groupKey)} hooks (HTTP ${postRes.status}).`,
            seq
          );
          return;
        }
      }

      const confirmRes = await fetch(ENDPOINT, {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });

      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      if (!confirmRes.ok) {
        await applyErrorResponse(
          confirmRes,
          `Failed to confirm updated state for ${getGroupDisplayName(group.groupKey)} (HTTP ${confirmRes.status}).`,
          seq
        );
        return;
      }

      const confirmData = await confirmRes.json().catch(() => null);
      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      const confirmed = normalizeHooksPayload(confirmData);
      if (!confirmed) {
        setStatus("failed");
        setErrorMessage("Confirmation fetch returned an invalid hooks payload.");
        return;
      }

      setHooks(confirmed.hooks);
      setSummary(confirmed.summary);
      setAuditEvents(confirmed.auditEvents);
      setStatus(confirmed.hooks.length === 0 ? "empty" : "ready");
    } catch (error) {
      if (error?.name === "AbortError" || !mountedRef.current || seq !== requestSeqRef.current) {
        return;
      }
      setStatus("offline");
      setErrorMessage("Server is offline or unreachable. Changes could not be confirmed.");
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) {
        setPendingTarget(null);
      }
    }
  };

  const hookGroups = useMemo(() => {
    const map = new Map();
    for (const hook of hooks) {
      let group = map.get(hook.groupKey);
      if (!group) {
        group = {
          groupKey: hook.groupKey,
          displayName: getGroupDisplayName(hook.groupKey),
          hooks: [],
          allIds: [],
          toggleableIds: [],
          toggleableEnabledInGroup: 0,
          enabledInGroup: 0,
          totalInGroup: 0,
        };
        map.set(hook.groupKey, group);
      }
      group.hooks.push(hook);
      group.allIds.push(hook.id);
      group.totalInGroup += 1;
      if (hook.enabled) group.enabledInGroup += 1;
      if (hook.toggleable !== false) {
        group.toggleableIds.push(hook.id);
        if (hook.enabled) group.toggleableEnabledInGroup += 1;
      }
    }
    return Array.from(map.values()).sort((a, b) => a.displayName.localeCompare(b.displayName));
  }, [hooks]);

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const hasSearch = trimmedQuery.length > 0;

  const filteredGroups = useMemo(() => {
    return hookGroups
      .map((group) => {
        const matchingHooks = group.hooks.filter((hook) => {
          if (statusFilter === "enabled" && !hook.enabled) return false;
          if (statusFilter === "disabled" && hook.enabled) return false;
          if (statusFilter === "security" && hook.category !== "security") return false;
          if (statusFilter === "hermes" && hook.source !== "hermes") return false;
          if (!hasSearch) return true;
          return (
            hook.label.toLowerCase().includes(trimmedQuery) ||
            hook.event.toLowerCase().includes(trimmedQuery) ||
            hook.matcher.toLowerCase().includes(trimmedQuery) ||
            hook.groupKey.toLowerCase().includes(trimmedQuery) ||
            hook.profile.toLowerCase().includes(trimmedQuery) ||
            hook.commandPreview.toLowerCase().includes(trimmedQuery)
          );
        });
        if (matchingHooks.length === 0) return null;
        return {
          ...group,
          matchingHooks,
        };
      })
      .filter(Boolean);
  }, [hookGroups, statusFilter, hasSearch, trimmedQuery]);

  const toggleGroupCollapse = (groupKey) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  };

  const allVisibleExpanded =
    filteredGroups.length > 0 && filteredGroups.every((group) => expandedGroups.has(group.groupKey));

  const handleToggleExpandAll = () => {
    if (allVisibleExpanded) {
      setExpandedGroups(new Set());
      return;
    }
    setExpandedGroups(new Set(filteredGroups.map((group) => group.groupKey)));
  };

  const enabledCount = useMemo(() => hooks.filter((hook) => hook.enabled).length, [hooks]);
  const warningCount = summary.missingTimeout + summary.missingScript;
  const isGlobalBusy = pendingTarget !== null || status === "loading";

  const consolidation = useMemo(() => {
    const isScriptActive = (needle, eventFilter = null) =>
      hooks.some(
        (h) =>
          h.enabled &&
          (!eventFilter || h.event === eventFilter) &&
          (h.label.includes(needle) || h.commandPreview.includes(needle))
      );

    const guideActive = isScriptActive("hook_9router_guide.py");
    const legacyOverlaps = [
      isScriptActive("hook_user_prompt_router.py") ? "hook_user_prompt_router.py" : null,
      isScriptActive("compact_handoff.py", "UserPromptSubmit") ? "compact_handoff.py (UserPromptSubmit)" : null,
      isScriptActive("auto_mode_router.py") ? "auto_mode_router.py" : null,
    ].filter(Boolean);

    const counts = { claude: 0, antigravity: 0, gemini: 0, hermes: 0 };
    for (const h of hooks) {
      if (!h.enabled) continue;
      if (h.groupKey === "claude" || h.source === "claude") counts.claude += 1;
      else if (h.groupKey.startsWith("antigravity") || h.source === "antigravity") counts.antigravity += 1;
      else if (h.groupKey === "gemini" || h.source === "gemini") counts.gemini += 1;
      else if (h.groupKey.startsWith("hermes") || h.source === "hermes") counts.hermes += 1;
    }

    return { guideActive, legacyOverlaps, counts };
  }, [hooks]);

  return (
    <div className="max-w-4xl mx-auto space-y-4">
      <Card padding="md">
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-3 min-w-0">
            <div className="size-10 rounded-[10px] bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[20px]">webhook</span>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg font-semibold text-text-main">Hooks</h2>
                {hooks.length > 0 && (
                  <>
                    <Badge variant="default" size="sm">
                      {enabledCount} / {hooks.length} enabled
                    </Badge>
                    <Badge variant="default" size="sm">
                      {hookGroups.length} {hookGroups.length === 1 ? "group" : "groups"}
                    </Badge>
                    {warningCount > 0 && (
                      <Badge variant="warning" size="sm" icon="warning">
                        {summary.missingTimeout > 0 && `${summary.missingTimeout} no timeout`}
                        {summary.missingTimeout > 0 && summary.missingScript > 0 ? " · " : ""}
                        {summary.missingScript > 0 && `${summary.missingScript} missing script`}
                      </Badge>
                    )}
                  </>
                )}
              </div>
              <p className="text-xs text-text-muted mt-0.5">
                Inspect and toggle Claude Code, Antigravity, and Gemini lifecycle hooks.
              </p>
            </div>
          </div>

          <Button
            type="button"
            variant="secondary"
            size="sm"
            icon="refresh"
            loading={status === "loading"}
            disabled={isGlobalBusy}
            onClick={loadHooks}
          >
            Refresh
          </Button>
        </div>
      </Card>

      {hooks.length > 0 && status !== "unauthorized" && (
        <Card padding="md">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-1.5 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  hub
                </span>
                <span className="text-xs font-semibold text-text-main">
                  Cross-Harness Hook Consolidation
                </span>
                <Badge variant={consolidation.guideActive ? "success" : "default"} size="sm">
                  {consolidation.guideActive ? "hook_9router_guide.py active" : "Guide hook inactive"}
                </Badge>
                {consolidation.legacyOverlaps.length > 0 ? (
                  <Badge variant="warning" size="sm">
                    {consolidation.legacyOverlaps.length} legacy overlap
                  </Badge>
                ) : (
                  <Badge variant="success" size="sm">
                    No legacy overlap
                  </Badge>
                )}
              </div>

              <div className="flex items-center gap-2 flex-wrap text-[11px] text-text-muted">
                <span>Active hooks:</span>
                <Badge variant="default" size="sm">claude: {consolidation.counts.claude}</Badge>
                <Badge variant="default" size="sm">antigravity: {consolidation.counts.antigravity}</Badge>
                <Badge variant="default" size="sm">gemini: {consolidation.counts.gemini}</Badge>
                {consolidation.counts.hermes > 0 && (
                  <Badge variant="default" size="sm">hermes: {consolidation.counts.hermes}</Badge>
                )}
                {consolidation.legacyOverlaps.length > 0 && (
                  <span className="font-mono text-amber-400">
                    Overlap: {consolidation.legacyOverlaps.join(", ")}
                  </span>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0 flex-wrap">
              <Link
                href="/dashboard/native-control"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[8px] border border-border bg-surface hover:bg-surface-2 text-xs text-text-main transition-colors"
              >
                <span className="material-symbols-outlined text-[15px] text-primary">tune</span>
                <span>Native Control</span>
              </Link>
              <Link
                href="/dashboard/skills"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[8px] border border-border bg-surface hover:bg-surface-2 text-xs text-text-main transition-colors"
              >
                <span className="material-symbols-outlined text-[15px] text-primary">psychology</span>
                <span>Skills</span>
              </Link>
            </div>
          </div>
        </Card>
      )}

      {status === "loading" && hooks.length === 0 && (
        <Card padding="md" role="status" aria-live="polite" aria-busy="true">
          <div className="flex items-center justify-center gap-3 py-8 text-sm text-text-muted">
            <span className="material-symbols-outlined animate-spin text-[20px] text-primary">
              progress_activity
            </span>
            <span>Loading lifecycle hooks...</span>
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
              disabled={pendingTarget !== null}
              onClick={loadHooks}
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
                  {errorMessage || "Authentication is required to manage lifecycle hooks."}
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
                disabled={pendingTarget !== null}
                onClick={loadHooks}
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
                  {errorMessage || "Failed to communicate with /api/native-hooks."}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon="refresh"
              disabled={pendingTarget !== null}
              onClick={loadHooks}
            >
              Retry
            </Button>
          </div>
        </Card>
      )}

      {status === "empty" && (
        <Card padding="md" role="status">
          <div className="text-center py-8">
            <span className="material-symbols-outlined text-[28px] text-text-muted mb-2 block">
              webhook
            </span>
            <h3 className="text-sm font-semibold text-text-main">No Lifecycle Hooks</h3>
            <p className="text-xs text-text-muted mt-1">
              No Claude Code, Antigravity, or Gemini hooks were found on this host.
            </p>
          </div>
        </Card>
      )}

      {hooks.length > 0 && status !== "unauthorized" && (
        <>
          <Card padding="sm">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="relative flex-1 min-w-0">
                <span className="material-symbols-outlined text-[18px] text-text-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none">
                  search
                </span>
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search hooks, events, matchers, or commands..."
                  aria-label="Search lifecycle hooks"
                  className="w-full h-8 pl-9 pr-3 text-xs rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                />
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <div className="inline-flex items-center rounded-[8px] border border-border bg-surface p-0.5">
                  {[
                    { key: "all", label: "All" },
                    { key: "enabled", label: "Enabled" },
                    { key: "disabled", label: "Disabled" },
                    { key: "security", label: "Security" },
                    { key: "hermes", label: "Hermes" },
                  ].map((pill) => (
                    <button
                      key={pill.key}
                      type="button"
                      onClick={() => setStatusFilter(pill.key)}
                      className={cn(
                        "px-2.5 py-1 text-xs font-medium rounded-[6px] transition-colors cursor-pointer",
                        statusFilter === pill.key
                          ? "bg-primary/15 text-primary"
                          : "text-text-muted hover:text-text-main"
                      )}
                    >
                      {pill.label}
                    </button>
                  ))}
                </div>

                {!hasSearch && filteredGroups.length > 0 && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={handleToggleExpandAll}
                  >
                    {allVisibleExpanded ? "Collapse all" : "Expand all"}
                  </Button>
                )}
              </div>
            </div>
          </Card>

          {filteredGroups.length === 0 ? (
            <Card padding="md" role="status">
              <div className="text-center py-6">
                <p className="text-sm font-medium text-text-main">No matching hooks</p>
                <p className="text-xs text-text-muted mt-1">
                  Adjust your search query or status filter.
                </p>
              </div>
            </Card>
          ) : (
            <div className="space-y-3" role="list" aria-label="Hook Groups">
              {filteredGroups.map((group) => {
                const isExpanded = hasSearch || expandedGroups.has(group.groupKey);
                const isGroupPending = pendingTarget === `group:${group.groupKey}`;
                const isGroupReadOnly = group.toggleableIds.length === 0;
                const allGroupEnabled =
                  !isGroupReadOnly && group.toggleableEnabledInGroup === group.toggleableIds.length;

                return (
                  <Card key={group.groupKey} padding="none" role="listitem">
                    <div className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-surface-2/40 transition-colors">
                      <button
                        type="button"
                        onClick={() => toggleGroupCollapse(group.groupKey)}
                        aria-expanded={isExpanded}
                        className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[18px] text-text-muted shrink-0">
                          {isExpanded ? "expand_more" : "chevron_right"}
                        </span>
                        <span className="text-sm font-semibold text-text-main truncate">
                          {group.displayName}
                        </span>
                        <Badge
                          variant={group.enabledInGroup > 0 ? "success" : "default"}
                          size="sm"
                        >
                          {group.enabledInGroup} / {group.totalInGroup}
                        </Badge>
                        {isGroupReadOnly && (
                          <Badge variant="default" size="sm">
                            Read-only
                          </Badge>
                        )}
                      </button>

                      <button
                        type="button"
                        role="switch"
                        aria-checked={allGroupEnabled}
                        aria-label={`Toggle all hooks in ${group.displayName}`}
                        aria-busy={isGroupPending}
                        disabled={isGlobalBusy || isGroupReadOnly}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleGroupToggle(group);
                        }}
                        className={cn(
                          "relative inline-flex w-11 h-6 shrink-0 cursor-pointer rounded-full",
                          "transition-colors duration-200 ease-in-out",
                          "focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40",
                          allGroupEnabled ? "bg-brand-500" : "bg-surface-3",
                          (isGlobalBusy || isGroupReadOnly) && "opacity-50 cursor-not-allowed"
                        )}
                      >
                        <span
                          className={cn(
                            "pointer-events-none inline-block size-5 mt-0.5 rounded-full bg-white shadow-sm",
                            "transform transition duration-200 ease-in-out",
                            allGroupEnabled ? "translate-x-5" : "translate-x-0.5"
                          )}
                        />
                      </button>
                    </div>

                    {isExpanded && (
                      <div
                        className="divide-y divide-border-subtle border-t border-border-subtle"
                        role="list"
                        aria-label={`${group.displayName} hooks`}
                      >
                        {group.matchingHooks.map((hook) => {
                          const isPending = pendingTarget === `hook:${hook.id}`;
                          const isReadOnly = hook.toggleable === false;
                          return (
                            <div
                              key={hook.id}
                              role="listitem"
                              className="flex items-center justify-between gap-4 px-4 py-3 pl-10 hover:bg-surface-2/40 transition-colors"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span
                                    id={`native-hook-label-${hook.id}`}
                                    className="text-sm font-medium text-text-main"
                                  >
                                    {hook.label}
                                  </span>
                                  {hook.profile && (
                                    <Badge variant="info" size="sm">
                                      {hook.profile}
                                    </Badge>
                                  )}
                                  {hook.event && (
                                    <Badge variant="default" size="sm">
                                      {hook.event}
                                    </Badge>
                                  )}
                                  {hook.failClosed && (
                                    <Badge variant="warning" size="sm">
                                      Fail-Closed
                                    </Badge>
                                  )}
                                  {isReadOnly && (
                                    <Badge variant="default" size="sm">
                                      Read-only
                                    </Badge>
                                  )}
                                  {hook.category === "security" && (
                                    <Badge variant="warning" size="sm">
                                      Security
                                    </Badge>
                                  )}
                                  {hook.timeout == null && (
                                    <Badge variant="warning" size="sm">
                                      No timeout
                                    </Badge>
                                  )}
                                  {hook.scriptExists === false && (
                                    <Badge variant="warning" size="sm">
                                      Missing script
                                    </Badge>
                                  )}
                                  {hook.timeout != null && (
                                    <span className="text-[11px] font-mono text-text-muted">
                                      {hook.timeout}s
                                    </span>
                                  )}
                                  {hook.dryRun && (
                                    <Badge variant="info" size="sm">
                                      Dry-Run
                                    </Badge>
                                  )}
                                </div>
                                {(hook.matcher || hook.commandPreview) && (
                                  <p className="text-xs font-mono text-text-muted mt-0.5 truncate">
                                    {hook.matcher ? `${hook.matcher} · ` : ""}
                                    {hook.commandPreview}
                                  </p>
                                )}
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                {!isReadOnly && (
                                  <button
                                    type="button"
                                    disabled={isGlobalBusy}
                                    onClick={() => handleToggleDryRun(hook)}
                                    title="Toggle non-blocking audit dry-run mode"
                                    className={cn(
                                      "px-2 py-1 text-[11px] font-medium rounded-[6px] border transition-colors cursor-pointer",
                                      hook.dryRun
                                        ? "border-primary/40 bg-primary/15 text-primary"
                                        : "border-border text-text-muted hover:text-text-main",
                                      isGlobalBusy && "opacity-50 cursor-not-allowed"
                                    )}
                                  >
                                    {pendingTarget === `dryrun:${hook.id}` ? "…" : "Dry-Run"}
                                  </button>
                                )}

                              <button
                                type="button"
                                role="switch"
                                aria-checked={Boolean(hook.enabled)}
                                aria-labelledby={`native-hook-label-${hook.id}`}
                                aria-busy={isPending}
                                disabled={isGlobalBusy || isReadOnly}
                                onClick={() => handleToggle(hook)}
                                className={cn(
                                  "relative inline-flex w-11 h-6 shrink-0 cursor-pointer rounded-full",
                                  "transition-colors duration-200 ease-in-out",
                                  "focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40",
                                  hook.enabled ? "bg-brand-500" : "bg-surface-3",
                                  (isGlobalBusy || isReadOnly) && "opacity-50 cursor-not-allowed"
                                )}
                              >
                                <span
                                  className={cn(
                                    "pointer-events-none inline-block size-5 mt-0.5 rounded-full bg-white shadow-sm",
                                    "transform transition duration-200 ease-in-out",
                                    hook.enabled ? "translate-x-5" : "translate-x-0.5"
                                  )}
                                />
                              </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </>
      )}

      {auditEvents.length > 0 && status !== "unauthorized" && (
        <Card padding="none">
          <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-[18px] text-primary">history</span>
              <h3 className="text-sm font-semibold text-text-main">Recent Hook Audit Events</h3>
            </div>
            <Badge variant="default" size="sm">{auditEvents.length}</Badge>
          </div>
          <div className="divide-y divide-border-subtle">
            {auditEvents.slice(0, 10).map((evt, idx) => (
              <div key={evt.id || `${evt.ts || idx}`} className="px-4 py-2 text-xs flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <span className="font-mono text-text-main">{evt.tool || evt.event || evt.kind || "hook"}</span>
                  {evt.reason && <span className="text-text-muted ml-2 truncate">{evt.reason}</span>}
                </div>
                <Badge variant={evt.verdict === "deny" ? "error" : "default"} size="sm">
                  {evt.verdict || evt.status || "logged"}
                </Badge>
              </div>
            ))}
          </div>
        </Card>
      )}

      <div className="rounded-[10px] border border-border bg-surface px-4 py-3 text-xs text-text-muted">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="font-medium text-text-main">CLI:</span>
          <code className="font-mono text-text-main">9router-hooks list</code>
          <code className="font-mono text-text-main">9router-hooks audit</code>
          <code className="font-mono text-text-main">
            9router-hooks add &lt;claude|gemini|antigravity&gt; &lt;event&gt; -- &lt;command&gt;
          </code>
          <code className="font-mono text-text-main">9router-hooks fix-timeouts</code>
        </div>
      </div>
    </div>
  );
}
