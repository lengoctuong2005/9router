"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { cn } from "@/shared/utils/cn";

const TopologyGraph = dynamic(() => import("@/shared/components/TopologyGraph"), {
  ssr: false,
  loading: () => (
    <div className="h-[680px] rounded-[14px] border border-border bg-surface p-4 flex flex-col gap-3 animate-pulse">
      <div className="h-9 w-full rounded-lg bg-surface-2" />
      <div className="flex-1 w-full rounded-lg bg-bg-alt" />
    </div>
  ),
});

const QUICK_MODES = ["eco", "code", "hardware", "research", "web", "full"];
const CLAUDE_MODES = ["default", "acceptEdits", "plan", "bypassPermissions"];
const HERMES_APPROVAL_MODES = ["off", "manual", "smart"];

const TOKEN_SAVER_SWITCHES = [
  { field: "rtkEnabled", label: "RTK Compression" },
  { field: "ponytailEnabled", label: "Ponytail Minimalism" },
  { field: "cavemanEnabled", label: "Caveman Mode" },
  { field: "antigravityFilterBypassEnabled", label: "Filter Bypass" },
];

const HYGIENE_LINKS = [
  { href: "/dashboard/native-control", label: "Smart Control" },
  { href: "/dashboard/skills", label: "Knowledge Vault" },
  { href: "/dashboard/native-mcp", label: "MCP Hub" },
  { href: "/dashboard/native-hooks", label: "Hooks" },
  { href: "/dashboard/native-permissions", label: "Permissions" },
  { href: "/dashboard/endpoint", label: "Endpoint" },
];

const LAYER_DOT_COLORS = {
  0: "bg-[#2a78d6] dark:bg-[#3987e5]",
  1: "bg-[#eb6834] dark:bg-[#d95926]",
  2: "bg-[#008300] dark:bg-[#0ca30c]",
  3: "bg-[#eda100] dark:bg-[#c98500]",
  4: "bg-[#1baf7a] dark:bg-[#199e70]",
  5: "bg-[#e87ba4] dark:bg-[#d55181]",
  6: "bg-[#6250d6] dark:bg-[#9085e9]",
};

const SIGNAL_FILTERS = ["all", "traffic", "guide", "control"];

