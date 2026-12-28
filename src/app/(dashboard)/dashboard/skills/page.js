"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Badge, Card } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import MemoryCuratorPanel from "./components/MemoryCuratorPanel";
import MemoryDbHealthPanel from "./components/MemoryDbHealthPanel";
import MemoryGraphExplorer from "./components/MemoryGraphExplorer";
import MemorySessionSearch from "./components/MemorySessionSearch";
import {
  SKILLS,
  SKILLS_REPO_URL,
  getSkillBlobUrl,
  getSkillRawUrl,
} from "@/shared/constants/skills";

const PAGE_LIMIT = 50;
const BASELINE_STATIC_TOKENS = 40000;

const TABS = [
  { id: "skills", label: "Skills", icon: "auto_fix_high", cssVar: "var(--vault-skills)" },
  { id: "agents", label: "Agents & Flows", icon: "smart_toy", cssVar: "var(--vault-agents)" },
  { id: "rules", label: "Rules & Flaws", icon: "gavel", cssVar: "var(--vault-rules)" },
  { id: "plugins", label: "Plugins", icon: "extension", cssVar: "var(--vault-plugins)" },
  { id: "memory", label: "Memory", icon: "neurology", cssVar: "var(--vault-memory)" },
  { id: "favorites", label: "Favorites & Prompts", icon: "bookmark", cssVar: "var(--vault-favorites)" },
  { id: "endpoints", label: "Endpoints", icon: "hub", cssVar: "var(--vault-endpoints)" },
];

const HARNESS_SLOTS = [
  { id: "claude-cli", label: "Claude CLI", keys: ["claude-cli", "claude", "claudeCli"] },
  { id: "claude-3p", label: "Claude-3p", keys: ["claude-3p", "claude3p", "claude-third-party"] },
  { id: "antigravity", label: "Antigravity", keys: ["antigravity", "gemini", "agy"] },
  { id: "hermes", label: "Hermes", keys: ["hermes"] },
  { id: "opencode", label: "OpenCode", keys: ["opencode", "open-code"] },
];

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatNum(val) {
  return Number(val || 0).toLocaleString();
}

function cleanText(val) {
  if (!val) return "";
  return String(val).replace(/^(?:[|>][+-]?\s*)+/, "").trim();
}

function getHarnessStatuses(hygiene) {
  const coverage = hygiene?.harnessCoverage;
  const leaks = Array.isArray(hygiene?.directMcpLeaks) ? hygiene.directMcpLeaks : [];
  const globalClean = leaks.length === 0;

  return HARNESS_SLOTS.map((slot) => {
    let entry = null;
    if (Array.isArray(coverage)) {
      entry = coverage.find((c) => {
        const key = String(c?.id || c?.harness || c?.name || "").toLowerCase();
        return slot.keys.some((k) => key === k.toLowerCase());
      });
    } else if (coverage && typeof coverage === "object") {
      for (const k of slot.keys) {
        if (coverage[k] !== undefined) {
          entry = coverage[k];
          break;
        }
      }
    }

    if (entry && typeof entry === "object") {
      const leakCount = Number(entry.leakCount ?? entry.leaks ?? (entry.clean === false ? 1 : 0));
      const clean = entry.clean !== undefined ? Boolean(entry.clean) : leakCount === 0;
      return { id: slot.id, label: slot.label, clean, leakCount };
    }

    if (typeof entry === "boolean") {
      return { id: slot.id, label: slot.label, clean: entry, leakCount: entry ? 0 : 1 };
    }

    const slotLeaks = leaks.filter((l) => {
      const hay = String(l?.harness || l?.path || l?.id || "").toLowerCase();
      return slot.keys.some((k) => hay.includes(k.toLowerCase()));
    });

    if (leaks.length > 0 && slotLeaks.length > 0) {
      return { id: slot.id, label: slot.label, clean: false, leakCount: slotLeaks.length };
    }

    return {
      id: slot.id,
      label: slot.label,
      clean: globalClean,
      leakCount: globalClean ? 0 : leaks.length,
    };
  });
}

function CopyButton({ value, label = "Copy", size = "sm" }) {
  const { copied, copy } = useCopyToClipboard(2000);
  return (
    <button
      type="button"
      onClick={() => copy(value)}
      aria-label={`${label}: ${value}`}
      className={`rounded-md bg-primary text-white font-medium hover:bg-primary/90 transition-colors cursor-pointer shrink-0 inline-flex items-center gap-1 ${
        size === "xs" ? "px-2 py-1 text-[11px]" : "px-2.5 py-1.5 text-xs"
      }`}
      title={value}
    >
      <span aria-hidden="true" className="material-symbols-outlined text-[13px]">
        {copied ? "check" : "content_copy"}
      </span>
      {copied ? "Copied!" : label}
    </button>
  );
}

function BuiltinSkillRow({ skill }) {
  const url = getSkillRawUrl(skill.id);
  return (
    <div
      style={{ borderLeftColor: "var(--vault-endpoints)" }}
      className={`lg-surface flex items-start gap-3 p-4 rounded-[14px] border border-l-[3px] shadow-[var(--shadow-soft)] transition-all hover:shadow-[var(--shadow-elevated)] min-w-0 ${
        skill.isEntry
          ? "border-brand-500/40 bg-brand-500/5"
          : "border-border-subtle bg-surface hover:bg-surface-2/60"
      }`}
    >
      <div
        className={`size-9 rounded-[10px] flex items-center justify-center shrink-0 ${
          skill.isEntry ? "bg-primary text-white" : "bg-primary/10 text-primary"
        }`}
      >
        <span className="material-symbols-outlined text-[18px]">{skill.icon}</span>
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <h3 className="font-semibold text-sm text-text-main truncate">{skill.name}</h3>
          {skill.isEntry && <Badge variant="primary" size="sm">START HERE</Badge>}
          {skill.endpoint && (
            <Badge variant="default" size="sm">
              <code className="text-[10px]">{skill.endpoint}</code>
            </Badge>
          )}
        </div>
        <p className="text-xs text-text-muted mt-0.5 line-clamp-2">{skill.description}</p>
        <a
          href={getSkillBlobUrl(skill.id)}
          target="_blank"
          rel="noreferrer"
          className="text-[11px] text-text-muted hover:text-primary mt-1 inline-flex items-center gap-1 break-all"
        >
          {url}
          <span className="material-symbols-outlined text-[12px]">open_in_new</span>
        </a>
      </div>
      <CopyButton value={url} label="Copy link" size="xs" />
    </div>
  );
}