function normalizeHref(href, kind) {
  if (!href) {
    if (kind && ["skills", "agents", "workflows", "plugins", "memory", "prompts", "flaws", "favorites"].includes(kind)) {
      return `/dashboard/skills?tab=${encodeURIComponent(kind)}`;
    }
    return "/dashboard/native-control";
  }
  if (href.startsWith("/dashboard/control")) {
    return href.replace("/dashboard/control", "/dashboard/native-control");
  }
  if (href.startsWith("/dashboard/knowledge")) {
    return href.replace("/dashboard/knowledge", "/dashboard/skills");
  }
  return href;
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatSignalSummary(sig) {
  if (!sig) return "Telemetry synced";
  if (sig.summary) return sig.summary;
  if (sig.skipped || sig.mode || sig.itemCount != null) {
    const prefix = sig.harness ? `${sig.harness} -> ` : "";
    if (sig.skipped) return `${prefix}skipped (${sig.reason || "filtered"})`;
    const parts = [
      `${prefix}${sig.mode || "auto"}`,
      sig.itemCount != null ? `${sig.itemCount} items` : null,
      sig.tokens != null ? `${sig.tokens} tok` : null,
      sig.latencyMs != null ? `${sig.latencyMs}ms` : null,
    ].filter(Boolean);
    return parts.join(" · ");
  }
  if (sig.assetType || sig.assetId) {
    return `inspect ${sig.assetType || "asset"}: ${sig.assetId || ""}`.trim();
  }
  if (sig.model || sig.provider) {
    const parts = [sig.provider, sig.model, sig.latencyMs ? `${sig.latencyMs}ms` : null].filter(Boolean);
    return parts.join(" · ");
  }
  if (sig.action) {
    const detail = sig.detail || sig.target || sig.entityKind || sig.id;
    return `${sig.action}${detail ? `: ${detail}` : ""}`;
  }
  if (sig.name || sig.server || sig.detail) {
    const head = sig.server || sig.source;
    const body = sig.name || sig.detail || sig.status;
    if (head && body) return `${head}: ${body}`;
    return body || head;
  }
  if (sig.promptPreview) return sig.promptPreview;
  return sig.kind || "event";
}

function normalizeSignal(raw, fallbackKind) {
  const ts = raw?.ts || Date.now();
  const kind = raw?.kind || fallbackKind || "activity";
  const filterGroup = kind === "inspect" ? "guide" : kind === "vault-mutate" ? "control" : kind;
  return {
    id: raw?.id || `${kind}-${ts}-${Math.random().toString(36).slice(2, 7)}`,
    ts,
    kind,
    filterGroup,
    summary: formatSignalSummary(raw),
    tokens: raw?.tokens ?? raw?.savedTokens ?? null,
    latencyMs: raw?.latencyMs ?? null,
    provider: raw?.provider ?? null,
    model: raw?.model ?? null,
    harness: raw?.harness ?? null,
  };
}

export default function CommandMeshClient() {
  const [topology, setTopology] = useState(null);
  const [control, setControl] = useState(null);
  const [traffic, setTraffic] = useState({ activeRequests: [], recentRequests: [], errorProvider: null });
  const [liveSignals, setLiveSignals] = useState([]);
  const [signalFilter, setSignalFilter] = useState("all");
  const [connStatus, setConnStatus] = useState("reconnecting");
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState(null);
  const [selectedNodeId, setSelectedNodeId] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pulseMap, setPulseMap] = useState(() => new Map());

  const [guidePrompt, setGuidePrompt] = useState("");
  const [guideResult, setGuideResult] = useState(null);
  const [guideBusy, setGuideBusy] = useState(false);

  const signalFeedRef = useRef(null);
  const esErrorCountRef = useRef(0);
  const graphRef = useRef(null);
  const statsRef = useRef(null);

  const triggerPulse = useCallback((ids) => {
    if (!Array.isArray(ids) || ids.length === 0) return;
    const expiresAt = Date.now() + 4000;
    setPulseMap((prev) => {
      const next = new Map(prev);
      for (const id of ids) {
        if (id) next.set(id, expiresAt);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (pulseMap.size === 0) return undefined;
    const timer = setInterval(() => {
      const now = Date.now();
      setPulseMap((prev) => {
        let changed = false;
        const next = new Map();
        for (const [k, exp] of prev.entries()) {
          if (exp > now) next.set(k, exp);
          else changed = true;
        }
        return changed ? next : prev;
      });
    }, 500);
    return () => clearInterval(timer);
  }, [pulseMap.size]);

  const pulseTargets = useMemo(() => new Set(pulseMap.keys()), [pulseMap]);

  const pushSignal = useCallback((raw, fallbackKind) => {
    const item = normalizeSignal(raw, fallbackKind);
    setLiveSignals((prev) => [item, ...prev].slice(0, 30));
  }, []);

  const fetchAll = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [topoRes, ctrlRes] = await Promise.all([
        fetch("/api/native-topology", { cache: "no-store" }),
        fetch("/api/native-control", { cache: "no-store" }),
      ]);
      if (!topoRes.ok) throw new Error(`Topology HTTP ${topoRes.status}`);
      if (!ctrlRes.ok) throw new Error(`Control HTTP ${ctrlRes.status}`);
      const [topoData, ctrlData] = await Promise.all([topoRes.json(), ctrlRes.json()]);
      setTopology(topoData);
      setControl(ctrlData);
      if (topoData?.traffic) setTraffic(topoData.traffic);
      if (Array.isArray(topoData?.signals) && topoData.signals.length > 0) {
        setLiveSignals(topoData.signals.slice(0, 30).map((s) => normalizeSignal(s, s.kind)));
      }
      setError("");
    } catch (err) {
      setError(err?.message || "Failed to load mission control telemetry");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      fetchAll(true);
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchAll]);

  useEffect(() => {
    let es = null;
    let pollTimer = null;
    let initTimer = null;
    let closed = false;

    const startPollingFallback = () => {
      if (pollTimer) return;
      setConnStatus("poll");
      pollTimer = setInterval(() => {
        fetchAll(true);
      }, 10000);
    };

    if (typeof EventSource === "undefined") {
      initTimer = setTimeout(startPollingFallback, 0);
      return () => {
        if (initTimer) clearTimeout(initTimer);
        if (pollTimer) clearInterval(pollTimer);
      };
    }

    try {
      es = new EventSource("/api/native-topology/stream");

      es.onopen = () => {
        esErrorCountRef.current = 0;
        setConnStatus("live");
      };

      es.addEventListener("snapshot", (ev) => {
        try {
          const data = JSON.parse(ev.data);
          esErrorCountRef.current = 0;
          setConnStatus("live");
          if (data?.topology) setTopology(data.topology);
          if (data?.control) setControl(data.control);
          if (data?.traffic) setTraffic(data.traffic);
          if (Array.isArray(data?.signals)) {
            setLiveSignals(data.signals.slice(0, 30).map((s) => normalizeSignal(s, s.kind)));
          }
          setLoading(false);
          setError("");
        } catch {
        }
      });

      es.addEventListener("traffic", (ev) => {
        try {
          const data = JSON.parse(ev.data);
          setTraffic({
            activeRequests: data.activeRequests || [],
            recentRequests: data.recentRequests || [],
            errorProvider: data.errorProvider || null,
          });
          const latest = data.activeRequests?.[0] || data.recentRequests?.[0];
          if (latest) {
            pushSignal({ ...latest, ts: data.ts || Date.now() }, "traffic");
            if (latest.provider) {
              triggerPulse(["gw:9router", `prov:${latest.provider}`]);
            }
          }
        } catch {
        }
      });

      es.addEventListener("guide", (ev) => {
        try {
          const data = JSON.parse(ev.data);
          const sig = data?.signal || data;
          pushSignal(sig, "guide");
          const targets = ["gw:guide"];
          if (sig?.harness) targets.push(`harness:${sig.harness}`);
          if (sig?.edgeId) targets.push(sig.edgeId);
          triggerPulse(targets);
        } catch {
        }
      });

      es.addEventListener("control", (ev) => {
        try {
          const data = JSON.parse(ev.data);
          const sig = data?.signal || data;
          pushSignal(sig, "control");
          const modeNodeId =
            graphRef.current?.nodes?.find((n) => n.kind === "mode")?.id ||
            `mode:${statsRef.current?.activeMode || "code"}`;
          triggerPulse([modeNodeId, "mcp:hub", "gov:rules", "gov:tokensaver"]);
          fetchAll(true);
        } catch {
        }
      });

      es.addEventListener("activity", (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (Array.isArray(data?.latest)) {
            for (const entry of data.latest.slice(0, 3).reverse()) {
              pushSignal(entry, "activity");
            }
          } else if (data?.latest) {
            pushSignal(data.latest, "activity");
          }
        } catch {
        }
      });

      es.onerror = () => {
        if (closed) return;
        esErrorCountRef.current += 1;
        if (esErrorCountRef.current >= 3) {
          es?.close();
          startPollingFallback();
        } else {
          setConnStatus("reconnecting");
        }
      };
    } catch {
      startPollingFallback();
    }

    return () => {
      closed = true;
      es?.close();
      if (pollTimer) clearInterval(pollTimer);
    };
  }, [fetchAll, pushSignal, triggerPulse]);

  const runControlAction = async (payload, label) => {
    setBusyAction(label);
    setNotice("");
    try {
      const res = await fetch("/api/native-control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      setNotice(`${label} applied`);
      await fetchAll(true);
    } catch (err) {
      setError(err?.message || `Failed to run ${label}`);
    } finally {
      setBusyAction(null);
    }
  };

  const runGuideRouteTest = async (e) => {
    e.preventDefault();
    const q = guidePrompt.trim();
    if (!q) return;
    setGuideBusy(true);
    try {
      const res = await fetch("/api/native-guide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "route", prompt: q }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      setGuideResult(data);
      triggerPulse(["gw:guide"]);
      pushSignal({ kind: "guide", summary: `Route test: ${q.slice(0, 48)}` }, "guide");
    } catch (err) {
      setError(err?.message || "Guide route test failed");
    } finally {
      setGuideBusy(false);
    }
  };

  const nodesMap = useMemo(() => {
    const map = new Map();
    for (const n of topology?.nodes || []) map.set(n.id, n);
    return map;
  }, [topology]);

  const selectedNode = selectedNodeId ? nodesMap.get(selectedNodeId) || null : null;

  const inspectorLinks = useMemo(() => {
    if (!selectedNode || !topology?.edges) return { incoming: [], outgoing: [] };
    const incoming = [];
    const outgoing = [];
    for (const edge of topology.edges) {
      if (edge.to === selectedNode.id) {
        const src = nodesMap.get(edge.from);
        if (src) incoming.push({ edge, node: src });
      }
      if (edge.from === selectedNode.id) {
        const dst = nodesMap.get(edge.to);
        if (dst) outgoing.push({ edge, node: dst });
      }
    }
    return { incoming, outgoing };
  }, [selectedNode, topology, nodesMap]);

  const stats = useMemo(() => {
    const nodes = topology?.nodes || [];
    const s = topology?.summary || {};
    const gwNode = nodesMap.get("gw:9router");
    const guideNode = nodesMap.get("gw:guide");
    const mcpNode = nodesMap.get("mcp:hub");
    const providerNodes = nodes.filter((n) => n.kind === "provider");

    const fallbackActiveConn = providerNodes.reduce((sum, n) => sum + (n.metrics?.active || 0), 0);
    const fallbackTotalConn = providerNodes.reduce((sum, n) => sum + (n.metrics?.total || 0), 0);

    const vaultKinds = new Set([
      "skills",
      "agents",
      "workflows",
      "plugins",
      "memory",
      "prompts",
      "flaws",
      "favorites",
    ]);
    const vaultTotal = nodes
      .filter((n) => vaultKinds.has(n.kind))
      .reduce((sum, n) => sum + Number(n.metrics?.total || 0), 0);

    const claudeStaticTokens =
      s.claudeStaticTokens ??
      control?.staticTokenAudit?.claudeAlwaysLoadedTokens ??
      control?.staticTokenAudit?.totalAlwaysLoadedTokens ??
      s.alwaysLoadedTokens ??
      0;

    const geminiStaticTokens =
      control?.staticTokenAudit?.geminiAlwaysLoadedTokens ??
      Math.max(0, (s.alwaysLoadedTokens ?? 0) - claudeStaticTokens);

    const autoState = control?.auto || {};

    return {
      activeMode: control?.activeMode || "custom",
      autoSwitchEnabled: Boolean(autoState.autoSwitchEnabled ?? control?.autoSwitchEnabled),
      modeLocked: Boolean(autoState.modeLocked),
      autoReapOnSwitch: Boolean(autoState.autoReapOnSwitch),
      ultraLeanMcp: Boolean(
        mcpNode?.metrics?.ultraLeanMcp ?? autoState.ultraLeanMcp ?? control?.mcp?.ultraLeanMcp
      ),
      claudeStaticTokens,
      geminiStaticTokens,
      activeConnections: s.activeConnections ?? fallbackActiveConn,
      totalConnections: s.totalConnections ?? fallbackTotalConn,
      totalProviders: s.totalProviders ?? providerNodes.length,
      totalCombos: s.totalCombos ?? gwNode?.metrics?.combos ?? nodes.filter((n) => n.kind === "combo").length,
      mcpServers: mcpNode?.metrics?.activeServers ?? (control?.mcp?.activeServers?.length || 0),
      mcpServerList: mcpNode?.metrics?.servers || control?.mcp?.activeServers || [],
      mcpLeaks: s.directMcpLeaks ?? mcpNode?.metrics?.leaks ?? 0,
      vaultTotal,
      activeSessions: guideNode?.metrics?.activeSessions ?? 0,
      reclaimableBytes: s.reclaimableBytes ?? 0,
      symlinkLoops: s.symlinkLoops ?? 0,
    };
  }, [topology, control, nodesMap]);

  const staticBaseline = 40000;
  const savingsPct = Math.max(
    0,
    Math.round(((staticBaseline - stats.claudeStaticTokens) / staticBaseline) * 100)
  );
  const tokenProgressPct = Math.min(100, Math.round((stats.claudeStaticTokens / staticBaseline) * 100));

  const tokenBudgetColor =
    stats.claudeStaticTokens < 12000
      ? "text-emerald-600 dark:text-emerald-400"
      : stats.claudeStaticTokens <= 20000
      ? "text-amber-600 dark:text-amber-400"
      : "text-rose-600 dark:text-rose-400";

  const harnesses = useMemo(() => {
    const harnessNodes = (topology?.nodes || []).filter((n) => n.layer === 0);
    const hooksTotal = control?.hooks?.total ?? 0;
    const hooksEnabled = control?.hooks?.enabled ?? 0;
    const claudePerm = control?.permissions?.claude?.defaultMode || "default";
    const hermesMode = control?.permissions?.hermes?.approvals?.mode || "smart";

    if (harnessNodes.length > 0) {
      return harnessNodes.map((n) => {
        const id = n.id.toLowerCase();
        const badge = id.includes("claude")
          ? `${hooksEnabled}/${hooksTotal} · ${claudePerm}`
          : id.includes("hermes")
          ? hermesMode
          : n.status === "active"
          ? "Active"
          : "Idle";
        return {
          id: n.id,
          name: n.label,
          subtitle: n.subtitle || (stats.mcpServers > 0 ? "9router-mcp" : "Idle"),
          badge,
          active: n.status === "active",
        };
      });
    }

    return [
      { id: "harness:claude", name: "Claude Code", subtitle: "9router-mcp", badge: `${hooksEnabled}/${hooksTotal}`, active: true },
      { id: "harness:gemini", name: "Antigravity / Gemini", subtitle: "BeforeTool", badge: "Active", active: true },
      { id: "harness:hermes", name: "Hermes", subtitle: "Daemon", badge: hermesMode, active: true },
      { id: "harness:codex", name: "Codex CLI", subtitle: "Gateway", badge: "Ready", active: true },
    ];
  }, [topology, control, stats.mcpServers]);

  const filteredSignals = useMemo(() => {
    if (signalFilter === "all") return liveSignals;
    return liveSignals.filter((s) => (s.filterGroup || s.kind) === signalFilter);
  }, [liveSignals, signalFilter]);

  useEffect(() => {
    graphRef.current = topology;
    statsRef.current = stats;
  }, [topology, stats]);

  const handleSelectNode = useCallback((node) => {
    setSelectedNodeId((prev) => (prev === node.id ? null : node.id));
  }, []);

  const activeRequestCount = traffic?.activeRequests?.length || 0;
  const latestSignal = liveSignals[0] || null;

  const toggleAutoConfigField = (field, nextVal, label) => {
    const autoState = control?.auto || {};
    runControlAction(
      {
        action: "auto.setConfig",
        autoSwitchEnabled: field === "autoSwitchEnabled" ? nextVal : Boolean(autoState.autoSwitchEnabled),
        modeLocked: field === "modeLocked" ? nextVal : Boolean(autoState.modeLocked),
        autoReapOnSwitch: field === "autoReapOnSwitch" ? nextVal : Boolean(autoState.autoReapOnSwitch),
        ultraLeanMcp: field === "ultraLeanMcp" ? nextVal : Boolean(autoState.ultraLeanMcp),
      },
      label
    );
  };

  return (
    <div className="flex flex-col gap-5 pb-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-text-muted">
          <span
            className={cn(
              "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-semibold",
              connStatus === "live"
                ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                : connStatus === "reconnecting"
                ? "bg-amber-500/15 border-amber-500/30 text-amber-600 dark:text-amber-400"
                : "bg-surface-2 border-border text-text-muted"
            )}
          >
            <span
              className={cn(
                "w-2 h-2 rounded-full",
                connStatus === "live"
                  ? "bg-emerald-500 animate-pulse"
                  : connStatus === "reconnecting"
                  ? "bg-amber-500 animate-pulse"
                  : "bg-neutral-400"
              )}
            />
            {connStatus === "live"
              ? activeRequestCount > 0
                ? `LIVE SSE · ${activeRequestCount} active`
                : "LIVE SSE"
              : connStatus === "reconnecting"
              ? "RECONNECTING"
              : "POLL FALLBACK"}
          </span>

          <span className="font-semibold text-text-main">9Router Command Mesh</span>
          {topology?.generatedAt ? (
            <span className="hidden sm:inline text-text-subtle">
              · {new Date(topology.generatedAt).toLocaleTimeString()}
            </span>
          ) : null}
          {notice ? (
            <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
              {notice}
            </span>
          ) : null}
          {error ? (
            <span className="px-2 py-0.5 rounded bg-rose-500/15 text-rose-600 dark:text-rose-400">
              {error}
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => fetchAll(false)}
            disabled={loading}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-surface border border-border text-text-main hover:bg-surface-2 transition-colors cursor-pointer disabled:opacity-50"
          >
            <span className={cn("material-symbols-outlined text-[15px]", loading && "animate-spin")}>
              refresh
            </span>
            Refresh
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="flex flex-col justify-between p-4 rounded-[14px] border border-border bg-surface shadow-[var(--shadow-soft)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-text-muted uppercase tracking-wider">Smart Mode</span>
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] font-mono text-text-muted">
                Auto: {stats.autoSwitchEnabled ? "ON" : "OFF"}
              </span>
              <span className="font-mono text-xs font-semibold px-2 py-0.5 rounded bg-amber-500/15 text-amber-600 dark:text-amber-400">
                {stats.activeMode}
              </span>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-1">
            {QUICK_MODES.map((m) => (
              <button
                key={m}
                type="button"
                disabled={busyAction !== null}
                onClick={() => runControlAction({ action: "mode.apply", modeId: m }, `Mode ${m}`)}
                className={cn(
                  "px-2 py-0.5 rounded text-[10px] font-mono font-medium transition-colors cursor-pointer",
                  stats.activeMode === m
                    ? "bg-primary text-white"
                    : "bg-surface-2 text-text-muted hover:text-text-main"
                )}
              >
                {m}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col justify-between p-4 rounded-[14px] border border-border bg-surface shadow-[var(--shadow-soft)]">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-text-muted uppercase tracking-wider">Static Prefix</span>
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => runControlAction({ action: "ops.optimizeNow" }, "Slim Now")}
              className="px-2 py-0.5 rounded text-[10px] font-medium bg-primary/10 text-primary hover:bg-primary/20 transition-colors cursor-pointer"
            >
              Slim Now
            </button>
          </div>
          <div className="mt-2 flex items-baseline justify-between gap-1.5">
            <div>
              <span className={cn("text-xl font-mono font-bold", tokenBudgetColor)}>
                {stats.claudeStaticTokens.toLocaleString()}
              </span>
              <span className="text-xs font-mono text-text-muted"> tok</span>
            </div>
            <span className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
              -{savingsPct}% vs 40k
            </span>
          </div>
          <div className="mt-2 h-1.5 w-full rounded-full bg-surface-2 overflow-hidden">
            <div
              className="h-full rounded-full bg-emerald-500 transition-all duration-300"
              style={{ width: `${tokenProgressPct}%` }}
            />
          </div>
        </div>

        <Link
          href="/dashboard/providers"
          className="flex flex-col justify-between p-4 rounded-[14px] border border-border bg-surface shadow-[var(--shadow-soft)] hover:border-primary/40 transition-colors"
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-text-muted uppercase tracking-wider">Accounts & Combos</span>
            <span className="material-symbols-outlined text-[16px] text-emerald-500">dns</span>
          </div>
          <div className="mt-2 flex flex-col gap-0.5">
            <span className="text-xl font-mono font-bold text-text-main leading-tight">
              {stats.activeConnections}/{stats.totalConnections}
            </span>
            <span className="text-[11px] font-mono text-text-muted">
              {stats.totalProviders} providers · {stats.totalCombos} combos
            </span>
          </div>
        </Link>

        <Link
          href="/dashboard/native-mcp"
          className="flex flex-col justify-between p-4 rounded-[14px] border border-border bg-surface shadow-[var(--shadow-soft)] hover:border-primary/40 transition-colors"
        >
          <div className="flex items-center justify-between gap-1">
            <span className="text-[11px] font-medium text-text-muted uppercase tracking-wider">MCP Hub</span>
            <div className="flex items-center gap-1">
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                9router_guide
              </span>
              {stats.ultraLeanMcp ? (
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-600 dark:text-amber-400">
                  Lean
                </span>
              ) : null}
            </div>
          </div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-xl font-mono font-bold text-text-main">
              {stats.mcpServers} <span className="text-xs font-normal text-text-muted">active servers</span>
            </span>
            {stats.mcpLeaks > 0 ? (
              <span className="flex items-center gap-1 text-[10px] font-mono text-rose-600 dark:text-rose-400">
                <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse" />
                {stats.mcpLeaks} leaks
              </span>
            ) : (
              <span className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400">
                0 leaks
              </span>
            )}
          </div>
        </Link>

        <Link
          href="/dashboard/skills"
          className="flex flex-col justify-between p-4 rounded-[14px] border border-border bg-surface shadow-[var(--shadow-soft)] hover:border-primary/40 transition-colors"
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-text-muted uppercase tracking-wider">Knowledge Vault</span>
            <span className="material-symbols-outlined text-[16px] text-teal-500">auto_awesome_mosaic</span>
          </div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-xl font-mono font-bold text-text-main">
              {stats.vaultTotal.toLocaleString()}
            </span>
            <span className="text-xs font-mono text-text-muted">indexed</span>
          </div>
        </Link>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded-xl border border-border bg-surface shadow-[var(--shadow-soft)] text-xs font-mono">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <span
            className={cn(
              "px-2 py-0.5 rounded text-[10px] font-semibold shrink-0",
              activeRequestCount > 0
                ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                : "bg-surface-2 text-text-muted"
            )}
          >
            {activeRequestCount > 0 ? `${activeRequestCount} live` : "Idle"}
          </span>
          <span className="text-text-muted truncate">
            {latestSignal
              ? `${new Date(latestSignal.ts).toLocaleTimeString()} · [${latestSignal.kind}] ${latestSignal.summary}${
                  latestSignal.tokens ? ` (${latestSignal.tokens} tok)` : ""
                }`
              : "Listening for routing, guide, and control signals..."}
          </span>
        </div>
        <button
          type="button"
          onClick={() => signalFeedRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" })}
          className="px-2.5 py-1 rounded-md border border-border bg-bg-alt text-[11px] text-text-main hover:bg-surface-2 cursor-pointer shrink-0"
        >
          Live Signal Feed
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <div className={selectedNode ? "lg:col-span-8" : "lg:col-span-12"}>
          <TopologyGraph
            graph={topology}
            selectedNodeId={selectedNodeId}
            onSelectNode={handleSelectNode}
            loading={loading}
            traffic={traffic}
            pulseTargets={pulseTargets}
          />
        </div>

        {selectedNode ? (
          <aside className="lg:col-span-4 rounded-[14px] border border-border bg-surface p-4 shadow-[var(--shadow-soft)] flex flex-col gap-4 max-h-[680px] overflow-y-auto">
            <div className="flex items-start justify-between gap-2 pb-3 border-b border-border">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      "w-2.5 h-2.5 rounded-full shrink-0",
                      LAYER_DOT_COLORS[selectedNode.layer] || LAYER_DOT_COLORS[1]
                    )}
                  />
                  <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-bg-alt border border-border text-text-main font-semibold">
                    {selectedNode.kind}
                  </span>
                  <span
                    className={cn(
                      "text-[10px] font-mono px-1.5 py-0.5 rounded",
                      selectedNode.status === "active"
                        ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                        : "bg-surface-2 text-text-muted"
                    )}
                  >
                    {selectedNode.status}
                  </span>
                </div>
                <h3 className="text-base font-semibold text-text-main mt-1.5 break-words">
                  {selectedNode.label}
                </h3>
                <p className="text-xs text-text-muted">{selectedNode.subtitle}</p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedNodeId(null)}
                className="p-1 rounded-md text-text-muted hover:text-text-main hover:bg-surface-2 cursor-pointer shrink-0"
              >
                <span className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>

            {selectedNode.metrics && Object.keys(selectedNode.metrics).length > 0 ? (
              <div className="grid grid-cols-2 gap-2">
                {Object.entries(selectedNode.metrics).map(([k, v]) => (
                  <div key={k} className="px-2.5 py-2 rounded-lg bg-bg-alt border border-border-subtle">
                    <div className="text-[10px] text-text-muted uppercase truncate">{k}</div>
                    <div className="text-xs font-mono font-semibold text-text-main mt-0.5 truncate">
                      {Array.isArray(v) ? `${v.length} items` : String(v)}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}

            {selectedNode.kind === "mode" ? (
              <div className="flex flex-col gap-2.5 pt-1">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                  Smart Mode & Automation
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {QUICK_MODES.map((m) => (
                    <button
                      key={m}
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => runControlAction({ action: "mode.apply", modeId: m }, `Mode ${m}`)}
                      className={cn(
                        "px-2.5 py-1 rounded-md text-xs font-mono font-medium cursor-pointer transition-colors",
                        stats.activeMode === m
                          ? "bg-primary text-white"
                          : "bg-surface-2 text-text-main hover:bg-surface-3"
                      )}
                    >
                      {m}
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      toggleAutoConfigField("autoSwitchEnabled", !stats.autoSwitchEnabled, "Auto-Switch")
                    }
                    className="flex items-center justify-between px-2.5 py-1.5 rounded-lg border border-border bg-bg-alt text-xs cursor-pointer"
                  >
                    <span>Auto-Switch</span>
                    <span className="font-mono text-[10px]">{stats.autoSwitchEnabled ? "ON" : "OFF"}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      toggleAutoConfigField("ultraLeanMcp", !stats.ultraLeanMcp, "Ultra-Lean MCP")
                    }
                    className="flex items-center justify-between px-2.5 py-1.5 rounded-lg border border-border bg-bg-alt text-xs cursor-pointer"
                  >
                    <span>Ultra-Lean</span>
                    <span className="font-mono text-[10px]">{stats.ultraLeanMcp ? "ON" : "OFF"}</span>
                  </button>
                </div>
              </div>
            ) : null}

            {(selectedNode.id === "gov:tokensaver" ||
              selectedNode.kind === "tokensaver" ||
              selectedNode.kind === "rules" ||
              selectedNode.kind === "hooks") &&
            control?.tokenSaver ? (
              <div className="flex flex-col gap-2 pt-1">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                  Token Saver Controls
                </div>
                <div className="flex flex-col gap-1.5">
                  {TOKEN_SAVER_SWITCHES.map((sw) => {
                    const enabled = Boolean(control.tokenSaver[sw.field]);
                    return (
                      <button
                        key={sw.field}
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() =>
                          runControlAction(
                            { action: "tokenSaver.toggle", field: sw.field, enabled: !enabled },
                            sw.label
                          )
                        }
                        className="flex items-center justify-between px-3 py-2 rounded-lg border border-border bg-bg-alt hover:bg-surface-2 transition-colors cursor-pointer"
                      >
                        <span className="text-xs font-medium text-text-main">{sw.label}</span>
                        <span
                          className={cn(
                            "text-[10px] font-mono px-2 py-0.5 rounded",
                            enabled
                              ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                              : "bg-surface-3 text-text-muted"
                          )}
                        >
                          {enabled ? "ON" : "OFF"}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {(selectedNode.id === "gov:permissions" || selectedNode.kind === "permissions") ? (
              <div className="flex flex-col gap-2.5 pt-1">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                  Permission Quick Modes
                </div>
                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-text-muted">Claude Default Mode</span>
                  <select
                    disabled={busyAction !== null}
                    value={control?.permissions?.claude?.defaultMode || "default"}
                    onChange={(e) =>
                      runControlAction(
                        { action: "permissions.quick", target: "claude.defaultMode", value: e.target.value },
                        "Claude Mode"
                      )
                    }
                    className="px-2.5 py-1.5 rounded-lg border border-border bg-bg-alt text-text-main font-mono text-xs"
                  >
                    {CLAUDE_MODES.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-text-muted">Hermes Approvals Mode</span>
                  <select
                    disabled={busyAction !== null}
                    value={control?.permissions?.hermes?.approvals?.mode || "smart"}
                    onChange={(e) =>
                      runControlAction(
                        { action: "permissions.quick", target: "hermes.approvals.mode", value: e.target.value },
                        "Hermes Approvals"
                      )
                    }
                    className="px-2.5 py-1.5 rounded-lg border border-border bg-bg-alt text-text-main font-mono text-xs"
                  >
                    {HERMES_APPROVAL_MODES.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            ) : null}

            {selectedNode.kind === "mcp" ? (
              <div className="flex flex-col gap-2.5 pt-1">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                    Active MCP Servers ({stats.mcpServerList.length})
                  </span>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      toggleAutoConfigField("ultraLeanMcp", !stats.ultraLeanMcp, "Ultra-Lean MCP")
                    }
                    className={cn(
                      "px-2 py-0.5 rounded text-[10px] font-mono border cursor-pointer",
                      stats.ultraLeanMcp
                        ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                        : "bg-bg-alt border-border text-text-muted"
                    )}
                  >
                    Ultra-Lean: {stats.ultraLeanMcp ? "ON" : "OFF"}
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {stats.mcpServerList.length === 0 ? (
                    <span className="text-xs text-text-subtle">No active servers</span>
                  ) : (
                    stats.mcpServerList.map((srv) => (
                      <span
                        key={typeof srv === "string" ? srv : srv.name || srv.id}
                        className="px-2 py-0.5 rounded-md bg-bg-alt border border-border text-[11px] font-mono text-text-main"
                      >
                        {typeof srv === "string" ? srv : srv.name || srv.id}
                      </span>
                    ))
                  )}
                </div>
              </div>
            ) : null}

            {selectedNode.kind === "guide" ? (
              <div className="flex flex-col gap-2.5 pt-1">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                  Quick Prompt Route Tester
                </div>
                <form onSubmit={runGuideRouteTest} className="flex gap-1.5">
                  <input
                    type="text"
                    value={guidePrompt}
                    onChange={(e) => setGuidePrompt(e.target.value)}
                    placeholder="Test a prompt route..."
                    className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-border bg-bg-alt text-xs text-text-main focus:outline-none focus:border-primary"
                  />
                  <button
                    type="submit"
                    disabled={guideBusy || !guidePrompt.trim()}
                    className="px-2.5 py-1.5 rounded-lg bg-primary text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                  >
                    {guideBusy ? "..." : "Route"}
                  </button>
                </form>
                {guideResult ? (
                  <div className="p-2.5 rounded-lg bg-bg-alt border border-border text-[11px] font-mono text-text-main flex flex-col gap-0.5">
                    <div>
                      {guideResult.skipped
                        ? `Skipped (${guideResult.reason || "filtered"})`
                        : `Matched: ${(guideResult.items || guideResult.matchedAssets || guideResult.assets || []).length} assets`}
                    </div>
                    <div className="text-text-muted">
                      Mode: {guideResult.mode || guideResult.recommendedMode || "auto"}
                      {guideResult.tokens != null ? ` · ${guideResult.tokens} tok` : ""}
                      {guideResult.latencyMs != null ? ` · ${guideResult.latencyMs}ms` : ""}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {(selectedNode.kind === "combo" || selectedNode.kind === "provider") ? (
              <div className="flex flex-col gap-2 pt-1">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                  Recent Live Traffic
                </div>
                <div className="flex flex-col gap-1">
                  {(traffic?.recentRequests || [])
                    .filter((r) => {
                      const provId = selectedNode.id.replace(/^prov:/, "");
                      return selectedNode.kind === "provider"
                        ? r.provider === provId
                        : r.model?.includes(selectedNode.label);
                    })
                    .slice(0, 4)
                    .map((r, i) => (
                      <div
                        key={`${r.model}-${i}`}
                        className="flex items-center justify-between px-2.5 py-1.5 rounded bg-bg-alt border border-border-subtle text-[11px] font-mono"
                      >
                        <span className="truncate text-text-main">{r.model}</span>
                        <span className="text-text-muted shrink-0">{r.account || r.provider}</span>
                      </div>
                    ))}
                  {(traffic?.recentRequests || []).length === 0 ? (
                    <span className="text-xs text-text-subtle">No recent requests captured</span>
                  ) : null}
                </div>
              </div>
            ) : null}

            {selectedNode.layer === 6 ? (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => runControlAction({ action: "ops.optimizeNow" }, "Slim Harness")}
                className="px-3 py-1.5 rounded-lg border border-border bg-bg-alt hover:bg-surface-2 text-xs font-medium text-text-main cursor-pointer"
              >
                Slim Harness Now
              </button>
            ) : null}

            <div className="flex flex-col gap-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                Driven By ({inspectorLinks.incoming.length})
              </div>
              <div className="flex flex-wrap gap-1.5">
                {inspectorLinks.incoming.length === 0 ? (
                  <span className="text-xs text-text-subtle">Root entry node</span>
                ) : (
                  inspectorLinks.incoming.map(({ edge, node }) => (
                    <button
                      key={edge.id}
                      type="button"
                      onClick={() => setSelectedNodeId(node.id)}
                      className="px-2 py-1 rounded-md text-xs bg-surface-2 hover:bg-surface-3 text-text-main transition-colors cursor-pointer"
                    >
                      {node.label}
                    </button>
                  ))
                )}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                Controls / Feeds ({inspectorLinks.outgoing.length})
              </div>
              <div className="flex flex-wrap gap-1.5">
                {inspectorLinks.outgoing.length === 0 ? (
                  <span className="text-xs text-text-subtle">Terminal node</span>
                ) : (
                  inspectorLinks.outgoing.map(({ edge, node }) => (
                    <button
                      key={edge.id}
                      type="button"
                      onClick={() => setSelectedNodeId(node.id)}
                      className="px-2 py-1 rounded-md text-xs bg-surface-2 hover:bg-surface-3 text-text-main transition-colors cursor-pointer"
                    >
                      {node.label}
                    </button>
                  ))
                )}
              </div>
            </div>

            <Link
              href={normalizeHref(selectedNode.href, selectedNode.kind)}
              className="mt-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-primary text-white text-xs font-medium hover:bg-primary-hover transition-colors"
            >
              <span>Open Manager</span>
              <span className="material-symbols-outlined text-[15px]">arrow_forward</span>
            </Link>
          </aside>
        ) : null}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div
          ref={signalFeedRef}
          className="rounded-[14px] border border-border bg-surface p-4 shadow-[var(--shadow-soft)] flex flex-col gap-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-text-muted">
              Live Signal Feed
            </h3>
            <div className="flex items-center gap-1">
              {SIGNAL_FILTERS.map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setSignalFilter(f)}
                  className={cn(
                    "px-2 py-0.5 rounded text-[10px] font-mono capitalize cursor-pointer",
                    signalFilter === f
                      ? "bg-primary text-white"
                      : "bg-bg-alt text-text-muted hover:text-text-main"
                  )}
                >
                  {f}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-1.5 max-h-52 overflow-y-auto pr-1">
            {filteredSignals.length === 0 ? (
              <div className="py-6 text-center text-xs text-text-subtle font-mono">
                No signals recorded yet
              </div>
            ) : (
              filteredSignals.map((sig) => (
                <div
                  key={sig.id}
                  className="flex items-start justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-bg-alt border border-border-subtle text-[11px]"
                >
                  <div className="min-w-0 flex-1">
                    <span className="font-mono text-[10px] uppercase px-1.5 py-0.5 rounded bg-surface-2 text-text-main mr-1.5">
                      {sig.kind}
                    </span>
                    <span className="text-text-main break-words">{sig.summary}</span>
                  </div>
                  <span className="font-mono text-[10px] text-text-subtle shrink-0">
                    {new Date(sig.ts).toLocaleTimeString()}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="rounded-[14px] border border-border bg-surface p-4 shadow-[var(--shadow-soft)] flex flex-col justify-between gap-3">
          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-text-muted">
                Harness & Control Plane
              </h3>
              <Link href="/dashboard/native-permissions" className="text-xs text-primary hover:underline">
                Permissions
              </Link>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {harnesses.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  onClick={() => setSelectedNodeId(h.id)}
                  className="flex flex-col gap-1 px-2.5 py-2 rounded-lg border border-border-subtle bg-bg-alt hover:border-primary/40 text-left cursor-pointer min-w-0"
                >
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span className="text-xs font-medium text-text-main truncate">{h.name}</span>
                    <span
                      className={cn(
                        "w-2 h-2 rounded-full shrink-0",
                        h.active ? "bg-emerald-500" : "bg-text-subtle"
                      )}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-1.5 min-w-0">
                    <span className="text-[10px] font-mono text-text-muted truncate">{h.subtitle}</span>
                    <span
                      className={cn(
                        "text-[10px] font-mono px-1.5 py-0.5 rounded shrink-0 max-w-[125px] truncate",
                        h.active
                          ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                          : "bg-surface-2 text-text-muted"
                      )}
                      title={h.badge}
                    >
                      {h.badge}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="rounded-[14px] border border-border bg-surface p-4 shadow-[var(--shadow-soft)] flex flex-col justify-between gap-3">
          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-text-muted">
                Context Broker & Hygiene Pulse
              </h3>
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-bg-alt border border-border text-text-muted">
                {stats.activeSessions} sessions
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="px-2.5 py-2 rounded-lg bg-bg-alt border border-border-subtle">
                <div className="text-[10px] text-text-muted">Claude / Gemini Prefix</div>
                <div className="text-xs font-mono font-semibold text-text-main mt-0.5">
                  {stats.claudeStaticTokens.toLocaleString()} / {stats.geminiStaticTokens.toLocaleString()}
                </div>
              </div>
              <div className="px-2.5 py-2 rounded-lg bg-bg-alt border border-border-subtle">
                <div className="text-[10px] text-text-muted">Reclaimable</div>
                <div className="text-xs font-mono font-semibold text-text-main mt-0.5">
                  {formatBytes(stats.reclaimableBytes)}
                </div>
              </div>
              <div className="px-2.5 py-2 rounded-lg bg-bg-alt border border-border-subtle">
                <div className="text-[10px] text-text-muted">Symlink Loops</div>
                <div className="text-xs font-mono font-semibold text-text-main mt-0.5">
                  {stats.symlinkLoops}
                </div>
              </div>
              <div className="px-2.5 py-2 rounded-lg bg-bg-alt border border-border-subtle">
                <div className="text-[10px] text-text-muted">Direct MCP Leaks</div>
                <div className="text-xs font-mono font-semibold text-text-main mt-0.5">
                  {stats.mcpLeaks}
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {HYGIENE_LINKS.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                className="px-2 py-1 rounded-md border border-border bg-bg-alt hover:border-primary/40 text-[11px] font-medium text-text-main transition-colors"
              >
                {item.label}
              </Link>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