function AssetDrawer({ asset, loading, error, onClose, actionNode }) {
  const isOpen = Boolean(asset || loading || error);

  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="asset-drawer-title"
      className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-[1px]"
    >
      <div
        className="fixed inset-0"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside className="relative z-10 w-full max-w-2xl h-full bg-surface border-l border-border-subtle shadow-2xl flex flex-col min-w-0">
        <div className="p-4 border-b border-border-subtle flex items-start justify-between gap-3 min-w-0">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap min-w-0">
              <h2 id="asset-drawer-title" className="text-base font-semibold text-text-main truncate">
                {loading ? "Loading asset..." : asset?.name || "Asset Inspector"}
              </h2>
              {asset?.type && (
                <Badge variant="primary" size="sm">{asset.type}</Badge>
              )}
              {asset?.sizeBytes !== undefined && (
                <Badge variant="default" size="sm">{formatBytes(asset.sizeBytes)}</Badge>
              )}
              {asset?.estTokens !== undefined && (
                <Badge variant="info" size="sm">~{formatNum(asset.estTokens)} tok</Badge>
              )}
            </div>
            {asset?.path && (
              <div className="mt-1.5 flex items-center gap-2 flex-wrap min-w-0">
                <code className="text-[11px] text-text-muted bg-surface-2 px-2 py-0.5 rounded break-all">
                  {asset.path}
                </code>
                <CopyButton value={asset.path} label="Copy Path" size="xs" />
              </div>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {!loading && asset && (
              <CopyButton value={asset.content || ""} label="Copy Content" size="xs" />
            )}
            {actionNode}
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg border border-border-subtle text-text-muted hover:text-text-main hover:bg-surface-2 cursor-pointer"
              aria-label="Close inspector"
            >
              <span className="material-symbols-outlined text-[18px]">close</span>
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {loading && (
            <div className="py-12 text-center text-sm text-text-muted">Reading file content...</div>
          )}
          {error && (
            <div className="p-3 rounded-lg border border-red-500/30 bg-red-500/10 text-sm text-red-600 dark:text-red-400">
              {error}
            </div>
          )}
          {!loading && asset && (
            <>
              {asset.meta && Object.keys(asset.meta).length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries(asset.meta)
                    .filter(([, v]) => v !== null && v !== undefined && typeof v !== "object")
                    .slice(0, 8)
                    .map(([k, v]) => (
                      <Badge key={k} variant="default" size="sm">
                        {k}: {String(v)}
                      </Badge>
                    ))}
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-text-muted">Content Preview</span>
                <CopyButton value={asset.content || ""} label="Copy Content" size="xs" />
              </div>
              <pre className="p-4 rounded-xl bg-bg border border-border-subtle text-xs font-mono text-text-main whitespace-pre-wrap break-words leading-relaxed overflow-x-auto">
                {asset.content || "(empty)"}
              </pre>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}

function VaultExplorerContent() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const rawUrlTab = searchParams.get("tab") || "skills";

  const { activeTab, agentsSub, rulesSub, favSub, memorySub } = useMemo(() => {
    if (rawUrlTab === "workflows") {
      return { activeTab: "agents", agentsSub: "workflows", rulesSub: "rules", favSub: "favorites", memorySub: "memory" };
    }
    if (rawUrlTab === "flaws") {
      return { activeTab: "rules", agentsSub: "agents", rulesSub: "flaws", favSub: "favorites", memorySub: "memory" };
    }
    if (rawUrlTab === "prompts") {
      return { activeTab: "favorites", agentsSub: "agents", rulesSub: "rules", favSub: "prompts", memorySub: "memory" };
    }
    if (rawUrlTab === "templates") {
      return { activeTab: "endpoints", agentsSub: "agents", rulesSub: "rules", favSub: "favorites", memorySub: "memory" };
    }
    if (rawUrlTab === "graph" || rawUrlTab === "sessions" || rawUrlTab === "db-health" || rawUrlTab === "curator") {
      return { activeTab: "memory", agentsSub: "agents", rulesSub: "rules", favSub: "favorites", memorySub: rawUrlTab };
    }
    const valid = TABS.some((t) => t.id === rawUrlTab);
    return {
      activeTab: valid ? rawUrlTab : "skills",
      agentsSub: "agents",
      rulesSub: "rules",
      favSub: "favorites",
      memorySub: "memory",
    };
  }, [rawUrlTab]);

  const effectiveApiTab = useMemo(() => {
    if (activeTab === "agents") return agentsSub;
    if (activeTab === "rules") return rulesSub;
    if (activeTab === "favorites") return favSub;
    if (activeTab === "memory") return memorySub;
    if (activeTab === "endpoints") return "templates";
    return activeTab;
  }, [activeTab, agentsSub, rulesSub, favSub, memorySub]);

  const activeTabMeta = useMemo(
    () => TABS.find((t) => t.id === activeTab) || TABS[0],
    [activeTab]
  );

  const [overview, setOverview] = useState(null);
  const [control, setControl] = useState(null);
  const [hygiene, setHygiene] = useState(null);
  const [listData, setListData] = useState({ items: [], total: 0, filtered: 0, categories: [], summary: {} });
  const [favData, setFavData] = useState({ globalCount: 0, projectCount: 0, merged: [], directives: [] });
  const [loadingOverview, setLoadingOverview] = useState(true);
  const [loadingList, setLoadingList] = useState(true);
  const [mutatingId, setMutatingId] = useState("");
  const [banner, setBanner] = useState(null);
  const [viewMode, setViewMode] = useState("grid");
  const [refreshNonce, setRefreshNonce] = useState(0);

  const [q, setQ] = useState("");
  const [category, setCategory] = useState("all");
  const [status, setStatus] = useState("all");
  const [offset, setOffset] = useState(0);

  const [favForm, setFavForm] = useState({
    scope: "global",
    category: "general",
    key: "",
    value: "",
    projectDir: "",
  });
  const [favError, setFavError] = useState("");
  const [favSaving, setFavSaving] = useState(false);

  const [drawerAsset, setDrawerAsset] = useState(null);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [drawerError, setDrawerError] = useState("");

  const selectTab = useCallback(
    (tabId, subTab) => {
      setLoadingList(true);
      setListData({ items: [], total: 0, filtered: 0, categories: [], summary: {} });
      setQ("");
      setCategory("all");
      setStatus("all");
      setOffset(0);
      const urlParam = subTab || tabId;
      router.replace(`/dashboard/skills?tab=${encodeURIComponent(urlParam)}`, { scroll: false });
    },
    [router]
  );

  const fetchOverview = useCallback(async (showLoading = false) => {
    if (showLoading) setLoadingOverview(true);
    try {
      const [ovRes, ctrlRes, hygRes] = await Promise.allSettled([
        fetch("/api/native-knowledge?tab=overview", { cache: "no-store" }),
        fetch("/api/native-control", { cache: "no-store" }),
        fetch("/api/native-hygiene", { cache: "no-store" }),
      ]);
      if (ovRes.status === "fulfilled" && ovRes.value.ok) {
        setOverview(await ovRes.value.json());
      }
      if (ctrlRes.status === "fulfilled" && ctrlRes.value.ok) {
        setControl(await ctrlRes.value.json());
      }
      if (hygRes.status === "fulfilled" && hygRes.value.ok) {
        setHygiene(await hygRes.value.json());
      }
    } catch {
    } finally {
      setLoadingOverview(false);
    }
  }, []);

  const fetchTabData = useCallback(async (showLoading = false) => {
    if (
      effectiveApiTab === "graph" ||
      effectiveApiTab === "sessions" ||
      effectiveApiTab === "db-health" ||
      effectiveApiTab === "curator"
    ) {
      setLoadingList(false);
      return;
    }
    if (showLoading) setLoadingList(true);
    try {
      if (effectiveApiTab === "favorites") {
        const res = await fetch("/api/native-knowledge?tab=favorites", { cache: "no-store" });
        const data = await res.json();
        if (res.ok) {
          if (data.overview) setOverview(data.overview);
          setFavData(data.favorites || { globalCount: 0, projectCount: 0, merged: [], directives: [] });
        }
      } else {
        const params = new URLSearchParams({
          tab: effectiveApiTab,
          q,
          category,
          status,
          limit: String(PAGE_LIMIT),
          offset: String(offset),
        });
        const res = await fetch(`/api/native-knowledge?${params.toString()}`, { cache: "no-store" });
        const data = await res.json();
        if (res.ok) {
          setListData(data);
        } else {
          setBanner({ type: "error", text: data.error || "Failed to load items" });
        }
      }
    } catch {
      setBanner({ type: "error", text: "Network error loading knowledge vault" });
    } finally {
      setLoadingList(false);
    }
  }, [effectiveApiTab, q, category, status, offset]);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) fetchOverview();
    });
    return () => {
      cancelled = true;
    };
  }, [fetchOverview]);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) fetchTabData();
    });
    return () => {
      cancelled = true;
    };
  }, [fetchTabData]);

  const openInspector = useCallback(async (type, id) => {
    setDrawerLoading(true);
    setDrawerError("");
    setDrawerAsset(null);
    try {
      const params = new URLSearchParams({ readType: type, readId: id });
      const res = await fetch(`/api/native-knowledge?${params.toString()}`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) {
        setDrawerError(data.error || "Failed to read asset");
      } else {
        setDrawerAsset(data);
      }
    } catch {
      setDrawerError("Network error reading asset");
    } finally {
      setDrawerLoading(false);
    }
  }, []);

  const closeDrawer = useCallback(() => {
    setDrawerAsset(null);
    setDrawerError("");
  }, []);

  const runPostAction = useCallback(
    async (payload, successMsg) => {
      const key = payload.id || payload.pluginId || payload.name || payload.itemId || payload.action;
      setMutatingId(String(key));
      setBanner(null);
      try {
        const res = await fetch("/api/native-knowledge", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) {
          setBanner({ type: "error", text: data.error || "Operation failed" });
          return { ok: false, status: res.status, error: data.error };
        }
        if (data.overview) setOverview(data.overview);
        if (successMsg) {
          setBanner({ type: "success", text: successMsg });
        }
        await Promise.all([fetchTabData(), fetchOverview()]);
        return { ok: true, data };
      } catch {
        setBanner({ type: "error", text: "Network error executing action" });
        return { ok: false };
      } finally {
        setMutatingId("");
      }
    },
    [fetchTabData, fetchOverview]
  );

  const handleToggleAutoConfig = useCallback(
    async (field) => {
      const currentAuto = control?.auto || {};
      const nextAutoSwitch =
        field === "autoSwitchEnabled"
          ? !Boolean(currentAuto.autoSwitchEnabled)
          : Boolean(currentAuto.autoSwitchEnabled);
      const nextAutoReap =
        field === "autoReapOnSwitch"
          ? !Boolean(currentAuto.autoReapOnSwitch)
          : Boolean(currentAuto.autoReapOnSwitch);

      const payload = {
        action: "auto.setConfig",
        autoSwitchEnabled: nextAutoSwitch,
        modeLocked: Boolean(currentAuto.modeLocked),
        autoReapOnSwitch: nextAutoReap,
        ...(typeof currentAuto.ultraLeanMcp === "boolean"
          ? { ultraLeanMcp: currentAuto.ultraLeanMcp }
          : {}),
      };

      setMutatingId(`auto.${field}`);
      setBanner(null);
      try {
        const res = await fetch("/api/native-control", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) {
          setBanner({ type: "error", text: data.error || "Failed to update auto-pilot setting" });
        } else {
          setControl(data);
          setBanner({
            type: "success",
            text:
              field === "autoSwitchEnabled"
                ? `Auto-Mode ${nextAutoSwitch ? "enabled" : "paused"}`
                : `Auto-Reap ${nextAutoReap ? "enabled" : "disabled"}`,
          });
        }
      } catch {
        setBanner({ type: "error", text: "Network error updating auto-pilot setting" });
      } finally {
        setMutatingId("");
      }
    },
    [control]
  );

  const handleTogglePin = useCallback(
    async (type, id, nextPinned) => {
      const res = await runPostAction(
        { action: "asset.togglePin", type, id, pinned: nextPinned },
        `${type === "skill" ? "Skill" : "Agent"} "${id}" ${nextPinned ? "pinned to static" : "moved to on-demand"}`
      );
      if (res.ok && drawerAsset?.id === id) {
        setDrawerAsset((prev) =>
          prev
            ? {
                ...prev,
                meta: { ...(prev.meta || {}), pinned: nextPinned, status: nextPinned ? "active" : "pooled" },
              }
            : null
        );
      }
    },
    [runPostAction, drawerAsset]
  );

  const handleTogglePlugin = useCallback(
    async (pluginId, nextEnabled) => {
      const res = await runPostAction(
        { action: "plugin.toggle", pluginId, enabled: nextEnabled },
        `Plugin "${pluginId.split("@")[0]}" ${nextEnabled ? "enabled static" : "indexed on-demand (0 tok)"}`
      );
      if (res.ok && drawerAsset?.id === pluginId) {
        setDrawerAsset((prev) =>
          prev
            ? {
                ...prev,
                meta: { ...(prev.meta || {}), enabled: nextEnabled, status: nextEnabled ? "enabled" : "disabled" },
              }
            : null
        );
      }
    },
    [runPostAction, drawerAsset]
  );

  const handleToggleRule = useCallback(
    async (item) => {
      const isClaude = item.category === "claude" || item.category === "claude-disabled";
      const isGemini = item.category === "gemini" || item.category === "gemini-disabled";
      if (!isClaude && !isGemini) return;
      const harness = isClaude ? "claude" : "gemini";
      const nextEnabled = item.status !== "active";
      const nextCategory = nextEnabled ? harness : `${harness}-disabled`;
      const nextId = `${nextCategory}/${item.name}`;
      const res = await runPostAction(
        { action: "rule.toggle", harness, name: item.name, enabled: nextEnabled },
        `Rule "${item.name}" (${harness}) ${nextEnabled ? "enabled" : "parked"}`
      );
      if (res.ok && drawerAsset?.id === item.id) {
        setDrawerAsset((prev) =>
          prev
            ? {
                ...prev,
                id: nextId,
                meta: {
                  ...(prev.meta || {}),
                  id: nextId,
                  category: nextCategory,
                  status: nextEnabled ? "active" : "disabled",
                },
              }
            : null
        );
      }
    },
    [runPostAction, drawerAsset]
  );

  const handleQuarantine = useCallback(
    async (kind, itemId, nextQuarantined) => {
      const res = await runPostAction(
        { action: "memory.quarantine", kind, itemId, quarantined: nextQuarantined },
        `${kind === "memory" ? "Memory" : "Prompt"} "${itemId}" ${nextQuarantined ? "quarantined" : "restored"}`
      );
      if (res.ok && drawerAsset?.id === itemId) {
        setDrawerAsset((prev) =>
          prev
            ? {
                ...prev,
                meta: { ...(prev.meta || {}), quarantined: nextQuarantined, status: nextQuarantined ? "quarantined" : "active" },
              }
            : null
        );
      }
    },
    [runPostAction, drawerAsset]
  );

  const handleFavoriteSubmit = async (e) => {
    e.preventDefault();
    setFavError("");
    if (!favForm.key.trim() || !favForm.value.trim()) {
      setFavError("Key and value are required.");
      return;
    }
    setFavSaving(true);
    try {
      const payload = {
        action: "favorite.upsert",
        scope: favForm.scope,
        category: favForm.category.trim() || "general",
        key: favForm.key.trim(),
        value: favForm.value.trim(),
      };
      if (favForm.scope === "project" && favForm.projectDir.trim()) {
        payload.projectDir = favForm.projectDir.trim();
      }
      const res = await fetch("/api/native-knowledge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        setFavError(data.error || `Error ${res.status}`);
      } else {
        if (data.overview) setOverview(data.overview);
        setFavForm((prev) => ({ ...prev, key: "", value: "" }));
        setBanner({ type: "success", text: `Saved ${payload.scope} preference "${payload.key}"` });
        await fetchTabData();
      }
    } catch {
      setFavError("Network error saving preference");
    } finally {
      setFavSaving(false);
    }
  };

  const maxPluginTokens = useMemo(() => {
    if (effectiveApiTab !== "plugins" || !listData.items?.length) return 1;
    return Math.max(1, ...listData.items.map((p) => p.estTokens || 0));
  }, [effectiveApiTab, listData.items]);

  const filteredFavorites = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return (favData.merged || []).filter((item) => {
      if (category !== "all" && item.category !== category) return false;
      if (status !== "all" && item.scope !== status) return false;
      if (ql && !`${item.category} ${item.key} ${item.value} ${item.source}`.toLowerCase().includes(ql)) {
        return false;
      }
      return true;
    });
  }, [favData.merged, q, category, status]);

  const pagedFavorites = useMemo(
    () => filteredFavorites.slice(offset, offset + PAGE_LIMIT),
    [filteredFavorites, offset]
  );

  const filteredDirectives = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return (favData.directives || []).filter((item) => {
      if (category !== "all" && item.category !== category) return false;
      if (status !== "all" && item.scope !== status) return false;
      const text = item.directive_text || item.text || "";
      if (ql && !`${item.scope || ""} ${item.category || ""} ${item.polarity || ""} ${text}`.toLowerCase().includes(ql)) {
        return false;
      }
      return true;
    });
  }, [favData.directives, q, category, status]);

  const filteredBuiltinSkills = useMemo(() => {
    const ql = q.trim().toLowerCase();
    if (!ql) return SKILLS;
    return SKILLS.filter((skill) =>
      `${skill.name || ""} ${skill.id || ""} ${skill.description || ""} ${skill.endpoint || ""}`
        .toLowerCase()
        .includes(ql)
    );
  }, [q]);

  const favoriteCategories = useMemo(
    () =>
      Array.from(
        new Set(
          [
            ...(favData.merged || []).map((f) => f.category),
            ...(favData.directives || []).map((d) => d.category),
          ].filter(Boolean)
        )
      ).sort(),
    [favData.merged, favData.directives]
  );

  const tabCounts = useMemo(() => {
    const skillsCount = overview?.skills?.total ?? 0;
    const agentsCount = (overview?.agents?.total ?? 0) + (overview?.workflows?.total ?? 0);
    const rulesCount = (overview?.rules?.total ?? 0) + (overview?.flaws?.total ?? 0);
    const pluginsCount = overview?.plugins?.total ?? 0;
    const memoryCount = overview?.memory?.total ?? 0;
    const favCount = (overview?.favorites?.total ?? 0) + (overview?.prompts?.total ?? 0);
    const endpointsCount = (overview?.templates?.total ?? 0) + SKILLS.length;
    return {
      skills: skillsCount,
      agents: agentsCount,
      rules: rulesCount,
      plugins: pluginsCount,
      memory: memoryCount,
      favorites: favCount,
      endpoints: endpointsCount,
    };
  }, [overview]);

  const grandTotalIndexed = useMemo(() => {
    if (!overview) return 0;
    return (
      (overview.skills?.total || 0) +
      (overview.agents?.total || 0) +
      (overview.workflows?.total || 0) +
      (overview.rules?.total || 0) +
      (overview.flaws?.total || 0) +
      (overview.plugins?.total || 0) +
      (overview.memory?.total || 0) +
      (overview.prompts?.total || 0) +
      (overview.templates?.total || 0)
    );
  }, [overview]);

  const staticTokens = useMemo(() => {
    const raw =
      overview?.staticTokenAudit?.claudeStaticTokens ??
      overview?.staticTokenAudit?.totalAlwaysLoadedTokens ??
      0;
    return Number(raw || 0);
  }, [overview]);

  const tokenSavedPct = useMemo(() => {
    if (staticTokens <= 0) return 100;
    return Math.max(0, Math.min(100, Math.round(((BASELINE_STATIC_TOKENS - staticTokens) / BASELINE_STATIC_TOKENS) * 100)));
  }, [staticTokens]);

  const harnessStatuses = useMemo(() => getHarnessStatuses(hygiene), [hygiene]);

  const drawerActionNode = useMemo(() => {
    if (!drawerAsset) return null;
    const meta = drawerAsset.meta || {};
    if (drawerAsset.type === "skill" || drawerAsset.type === "agent") {
      const isPinned = Boolean(meta.pinned);
      return (
        <button
          type="button"
          disabled={mutatingId === drawerAsset.id}
          onClick={() => handleTogglePin(drawerAsset.type, drawerAsset.id, !isPinned)}
          className={`px-2.5 py-1.5 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
            isPinned
              ? "bg-amber-500/15 text-amber-600 dark:text-amber-400 hover:bg-amber-500/25"
              : "bg-primary text-white hover:bg-primary/90"
          }`}
        >
          {isPinned ? "Unpin Static" : "Pin Static"}
        </button>
      );
    }
    if (drawerAsset.type === "plugin") {
      const enabled = Boolean(meta.enabled);
      return (
        <button
          type="button"
          disabled={mutatingId === drawerAsset.id}
          onClick={() => handleTogglePlugin(drawerAsset.id, !enabled)}
          className={`px-2.5 py-1.5 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
            enabled
              ? "bg-amber-500/15 text-amber-600 dark:text-amber-400 hover:bg-amber-500/25"
              : "bg-primary text-white hover:bg-primary/90"
          }`}
        >
          {enabled ? "Disable Static" : "Enable Static"}
        </button>
      );
    }
    if (
      drawerAsset.type === "rule" &&
      (meta.category === "claude" ||
        meta.category === "claude-disabled" ||
        meta.category === "gemini" ||
        meta.category === "gemini-disabled")
    ) {
      const isActive = meta.status === "active";
      return (
        <button
          type="button"
          disabled={mutatingId === meta.name}
          onClick={() => handleToggleRule(meta)}
          className={`px-2.5 py-1.5 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
            isActive
              ? "bg-amber-500/15 text-amber-600 dark:text-amber-400 hover:bg-amber-500/25"
              : "bg-primary text-white hover:bg-primary/90"
          }`}
        >
          {isActive ? "Park Rule" : "Enable Rule"}
        </button>
      );
    }
    if ((drawerAsset.type === "memory" || drawerAsset.type === "prompt") && meta.category !== "project") {
      const isQ = Boolean(meta.quarantined);
      return (
        <button
          type="button"
          disabled={mutatingId === drawerAsset.id}
          onClick={() => handleQuarantine(drawerAsset.type, drawerAsset.id, !isQ)}
          className={`px-2.5 py-1.5 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
            isQ
              ? "bg-green-500/15 text-green-600 dark:text-green-400 hover:bg-green-500/25"
              : "bg-red-500/15 text-red-600 dark:text-red-400 hover:bg-red-500/25"
          }`}
        >
          {isQ ? "Restore" : "Quarantine"}
        </button>
      );
    }
    return null;
  }, [drawerAsset, mutatingId, handleTogglePin, handleTogglePlugin, handleToggleRule, handleQuarantine]);

  const quickPinnedStatus = useMemo(() => {
    if (effectiveApiTab === "plugins") return "enabled";
    if (effectiveApiTab === "favorites") return "project";
    return "active";
  }, [effectiveApiTab]);

  const quickZeroTokStatus = useMemo(() => {
    if (effectiveApiTab === "skills" || effectiveApiTab === "agents") return "pooled";
    if (effectiveApiTab === "plugins") return "disabled";
    if (effectiveApiTab === "rules") return "on-demand";
    if (effectiveApiTab === "favorites") return "global";
    return "active";
  }, [effectiveApiTab]);

  const totalFiltered = listData.filtered || 0;
  const pageStart = totalFiltered === 0 ? 0 : offset + 1;
  const pageEnd = Math.min(offset + PAGE_LIMIT, totalFiltered);

  const autoSwitchOn = Boolean(control?.auto?.autoSwitchEnabled);
  const autoReapOn = Boolean(control?.auto?.autoReapOnSwitch);

  return (
    <div className="vault-theme w-full min-w-0 space-y-4 pb-6">
      <style jsx global>{`
        .vault-theme {
          --vault-skills: #2a78d6;
          --vault-agents: #eb6834;
          --vault-rules: #008300;
          --vault-plugins: #eda100;
          --vault-memory: #1baf7a;
          --vault-favorites: #e87ba4;
          --vault-endpoints: #6250d6;
        }
        .dark .vault-theme {
          --vault-skills: #3987e5;
          --vault-agents: #d95926;
          --vault-rules: #0ca30c;
          --vault-plugins: #c98500;
          --vault-memory: #199e70;
          --vault-favorites: #d55181;
          --vault-endpoints: #9085e9;
        }
        .vault-hero-grid {
          display: grid;
          grid-template-columns: repeat(1, minmax(0, 1fr));
          gap: 0.75rem;
        }
        @media (min-width: 768px) {
          .vault-hero-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
          }
        }
        @media (min-width: 1440px) {
          .vault-hero-grid {
            grid-template-columns: repeat(4, minmax(0, 1fr));
          }
        }
      `}</style>

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 min-w-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className="size-2.5 rounded-full shrink-0"
              style={{ backgroundColor: activeTabMeta.cssVar }}
            />
            <h1 className="text-xl font-bold text-text-main truncate">Command Mesh Knowledge Vault</h1>
          </div>
          <p className="text-xs text-text-muted mt-0.5">
            On-demand resource registry, static token slimming, auto-pilot guard, and cross-harness hygiene.
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <button
            type="button"
            onClick={() => {
              fetchOverview(true);
              fetchTabData(true);
              setRefreshNonce((n) => n + 1);
            }}
            className="px-3 py-1.5 rounded-lg border border-border-subtle bg-surface hover:bg-surface-2 text-xs font-medium text-text-main inline-flex items-center gap-1.5 cursor-pointer"
          >
            <span className="material-symbols-outlined text-[15px]">refresh</span>
            Refresh
          </button>
        </div>
      </div>

      {banner && (
        <div
          className={`px-4 py-2.5 rounded-xl border text-xs flex items-center justify-between gap-2 min-w-0 ${
            banner.type === "error"
              ? "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400"
              : "border-green-500/30 bg-green-500/10 text-green-600 dark:text-green-400"
          }`}
        >
          <span className="min-w-0 break-words">{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="p-0.5 hover:opacity-75 cursor-pointer shrink-0"
            aria-label="Dismiss banner"
          >
            <span className="material-symbols-outlined text-[15px]">close</span>
          </button>
        </div>
      )}

      <div className="vault-hero-grid min-w-0">
        <div className="rounded-[14px] border border-border-subtle bg-surface p-4 shadow-[var(--shadow-soft)] flex flex-col justify-between gap-3 min-w-0">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted truncate">
              Vault Index
            </span>
            <span className="material-symbols-outlined text-[17px] text-primary shrink-0">database</span>
          </div>
          <div className="flex items-baseline gap-2 min-w-0">
            <span className="text-2xl font-bold font-mono text-text-main tabular-nums">
              {loadingOverview ? "..." : formatNum(grandTotalIndexed)}
            </span>
            <span className="text-[11px] text-text-muted truncate">indexed resources</span>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap min-w-0">
            <button
              type="button"
              onClick={() => selectTab("skills")}
              className="px-2 py-0.5 rounded-md bg-surface-2 hover:bg-surface-3 text-[11px] font-mono text-text-main inline-flex items-center gap-1 cursor-pointer"
            >
              <span className="size-1.5 rounded-full" style={{ backgroundColor: "var(--vault-skills)" }} />
              Skills {formatNum(overview?.skills?.total)}
            </button>
            <button
              type="button"
              onClick={() => selectTab("memory")}
              className="px-2 py-0.5 rounded-md bg-surface-2 hover:bg-surface-3 text-[11px] font-mono text-text-main inline-flex items-center gap-1 cursor-pointer"
            >
              <span className="size-1.5 rounded-full" style={{ backgroundColor: "var(--vault-memory)" }} />
              Memory {formatNum(overview?.memory?.total)}
            </button>
            <button
              type="button"
              onClick={() => selectTab("favorites", "prompts")}
              className="px-2 py-0.5 rounded-md bg-surface-2 hover:bg-surface-3 text-[11px] font-mono text-text-main inline-flex items-center gap-1 cursor-pointer"
            >
              <span className="size-1.5 rounded-full" style={{ backgroundColor: "var(--vault-favorites)" }} />
              Prompts {formatNum(overview?.prompts?.total)}
            </button>
          </div>
        </div>

        <div className="rounded-[14px] border border-border-subtle bg-surface p-4 shadow-[var(--shadow-soft)] flex flex-col justify-between gap-3 min-w-0">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted truncate">
              Static Token Tax
            </span>
            <span className="px-1.5 py-0.5 rounded-md bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 text-[10px] font-mono font-semibold shrink-0">
              {tokenSavedPct}% saved
            </span>
          </div>
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-baseline justify-between gap-2 min-w-0">
              <span className="text-xl font-bold font-mono text-text-main tabular-nums">
                {loadingOverview ? "..." : `${formatNum(staticTokens)} tok`}
              </span>
              <span className="text-[11px] font-mono text-text-muted shrink-0">
                {overview?.skills?.active ?? 0} skills · {overview?.plugins?.enabled ?? 0}/{overview?.plugins?.total ?? 0} plugins
              </span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-surface-2 overflow-hidden">
              <div
                className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                style={{ width: `${Math.max(4, tokenSavedPct)}%` }}
              />
            </div>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap min-w-0">
            <button
              type="button"
              disabled={mutatingId === "harness.slim"}
              onClick={() =>
                runPostAction(
                  {
                    action: "harness.slim",
                    dryRun: false,
                    includePlugins: true,
                    cleanAllHarnesses: true,
                    consolidateHooks: true,
                  },
                  "Full harness slim applied across all harnesses."
                )
              }
              className="px-2.5 py-1 rounded-lg bg-primary text-white hover:bg-primary/90 text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <span className="material-symbols-outlined text-[13px]">compress</span>
              Full Slim
            </button>
            <button
              type="button"
              disabled={mutatingId === "harness.restore"}
              onClick={() =>
                runPostAction(
                  { action: "harness.restore" },
                  "Parked harness items restored."
                )
              }
              className="px-2.5 py-1 rounded-lg border border-border-subtle bg-surface hover:bg-surface-2 text-[11px] font-medium text-text-main inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <span className="material-symbols-outlined text-[13px]">restore</span>
              Restore
            </button>
          </div>
        </div>

        <div className="rounded-[14px] border border-border-subtle bg-surface p-4 shadow-[var(--shadow-soft)] flex flex-col justify-between gap-3 min-w-0">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted truncate">
              Auto-Pilot Guard
            </span>
            <span className="material-symbols-outlined text-[17px] text-emerald-500 shrink-0">shield</span>
          </div>
          <div className="grid grid-cols-2 gap-1.5 min-w-0">
            <div className="px-2 py-1.5 rounded-lg border border-emerald-500/25 bg-emerald-500/10 flex items-center justify-between gap-1 min-w-0">
              <span className="text-[10px] font-medium text-text-main truncate">10m Watchdog</span>
              <span className="text-[10px] font-mono font-semibold text-emerald-600 dark:text-emerald-400 shrink-0">
                Active
              </span>
            </div>
            <div className="px-2 py-1.5 rounded-lg border border-emerald-500/25 bg-emerald-500/10 flex items-center justify-between gap-1 min-w-0">
              <span className="text-[10px] font-medium text-text-main truncate">Context Guide</span>
              <span className="text-[10px] font-mono font-semibold text-emerald-600 dark:text-emerald-400 shrink-0">
                &lt;=300t
              </span>
            </div>
            <button
              type="button"
              disabled={mutatingId === "auto.autoSwitchEnabled"}
              onClick={() => handleToggleAutoConfig("autoSwitchEnabled")}
              className={`px-2 py-1.5 rounded-lg border flex items-center justify-between gap-1 min-w-0 cursor-pointer transition-colors disabled:opacity-50 ${
                autoSwitchOn
                  ? "border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/15"
                  : "border-border-subtle bg-surface-2 hover:bg-surface-3"
              }`}
            >
              <span className="text-[10px] font-medium text-text-main truncate">Auto-Mode</span>
              <span
                className={`text-[10px] font-mono font-semibold shrink-0 ${
                  autoSwitchOn ? "text-emerald-600 dark:text-emerald-400" : "text-text-muted"
                }`}
              >
                {autoSwitchOn ? "ON" : "OFF"}
              </span>
            </button>
            <button
              type="button"
              disabled={mutatingId === "auto.autoReapOnSwitch"}
              onClick={() => handleToggleAutoConfig("autoReapOnSwitch")}
              className={`px-2 py-1.5 rounded-lg border flex items-center justify-between gap-1 min-w-0 cursor-pointer transition-colors disabled:opacity-50 ${
                autoReapOn
                  ? "border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/15"
                  : "border-border-subtle bg-surface-2 hover:bg-surface-3"
              }`}
            >
              <span className="text-[10px] font-medium text-text-main truncate">Auto-Reap</span>
              <span
                className={`text-[10px] font-mono font-semibold shrink-0 ${
                  autoReapOn ? "text-emerald-600 dark:text-emerald-400" : "text-text-muted"
                }`}
              >
                {autoReapOn ? "ON" : "OFF"}
              </span>
            </button>
          </div>
        </div>

        <div className="rounded-[14px] border border-border-subtle bg-surface p-4 shadow-[var(--shadow-soft)] flex flex-col justify-between gap-3 min-w-0">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted truncate">
              Cross-Harness Cleanliness
            </span>
            <span className="material-symbols-outlined text-[17px] text-primary shrink-0">verified_user</span>
          </div>
          <div className="flex flex-wrap gap-1.5 min-w-0">
            {harnessStatuses.map((h) => (
              <span
                key={h.id}
                className={`px-2 py-1 rounded-lg border text-[11px] font-medium inline-flex items-center gap-1.5 ${
                  h.clean
                    ? "border-emerald-500/25 bg-emerald-500/10 text-text-main"
                    : "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                }`}
              >
                <span
                  className={`size-1.5 rounded-full shrink-0 ${
                    h.clean ? "bg-emerald-500" : "bg-amber-500"
                  }`}
                />
                <span>{h.label}</span>
                {!h.clean && (
                  <span className="font-mono text-[10px] font-semibold text-rose-600 dark:text-rose-400">
                    {h.leakCount}
                  </span>
                )}
              </span>
            ))}
          </div>
          <div className="text-[11px] text-text-muted flex items-center justify-between gap-2 min-w-0">
            <span className="truncate">
              {(hygiene?.directMcpLeaks?.length || 0) === 0
                ? "Zero direct MCP leaks detected"
                : `${hygiene.directMcpLeaks.length} direct MCP leak(s)`}
            </span>
            {hygiene?.totalReclaimableBytes > 0 && (
              <span className="font-mono shrink-0">{formatBytes(hygiene.totalReclaimableBytes)}</span>
            )}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 p-1.5 rounded-[14px] bg-surface border border-border-subtle shadow-[var(--shadow-soft)] min-w-0">
        {TABS.map((t) => {
          const isActive = activeTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => selectTab(t.id)}
              className={`px-3 py-1.5 rounded-[10px] text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                isActive
                  ? "bg-surface-2 text-text-main shadow-xs border border-border-subtle"
                  : "text-text-muted hover:text-text-main hover:bg-surface-2/60 border border-transparent"
              }`}
            >
              <span
                className="size-2 rounded-full shrink-0"
                style={{ backgroundColor: t.cssVar }}
              />
              <span className="material-symbols-outlined text-[15px]">{t.icon}</span>
              <span>{t.label}</span>
              <span className="px-1.5 py-0.5 rounded-md bg-bg text-[10px] font-mono text-text-muted tabular-nums">
                {loadingOverview ? "-" : formatNum(tabCounts[t.id])}
              </span>
            </button>
          );
        })}
      </div>

      {activeTab === "agents" && (
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <button
            type="button"
            onClick={() => selectTab("agents", "agents")}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
              agentsSub === "agents"
                ? "bg-primary text-white"
                : "bg-surface border border-border-subtle text-text-muted hover:text-text-main"
            }`}
          >
            Agents ({formatNum(overview?.agents?.total)})
          </button>
          <button
            type="button"
            onClick={() => selectTab("agents", "workflows")}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
              agentsSub === "workflows"
                ? "bg-primary text-white"
                : "bg-surface border border-border-subtle text-text-muted hover:text-text-main"
            }`}
          >
            Workflows ({formatNum(overview?.workflows?.total)})
          </button>
        </div>
      )}

      {activeTab === "rules" && (
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <button
            type="button"
            onClick={() => selectTab("rules", "rules")}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
              rulesSub === "rules"
                ? "bg-primary text-white"
                : "bg-surface border border-border-subtle text-text-muted hover:text-text-main"
            }`}
          >
            Rules ({formatNum(overview?.rules?.total)})
          </button>
          <button
            type="button"
            onClick={() => selectTab("rules", "flaws")}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
              rulesSub === "flaws"
                ? "bg-primary text-white"
                : "bg-surface border border-border-subtle text-text-muted hover:text-text-main"
            }`}
          >
            AI Flaws ({formatNum(overview?.flaws?.total)})
          </button>
        </div>
      )}

      {activeTab === "favorites" && (
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <button
            type="button"
            onClick={() => selectTab("favorites", "favorites")}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
              favSub === "favorites"
                ? "bg-primary text-white"
                : "bg-surface border border-border-subtle text-text-muted hover:text-text-main"
            }`}
          >
            Dual-Scope Favorites ({formatNum(favData.merged?.length)})
          </button>
          <button
            type="button"
            onClick={() => selectTab("favorites", "prompts")}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
              favSub === "prompts"
                ? "bg-primary text-white"
                : "bg-surface border border-border-subtle text-text-muted hover:text-text-main"
            }`}
          >
            PromptHub ({formatNum(overview?.prompts?.total)})
          </button>
        </div>
      )}

      {activeTab === "memory" && (
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          {[
            { id: "memory", label: "Memory Items" },
            { id: "graph", label: "Graph Explorer" },
            { id: "sessions", label: "Session Search" },
            { id: "db-health", label: "DB Health" },
            { id: "curator", label: "Curator & Proposals" },
          ].map((sub) => (
            <button
              key={sub.id}
              type="button"
              onClick={() => selectTab("memory", sub.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                memorySub === sub.id
                  ? "bg-primary text-white"
                  : "bg-surface border border-border-subtle text-text-muted hover:text-text-main"
              }`}
            >
              {sub.label}
            </button>
          ))}
        </div>
      )}

      {effectiveApiTab === "memory" && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 min-w-0">
          <Card padding="xs">
            <div className="text-[11px] text-text-muted">Graph Nodes</div>
            <div className="text-base font-bold text-text-main tabular-nums">
              {formatNum(overview?.memory?.graphNodes ?? listData.summary?.graphStats?.graphNodes)}
            </div>
          </Card>
          <Card padding="xs">
            <div className="text-[11px] text-text-muted">Graph Edges</div>
            <div className="text-base font-bold text-text-main tabular-nums">
              {formatNum(overview?.memory?.graphEdges ?? listData.summary?.graphStats?.graphEdges)}
            </div>
          </Card>
          <Card padding="xs">
            <div className="text-[11px] text-text-muted">Projects</div>
            <div className="text-base font-bold text-text-main tabular-nums">
              {formatNum(overview?.memory?.projects)}
            </div>
          </Card>
          <Card padding="xs">
            <div className="text-[11px] text-text-muted">Session Summaries</div>
            <div className="text-base font-bold text-text-main tabular-nums">
              {formatNum(overview?.memory?.sessionSummaries)}
            </div>
          </Card>
        </div>
      )}

      {effectiveApiTab === "favorites" && (
        <Card padding="none" className="overflow-hidden">
          <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2 flex-wrap min-w-0">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-text-main">Add or Update Preference</h2>
              <p className="text-[11px] text-text-muted">Secrets are blocked automatically (422)</p>
            </div>
          </div>
          <div className="p-4">
            <form onSubmit={handleFavoriteSubmit} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
              <select
                value={favForm.scope}
                onChange={(e) => setFavForm((p) => ({ ...p, scope: e.target.value }))}
                className="min-w-0 max-w-full px-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main"
              >
                <option value="global">Global</option>
                <option value="project">Project</option>
              </select>
              <input
                type="text"
                placeholder="Category (e.g. coding)"
                value={favForm.category}
                onChange={(e) => setFavForm((p) => ({ ...p, category: e.target.value }))}
                className="min-w-0 px-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main"
              />
              <input
                type="text"
                placeholder="Key"
                value={favForm.key}
                onChange={(e) => setFavForm((p) => ({ ...p, key: e.target.value }))}
                className="min-w-0 px-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main"
              />
              <input
                type="text"
                placeholder="Value"
                value={favForm.value}
                onChange={(e) => setFavForm((p) => ({ ...p, value: e.target.value }))}
                className="min-w-0 px-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main lg:col-span-2"
              />
              <button
                type="submit"
                disabled={favSaving}
                className="px-3 py-2 rounded-lg bg-primary text-white text-xs font-medium hover:bg-primary/90 cursor-pointer disabled:opacity-50"
              >
                {favSaving ? "Saving..." : "Save Preference"}
              </button>
              {favForm.scope === "project" && (
                <input
                  type="text"
                  placeholder="Project directory path (optional)"
                  value={favForm.projectDir}
                  onChange={(e) => setFavForm((p) => ({ ...p, projectDir: e.target.value }))}
                  className="min-w-0 px-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main sm:col-span-2 lg:col-span-6"
                />
              )}
            </form>
            {favError && (
              <div className="mt-2 text-xs text-red-600 dark:text-red-400">{favError}</div>
            )}
          </div>
        </Card>
      )}

      {effectiveApiTab === "graph" ? (
        <MemoryGraphExplorer refreshNonce={refreshNonce} onBanner={setBanner} />
      ) : effectiveApiTab === "sessions" ? (
        <MemorySessionSearch refreshNonce={refreshNonce} onBanner={setBanner} />
      ) : effectiveApiTab === "db-health" ? (
        <MemoryDbHealthPanel refreshNonce={refreshNonce} onBanner={setBanner} />
      ) : effectiveApiTab === "curator" ? (
        <MemoryCuratorPanel
          refreshNonce={refreshNonce}
          onBanner={setBanner}
          onOverviewUpdate={setOverview}
        />
      ) : (
        <>
          <Card padding="sm">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <div className="relative min-w-0 flex-1 basis-56">
            <span className="material-symbols-outlined text-[16px] text-text-muted absolute left-3 top-1/2 -translate-y-1/2">
              search
            </span>
            <input
              type="text"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setOffset(0);
              }}
              placeholder={`Search ${effectiveApiTab}...`}
              className="w-full min-w-0 pl-9 pr-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main focus:outline-none focus:border-primary"
            />
          </div>

          <select
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
              setOffset(0);
            }}
            className="min-w-0 max-w-full px-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main"
          >
            <option value="all">All Categories</option>
            {(effectiveApiTab === "favorites" ? favoriteCategories : listData.categories || []).map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>

          {effectiveApiTab === "skills" || effectiveApiTab === "agents" ? (
            <select
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setOffset(0);
              }}
              className="min-w-0 max-w-full px-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main"
            >
              <option value="all">All Status</option>
              <option value="active">Pinned Static</option>
              <option value="pooled">On-Demand (0 tok)</option>
            </select>
          ) : effectiveApiTab === "rules" ? (
            <select
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setOffset(0);
              }}
              className="min-w-0 max-w-full px-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main"
            >
              <option value="all">All Status</option>
              <option value="active">Active</option>
              <option value="disabled">Parked</option>
              <option value="on-demand">On-Demand</option>
            </select>
          ) : effectiveApiTab === "plugins" ? (
            <select
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setOffset(0);
              }}
              className="min-w-0 max-w-full px-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main"
            >
              <option value="all">All Plugins</option>
              <option value="enabled">Enabled Static</option>
              <option value="disabled">Indexed (0 tok)</option>
            </select>
          ) : effectiveApiTab === "memory" || effectiveApiTab === "prompts" ? (
            <select
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setOffset(0);
              }}
              className="min-w-0 max-w-full px-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main"
            >
              <option value="all">All Items</option>
              <option value="active">Active</option>
              <option value="quarantined">Quarantined</option>
            </select>
          ) : effectiveApiTab === "favorites" ? (
            <select
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setOffset(0);
              }}
              className="min-w-0 max-w-full px-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main"
            >
              <option value="all">Global & Project</option>
              <option value="global">Global</option>
              <option value="project">Project</option>
            </select>
          ) : null}

          <div className="flex items-center gap-1.5 flex-wrap shrink-0">
            <button
              type="button"
              onClick={() => {
                setStatus((prev) => (prev === quickPinnedStatus ? "all" : quickPinnedStatus));
                setOffset(0);
              }}
              className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-medium cursor-pointer transition-colors ${
                status === quickPinnedStatus
                  ? "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300"
                  : "border-border-subtle bg-bg text-text-muted hover:text-text-main"
              }`}
            >
              Pinned
            </button>
            <button
              type="button"
              onClick={() => {
                setStatus((prev) => (prev === quickZeroTokStatus ? "all" : quickZeroTokStatus));
                setOffset(0);
              }}
              className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-medium cursor-pointer transition-colors ${
                status === quickZeroTokStatus
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                  : "border-border-subtle bg-bg text-text-muted hover:text-text-main"
              }`}
            >
              0-tok
            </button>
            {(q || category !== "all" || status !== "all") && (
              <button
                type="button"
                onClick={() => {
                  setQ("");
                  setCategory("all");
                  setStatus("all");
                  setOffset(0);
                }}
                className="px-2.5 py-1.5 rounded-lg border border-border-subtle bg-surface hover:bg-surface-2 text-[11px] text-text-muted hover:text-text-main inline-flex items-center gap-1 cursor-pointer shrink-0"
              >
                <span className="material-symbols-outlined text-[14px]">filter_alt_off</span>
                Reset
              </button>
            )}
          </div>

          {effectiveApiTab !== "favorites" && (
            <div className="inline-flex items-center rounded-lg border border-border-subtle bg-bg p-0.5 shrink-0">
              <button
                type="button"
                onClick={() => setViewMode("grid")}
                className={`p-1.5 rounded-md cursor-pointer transition-colors ${
                  viewMode === "grid"
                    ? "bg-surface text-text-main shadow-xs"
                    : "text-text-muted hover:text-text-main"
                }`}
                aria-label="Grid view"
                title="Grid view"
              >
                <span className="material-symbols-outlined text-[16px]">grid_view</span>
              </button>
              <button
                type="button"
                onClick={() => setViewMode("list")}
                className={`p-1.5 rounded-md cursor-pointer transition-colors ${
                  viewMode === "list"
                    ? "bg-surface text-text-main shadow-xs"
                    : "text-text-muted hover:text-text-main"
                }`}
                aria-label="List view"
                title="List view"
              >
                <span className="material-symbols-outlined text-[16px]">view_list</span>
              </button>
            </div>
          )}
        </div>
      </Card>

      {effectiveApiTab === "favorites" ? (
        <div className="space-y-4 min-w-0">
          <Card padding="none" className="overflow-hidden">
            <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2 flex-wrap min-w-0">
              <span className="text-sm font-semibold text-text-main">Merged Preferences</span>
              <span className="text-xs font-mono text-text-muted">
                {formatNum(filteredFavorites.length)} items
              </span>
            </div>
            {loadingList ? (
              <div className="p-8 text-center text-xs text-text-muted">Loading favorites...</div>
            ) : filteredFavorites.length === 0 ? (
              <div className="p-8 text-center text-xs text-text-muted">No matching favorites found.</div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-border-subtle bg-surface-2/60 text-text-muted">
                        <th className="py-2.5 px-4 font-medium">Scope</th>
                        <th className="py-2.5 px-4 font-medium">Category</th>
                        <th className="py-2.5 px-4 font-medium">Key</th>
                        <th className="py-2.5 px-4 font-medium">Value</th>
                        <th className="py-2.5 px-4 font-medium">Source</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle">
                      {pagedFavorites.map((item) => (
                        <tr key={`${item.scope}:${item.id}`} className="hover:bg-surface-2/40">
                          <td className="py-2.5 px-4">
                            <Badge variant={item.scope === "project" ? "primary" : "default"} size="sm">
                              {item.scope}
                            </Badge>
                          </td>
                          <td className="py-2.5 px-4 text-text-muted">{item.category}</td>
                          <td className="py-2.5 px-4 font-medium text-text-main">{item.key}</td>
                          <td className="py-2.5 px-4 text-text-main break-words max-w-md">{item.value}</td>
                          <td className="py-2.5 px-4 text-text-muted">{item.source}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {filteredFavorites.length > PAGE_LIMIT && (
                  <div className="px-4 py-3 border-t border-border-subtle bg-surface-2/40 flex items-center justify-between gap-3 flex-wrap text-xs">
                    <span className="text-text-muted">
                      Showing {formatNum(offset + 1)}-{formatNum(Math.min(offset + PAGE_LIMIT, filteredFavorites.length))} of {formatNum(filteredFavorites.length)}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={offset === 0}
                        onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_LIMIT))}
                        className="px-3 py-1 rounded-md border border-border-subtle bg-surface hover:bg-surface-2 text-text-main disabled:opacity-40 cursor-pointer"
                      >
                        Previous
                      </button>
                      <button
                        type="button"
                        disabled={offset + PAGE_LIMIT >= filteredFavorites.length}
                        onClick={() => setOffset((prev) => prev + PAGE_LIMIT)}
                        className="px-3 py-1 rounded-md border border-border-subtle bg-surface hover:bg-surface-2 text-text-main disabled:opacity-40 cursor-pointer"
                      >
                        Next
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </Card>

          <Card padding="none" className="overflow-hidden">
            <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2 flex-wrap min-w-0">
              <span className="text-sm font-semibold text-text-main">Standing User Directives</span>
              <span className="text-xs font-mono text-text-muted">
                {formatNum(filteredDirectives.length)} matching directives
              </span>
            </div>
            {loadingList ? (
              <div className="p-6 text-center text-xs text-text-muted">Loading directives...</div>
            ) : filteredDirectives.length === 0 ? (
              <div className="p-6 text-center text-xs text-text-muted">No matching standing directives found.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-border-subtle bg-surface-2/60 text-text-muted">
                      <th className="py-2.5 px-4 font-medium">Scope</th>
                      <th className="py-2.5 px-4 font-medium">Category</th>
                      <th className="py-2.5 px-4 font-medium">Polarity</th>
                      <th className="py-2.5 px-4 font-medium">Directive Text</th>
                      <th className="py-2.5 px-4 font-medium">Mentions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle">
                    {filteredDirectives.map((dir, idx) => {
                      const polarity = String(dir.polarity || "prefer").toLowerCase();
                      const isBan = polarity === "ban" || polarity === "avoid" || polarity === "negative";
                      return (
                        <tr key={dir.id ?? `${dir.scope}:${dir.category}:${idx}`} className="hover:bg-surface-2/40">
                          <td className="py-2.5 px-4">
                            <Badge variant={dir.scope === "project" ? "primary" : "default"} size="sm">
                              {dir.scope || "global"}
                            </Badge>
                          </td>
                          <td className="py-2.5 px-4 text-text-muted">{dir.category || "general"}</td>
                          <td className="py-2.5 px-4">
                            <Badge variant={isBan ? "error" : "success"} size="sm">
                              {dir.polarity || "prefer"}
                            </Badge>
                          </td>
                          <td className="py-2.5 px-4 text-text-main break-words max-w-lg">
                            {dir.directive_text || dir.text || ""}
                          </td>
                          <td className="py-2.5 px-4 text-text-muted tabular-nums">
                            {formatNum(dir.mentionCount ?? dir.mention_count ?? dir.mentions ?? 1)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
      ) : (
        <div className="space-y-3 min-w-0">
          {loadingList ? (
            <Card padding="md">
              <div className="p-8 text-center text-xs text-text-muted">Loading {effectiveApiTab}...</div>
            </Card>
          ) : (listData.items || []).length === 0 ? (
            <Card padding="md">
              <div className="p-8 text-center text-xs text-text-muted">No matching items found.</div>
            </Card>
          ) : (
            <div className={viewMode === "grid" ? "grid grid-cols-1 lg:grid-cols-2 gap-3 min-w-0" : "space-y-2.5 min-w-0"}>
              {listData.items.map((item) => {
                const isRuleToggleable =
                  item.type === "rule" &&
                  (item.category === "claude" ||
                    item.category === "claude-disabled" ||
                    item.category === "gemini" ||
                    item.category === "gemini-disabled");

                const isCatalogItem =
                  item.type === "skill" ||
                  item.type === "agent" ||
                  item.type === "workflow" ||
                  item.type === "rule" ||
                  item.type === "template";
                const rawTitle = cleanText(item.title);
                const rawSubtitle = cleanText(item.subtitle);
                const descText = rawSubtitle || (rawTitle && rawTitle !== item.name ? rawTitle : "");
                const displaySlug = isCatalogItem ? item.name : rawTitle || item.name;

                let statusLabel = null;
                let statusTone = "emerald";
                if (item.type === "skill" || item.type === "agent") {
                  statusLabel = item.pinned ? "Pinned Static" : "0-tok On-Demand";
                  statusTone = item.pinned ? "amber" : "emerald";
                } else if (item.type === "rule") {
                  if (item.status === "active") {
                    statusLabel = "Active";
                    statusTone = "emerald";
                  } else if (item.status === "disabled") {
                    statusLabel = "Parked";
                    statusTone = "neutral";
                  } else {
                    statusLabel = "0-tok On-Demand";
                    statusTone = "emerald";
                  }
                } else if (item.type === "plugin") {
                  statusLabel = item.enabled ? "Pinned Static" : "0-tok On-Demand";
                  statusTone = item.enabled ? "amber" : "emerald";
                } else if ((item.type === "memory" || item.type === "prompt") && item.quarantined) {
                  statusLabel = "Quarantined";
                  statusTone = "rose";
                }

                const statusClass =
                  statusTone === "amber"
                    ? "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30"
                    : statusTone === "rose"
                      ? "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30"
                      : statusTone === "neutral"
                        ? "bg-surface-2 text-text-muted border-border-subtle"
                        : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30";

                return (
                  <div
                    key={item.id}
                    style={{ borderLeftWidth: 3, borderLeftColor: activeTabMeta.cssVar }}
                    className="rounded-[12px] border border-border-subtle bg-surface p-4 shadow-[var(--shadow-soft)] hover:shadow-[var(--shadow-elevated)] hover:bg-surface-2/40 transition-all flex flex-col justify-between gap-3 min-w-0"
                  >
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <span
                        title={displaySlug}
                        className="text-sm font-semibold font-mono text-text-main truncate min-w-0"
                      >
                        {displaySlug}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                        {item.estTokens !== undefined && (
                          <span className="px-1.5 py-0.5 rounded-md bg-surface-2 text-[10px] font-mono text-text-muted tabular-nums">
                            ~{formatNum(item.estTokens)} tok
                          </span>
                        )}
                        {statusLabel && (
                          <span className={`px-2 py-0.5 rounded-md border text-[10px] font-medium ${statusClass}`}>
                            {statusLabel}
                          </span>
                        )}
                      </div>
                    </div>

                    {descText && (
                      <p className="text-xs text-text-muted leading-relaxed line-clamp-2 break-words min-w-0">
                        {descText}
                      </p>
                    )}

                    {item.type === "plugin" && (
                      <div className="h-1.5 w-full rounded-full bg-surface-2 overflow-hidden">
                        <div
                          className={`h-full rounded-full ${item.enabled ? "bg-amber-500" : "bg-primary/50"}`}
                          style={{
                            width: `${Math.max(4, Math.round(((item.estTokens || 0) / maxPluginTokens) * 100))}%`,
                          }}
                        />
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-2 pt-1 border-t border-border-subtle/70 min-w-0 flex-wrap">
                      <div className="flex items-center gap-2 text-[11px] text-text-muted min-w-0 flex-wrap">
                        <Badge variant="default" size="sm">{item.category}</Badge>
                        {item.sizeBytes !== undefined && (
                          <span className="font-mono">{formatBytes(item.sizeBytes)}</span>
                        )}
                        {item.counts && (
                          <span className="truncate">
                            {item.counts.skills}s · {item.counts.agents}a · {item.counts.commands}c · {item.counts.hooks}h
                          </span>
                        )}
                        {item.createdAt && <span className="font-mono">{item.createdAt}</span>}
                        {item.type === "rule" && !isRuleToggleable && (
                          <span className="text-[10px] text-text-muted">Protected</span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {(item.type === "skill" || item.type === "agent") && (
                          <button
                            type="button"
                            disabled={mutatingId === item.id}
                            onClick={() => handleTogglePin(item.type, item.id, !item.pinned)}
                            className={`px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer transition-colors disabled:opacity-50 ${
                              item.pinned
                                ? "border border-amber-500/40 text-amber-600 dark:text-amber-400 hover:bg-amber-500/10"
                                : "border border-border-subtle bg-surface text-text-main hover:bg-surface-2"
                            }`}
                          >
                            {item.pinned ? "Unpin" : "Pin Static"}
                          </button>
                        )}

                        {isRuleToggleable && (
                          <button
                            type="button"
                            disabled={mutatingId === item.name}
                            onClick={() => handleToggleRule(item)}
                            className={`px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer transition-colors disabled:opacity-50 ${
                              item.status === "active"
                                ? "border border-amber-500/40 text-amber-600 dark:text-amber-400 hover:bg-amber-500/10"
                                : "bg-primary text-white hover:bg-primary/90"
                            }`}
                          >
                            {item.status === "active" ? "Turn OFF" : "Turn ON"}
                          </button>
                        )}

                        {item.type === "plugin" && (
                          <button
                            type="button"
                            disabled={mutatingId === item.id}
                            onClick={() => handleTogglePlugin(item.id, !item.enabled)}
                            className={`px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer transition-colors disabled:opacity-50 ${
                              item.enabled
                                ? "border border-amber-500/40 text-amber-600 dark:text-amber-400 hover:bg-amber-500/10"
                                : "bg-primary text-white hover:bg-primary/90"
                            }`}
                          >
                            {item.enabled ? "Index (0 tok)" : "Enable Static"}
                          </button>
                        )}

                        {(item.type === "memory" || item.type === "prompt") && item.category !== "project" && (
                          <button
                            type="button"
                            disabled={mutatingId === item.id}
                            onClick={() => handleQuarantine(item.type, item.id, !item.quarantined)}
                            className={`px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer transition-colors disabled:opacity-50 ${
                              item.quarantined
                                ? "border border-green-500/40 text-green-600 dark:text-green-400 hover:bg-green-500/10"
                                : "border border-red-500/40 text-red-600 dark:text-red-400 hover:bg-red-500/10"
                            }`}
                          >
                            {item.quarantined ? "Restore" : "Quarantine"}
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => openInspector(item.type, item.id)}
                          className="px-2.5 py-1 rounded-lg border border-border-subtle bg-surface hover:bg-surface-2 text-[11px] font-medium text-text-main inline-flex items-center gap-1 cursor-pointer"
                        >
                          <span className="material-symbols-outlined text-[14px]">visibility</span>
                          Inspect
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {totalFiltered > PAGE_LIMIT && (
            <Card padding="none" className="overflow-hidden">
              <div className="px-4 py-3 bg-surface-2/40 flex items-center justify-between gap-3 flex-wrap text-xs">
                <span className="text-text-muted">
                  Showing {formatNum(pageStart)}-{formatNum(pageEnd)} of {formatNum(totalFiltered)}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={offset === 0}
                    onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_LIMIT))}
                    className="px-3 py-1 rounded-md border border-border-subtle bg-surface hover:bg-surface-2 text-text-main disabled:opacity-40 cursor-pointer"
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={offset + PAGE_LIMIT >= totalFiltered}
                    onClick={() => setOffset((prev) => prev + PAGE_LIMIT)}
                    className="px-3 py-1 rounded-md border border-border-subtle bg-surface hover:bg-surface-2 text-text-main disabled:opacity-40 cursor-pointer"
                  >
                    Next
                  </button>
                </div>
              </div>
            </Card>
          )}
        </div>
      )}
        </>
      )}

      {activeTab === "endpoints" && (
        <div className="space-y-4 pt-2 min-w-0">
          <div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
            <h2 className="text-sm font-semibold text-text-main">9Router Capability Endpoints</h2>
            <Badge variant="primary" size="sm">
              {filteredBuiltinSkills.length}/{SKILLS.length} built-in endpoints
            </Badge>
          </div>
          <Card padding="md">
            <div className="text-xs text-text-muted mb-2">Paste this to your AI:</div>
            <div className="px-3 py-2 rounded bg-surface-2 font-mono text-[12px] text-text-main break-all">
              Read this skill and use it: {getSkillRawUrl("9router")}
            </div>
          </Card>
          {filteredBuiltinSkills.length === 0 ? (
            <Card padding="md">
              <div className="py-6 text-center text-xs text-text-muted">
                No matching 9Router endpoints found for &quot;{q}&quot;.
              </div>
            </Card>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 min-w-0">
              {filteredBuiltinSkills.map((skill) => (
                <BuiltinSkillRow key={skill.id} skill={skill} />
              ))}
            </div>
          )}
          <Card padding="md">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div>
                <h2 className="text-sm font-semibold text-text-main">More on GitHub</h2>
                <p className="text-xs text-text-muted mt-0.5">
                  Browse source, README, and examples.
                </p>
              </div>
              <a
                href={`${SKILLS_REPO_URL}/tree/master/skills`}
                target="_blank"
                rel="noreferrer"
                className="text-sm text-primary hover:underline inline-flex items-center gap-1"
              >
                <span className="material-symbols-outlined text-[16px]">open_in_new</span>
                View on GitHub
              </a>
            </div>
          </Card>
        </div>
      )}

      <AssetDrawer
        asset={drawerAsset}
        loading={drawerLoading}
        error={drawerError}
        onClose={closeDrawer}
        actionNode={drawerActionNode}
      />
    </div>
  );
}

export default function SkillsPage() {
  return (
    <Suspense
      fallback={
        <div className="w-full min-w-0 p-6 text-xs text-text-muted">
          Loading Universal Knowledge Vault...
        </div>
      }
    >
      <VaultExplorerContent />
    </Suspense>
  );
}
