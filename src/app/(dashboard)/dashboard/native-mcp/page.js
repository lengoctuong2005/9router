"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Badge, Button, Card } from "@/shared/components";
import { cn } from "@/shared/utils/cn";

const ENDPOINT = "/api/native-mcp";
const UNIFIED_MCP_ENDPOINT = "http://127.0.0.1:14444/mcp";
const BATCH_CHUNK_SIZE = 250;
const MCP_PRESETS = [
  { id: "all", label: "All", servers: null },
  {
    id: "code",
    label: "Code",
    servers: [
      "agy-fast",
      "context7",
      "filesystem-projects",
      "git",
      "github",
      "grep-app",
      "memory",
      "repomix",
      "sequential-thinking",
      "time",
    ],
  },
  {
    id: "hardware",
    label: "Hardware",
    servers: ["kicad", "rea", "blender", "context7", "filesystem-projects", "memory", "time"],
  },
  {
    id: "research",
    label: "Research",
    servers: [
      "arxiv",
      "deepwiki",
      "exa",
      "fetch",
      "gemini-notebook-mcp",
      "markitdown",
      "obsidian",
      "tavily",
      "wikipedia",
      "youtube-transcript",
      "time",
    ],
  },
  {
    id: "web",
    label: "Web & Social",
    servers: [
      "canva",
      "chrome-devtools",
      "gmail",
      "google-drive",
      "mcp-server-linkedin",
      "obscura",
      "tavily",
      "fetch",
    ],
  },
  {
    id: "minimal",
    label: "Minimal",
    servers: ["context7", "git", "memory", "sequential-thinking", "time"],
  },
];

function normalizeTools(payload) {
  if (!payload || !Array.isArray(payload.tools)) return null;
  return payload.tools
    .filter((item) => item && typeof item.id === "string" && item.id.trim().length > 0)
    .map((item) => ({
      id: item.id.trim(),
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : item.id.trim(),
      enabled: Boolean(item.enabled),
      server: typeof item.server === "string" && item.server.trim() ? item.server.trim().toLowerCase() : "other",
      description: typeof item.description === "string" ? item.description.trim() : "",
    }));
}

function normalizeCustomPresets(payload) {
  if (!payload || !Array.isArray(payload.customPresets)) return [];
  return payload.customPresets
    .filter(
      (item) =>
        item &&
        typeof item.id === "string" &&
        item.id.trim().length > 0 &&
        typeof item.label === "string" &&
        item.label.trim().length > 0 &&
        Array.isArray(item.servers)
    )
    .map((item) => ({
      id: item.id.trim(),
      label: item.label.trim(),
      servers: Array.from(
        new Set(
          item.servers
            .filter((s) => typeof s === "string" && s.trim().length > 0)
            .map((s) => s.trim().toLowerCase())
        )
      ),
    }));
}

export default function NativeMcpPage() {
  const [tools, setTools] = useState([]);
  const [customPresets, setCustomPresets] = useState([]);
  const [status, setStatus] = useState("loading");
  const [errorMessage, setErrorMessage] = useState("");
  const [pendingTarget, setPendingTarget] = useState(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [expandedServers, setExpandedServers] = useState(() => new Set());
  const [isSavingPreset, setIsSavingPreset] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [presetError, setPresetError] = useState("");
  const [directMcpLeaks, setDirectMcpLeaks] = useState(null);
  const [hygieneMigrating, setHygieneMigrating] = useState(false);
  const [controlAuto, setControlAuto] = useState(null);
  const [ultraLeanBusy, setUltraLeanBusy] = useState(false);
  const [bannerNotice, setBannerNotice] = useState("");
  const [toolCallCounts, setToolCallCounts] = useState({});
  const [serverCallCounts, setServerCallCounts] = useState({});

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

  const loadTools = useCallback(async () => {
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
        await applyErrorResponse(res, `Failed to load native MCP tools (HTTP ${res.status}).`, seq);
        return null;
      }

      const data = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== requestSeqRef.current) return null;

      const normalized = normalizeTools(data);
      if (!normalized) {
        setStatus("failed");
        setErrorMessage("Failed to parse native MCP tools response.");
        return null;
      }

      if (!initializedExpandRef.current && normalized.length > 0) {
        const distinctServers = new Set(normalized.map((item) => item.server));
        setExpandedServers(distinctServers.size <= 4 ? distinctServers : new Set());
        initializedExpandRef.current = true;
      }

      setTools(normalized);
      setCustomPresets(normalizeCustomPresets(data));
      setStatus(normalized.length === 0 ? "empty" : "ready");
      return normalized;
    } catch (error) {
      if (error?.name === "AbortError" || !mountedRef.current || seq !== requestSeqRef.current) {
        return null;
      }
      setStatus("offline");
      setErrorMessage("Unable to reach 9Router server. Check that the server is running and try again.");
      return null;
    }
  }, [applyErrorResponse]);

  const loadBannerMeta = useCallback(async () => {
    try {
      const [hygieneRes, controlRes, autopsyRes] = await Promise.all([
        fetch("/api/native-hygiene", { method: "GET", cache: "no-store", headers: { Accept: "application/json" } }),
        fetch("/api/native-control", { method: "GET", cache: "no-store", headers: { Accept: "application/json" } }),
        fetch("/api/usage/token-autopsy?limit=120", { method: "GET", cache: "no-store", headers: { Accept: "application/json" } }),
      ]);
      if (!mountedRef.current) return;
      if (hygieneRes.ok) {
        const h = await hygieneRes.json().catch(() => null);
        if (h && mountedRef.current) {
          setDirectMcpLeaks(Array.isArray(h.directMcpLeaks) ? h.directMcpLeaks : []);
        }
      }
      if (controlRes.ok) {
        const c = await controlRes.json().catch(() => null);
        if (c?.auto && mountedRef.current) {
          setControlAuto({
            autoSwitchEnabled: c.auto.autoSwitchEnabled !== false,
            modeLocked: Boolean(c.auto.modeLocked),
            autoReapOnSwitch: c.auto.autoReapOnSwitch !== false,
            ultraLeanMcp: Boolean(c.auto.ultraLeanMcp),
          });
        }
      }
      if (autopsyRes.ok) {
        const a = await autopsyRes.json().catch(() => null);
        if (a && mountedRef.current) {
          setToolCallCounts(a.toolCalls && typeof a.toolCalls === "object" ? a.toolCalls : {});
          const serverMap = {};
          for (const srv of Array.isArray(a.mcpServers) ? a.mcpServers : []) {
            if (srv?.server) serverMap[srv.server.toLowerCase()] = srv;
          }
          setServerCallCounts(serverMap);
        }
      }
    } catch {}
  }, []);

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (!active) return;
      loadTools();
      loadBannerMeta();
    });
    return () => {
      active = false;
    };
  }, [loadTools, loadBannerMeta]);

  useEffect(() => {
    const handleOffline = () => {
      if (pendingRef.current || !mountedRef.current) return;
      setStatus("offline");
      setErrorMessage("Network connection lost. Waiting to reconnect.");
    };
    const handleOnline = () => {
      if (pendingRef.current || !mountedRef.current) return;
      loadTools();
    };
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, [loadTools]);

  const handleToggle = async (tool) => {
    if (!tool?.id || pendingRef.current) return;

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setStatus("offline");
      setErrorMessage("Cannot update tool state while offline.");
      return;
    }

    pendingRef.current = true;
    loadAbortRef.current?.abort();
    confirmAbortRef.current?.abort();
    const controller = new AbortController();
    confirmAbortRef.current = controller;
    const seq = ++requestSeqRef.current;

    const nextEnabled = !Boolean(tool.enabled);
    setPendingTarget(`tool:${tool.id}`);
    setErrorMessage("");

    try {
      const postRes = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ id: tool.id, enabled: Boolean(nextEnabled) }),
        signal: controller.signal,
      });

      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      if (!postRes.ok) {
        await applyErrorResponse(postRes, `Failed to update ${tool.name} (HTTP ${postRes.status}).`, seq);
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
          `Failed to confirm updated state for ${tool.name} (HTTP ${confirmRes.status}).`,
          seq
        );
        return;
      }

      const confirmData = await confirmRes.json().catch(() => null);
      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      const confirmedTools = normalizeTools(confirmData);
      if (!confirmedTools) {
        setStatus("failed");
        setErrorMessage("Confirmation fetch returned an invalid tools payload.");
        return;
      }

      setTools(confirmedTools);
      const confirmedTool = confirmedTools.find((item) => item.id === tool.id);
      if (!confirmedTool || Boolean(confirmedTool.enabled) !== nextEnabled) {
        setStatus("failed");
        setErrorMessage(`State confirmation failed for ${tool.name}.`);
        return;
      }

      setStatus(confirmedTools.length === 0 ? "empty" : "ready");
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

  const handleServerToggle = async (group) => {
    if (!group || group.allIds.length === 0 || pendingRef.current) return;

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setStatus("offline");
      setErrorMessage("Cannot update server tools while offline.");
      return;
    }

    pendingRef.current = true;
    loadAbortRef.current?.abort();
    confirmAbortRef.current?.abort();
    const controller = new AbortController();
    confirmAbortRef.current = controller;
    const seq = ++requestSeqRef.current;

    const nextEnabled = group.enabledInServer < group.totalInServer;
    setPendingTarget(`server:${group.server}`);
    setErrorMessage("");

    try {
      for (let offset = 0; offset < group.allIds.length; offset += BATCH_CHUNK_SIZE) {
        const chunk = group.allIds.slice(offset, offset + BATCH_CHUNK_SIZE);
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
            `Failed to update ${group.server} tools (HTTP ${postRes.status}).`,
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
          `Failed to confirm updated state for ${group.server} (HTTP ${confirmRes.status}).`,
          seq
        );
        return;
      }

      const confirmData = await confirmRes.json().catch(() => null);
      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      const confirmedTools = normalizeTools(confirmData);
      if (!confirmedTools) {
        setStatus("failed");
        setErrorMessage("Confirmation fetch returned an invalid tools payload.");
        return;
      }

      setTools(confirmedTools);
      setStatus(confirmedTools.length === 0 ? "empty" : "ready");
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

  const handleApplyPreset = async (preset) => {
    if (!preset || tools.length === 0 || pendingRef.current) return;

    const serverSet = preset.servers ? new Set(preset.servers) : null;
    const toEnableIds = tools
      .filter((tool) => (!serverSet || serverSet.has(tool.server)) && !tool.enabled)
      .map((tool) => tool.id);
    const toDisableIds = serverSet
      ? tools.filter((tool) => !serverSet.has(tool.server) && tool.enabled).map((tool) => tool.id)
      : [];

    if (toEnableIds.length === 0 && toDisableIds.length === 0) return;

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setStatus("offline");
      setErrorMessage("Cannot apply preset while offline.");
      return;
    }

    pendingRef.current = true;
    loadAbortRef.current?.abort();
    confirmAbortRef.current?.abort();
    const controller = new AbortController();
    confirmAbortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setPendingTarget(`preset:${preset.id}`);
    setErrorMessage("");

    try {
      const batches = [
        { ids: toEnableIds, enabled: true },
        { ids: toDisableIds, enabled: false },
      ];

      for (const batch of batches) {
        for (let offset = 0; offset < batch.ids.length; offset += BATCH_CHUNK_SIZE) {
          const chunk = batch.ids.slice(offset, offset + BATCH_CHUNK_SIZE);
          const postRes = await fetch(ENDPOINT, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({ ids: chunk, enabled: batch.enabled }),
            signal: controller.signal,
          });

          if (!mountedRef.current || seq !== requestSeqRef.current) return;

          if (!postRes.ok) {
            await applyErrorResponse(
              postRes,
              `Failed to apply preset ${preset.label} (HTTP ${postRes.status}).`,
              seq
            );
            return;
          }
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
          `Failed to confirm state after applying preset ${preset.label} (HTTP ${confirmRes.status}).`,
          seq
        );
        return;
      }

      const confirmData = await confirmRes.json().catch(() => null);
      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      const confirmedTools = normalizeTools(confirmData);
      if (!confirmedTools) {
        setStatus("failed");
        setErrorMessage("Confirmation fetch returned an invalid tools payload.");
        return;
      }

      setTools(confirmedTools);
      setStatus(confirmedTools.length === 0 ? "empty" : "ready");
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

  const handleSavePreset = async (event) => {
    event?.preventDefault();
    if (pendingRef.current) return;

    const trimmedName = presetName.trim();
    if (!trimmedName) {
      setPresetError("Enter a preset name.");
      return;
    }

    const enabledServers = Array.from(
      new Set(tools.filter((tool) => tool.enabled).map((tool) => tool.server))
    );
    if (enabledServers.length === 0) {
      setPresetError("Enable at least one tool before saving a preset.");
      return;
    }

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setPresetError("Cannot save preset while offline.");
      return;
    }

    pendingRef.current = true;
    setPendingTarget("preset:save");
    setPresetError("");

    try {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          action: "preset.save",
          name: trimmedName,
          servers: enabledServers,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!mountedRef.current) return;

      if (!res.ok) {
        setPresetError(
          typeof data?.error === "string" && data.error.trim()
            ? data.error.trim()
            : `Failed to save preset (HTTP ${res.status}).`
        );
        return;
      }

      setCustomPresets(normalizeCustomPresets(data));
      setPresetName("");
      setIsSavingPreset(false);
    } catch {
      if (!mountedRef.current) return;
      setPresetError("Unable to reach 9Router server to save preset.");
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) {
        setPendingTarget(null);
      }
    }
  };

  const handleDeletePreset = async (preset) => {
    if (!preset?.id || pendingRef.current) return;

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setPresetError("Cannot delete preset while offline.");
      return;
    }

    pendingRef.current = true;
    setPendingTarget(`preset:delete:${preset.id}`);
    setPresetError("");

    try {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          action: "preset.delete",
          id: preset.id,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!mountedRef.current) return;

      if (!res.ok) {
        setPresetError(
          typeof data?.error === "string" && data.error.trim()
            ? data.error.trim()
            : `Failed to delete preset (HTTP ${res.status}).`
        );
        return;
      }

      setCustomPresets(normalizeCustomPresets(data));
    } catch {
      if (!mountedRef.current) return;
      setPresetError("Unable to reach 9Router server to delete preset.");
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) {
        setPendingTarget(null);
      }
    }
  };

  const serverGroups = useMemo(() => {
    const map = new Map();
    for (const tool of tools) {
      let group = map.get(tool.server);
      if (!group) {
        group = {
          server: tool.server,
          tools: [],
          allIds: [],
          enabledInServer: 0,
          totalInServer: 0,
        };
        map.set(tool.server, group);
      }
      group.tools.push(tool);
      group.allIds.push(tool.id);
      group.totalInServer += 1;
      if (tool.enabled) group.enabledInServer += 1;
    }
    return Array.from(map.values()).sort((a, b) => a.server.localeCompare(b.server));
  }, [tools]);

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const hasSearch = trimmedQuery.length > 0;

  const filteredGroups = useMemo(() => {
    return serverGroups
      .map((group) => {
        const matchingTools = group.tools.filter((tool) => {
          if (statusFilter === "enabled" && !tool.enabled) return false;
          if (statusFilter === "disabled" && tool.enabled) return false;
          if (!hasSearch) return true;
          return (
            tool.name.toLowerCase().includes(trimmedQuery) ||
            tool.server.toLowerCase().includes(trimmedQuery) ||
            tool.description.toLowerCase().includes(trimmedQuery) ||
            tool.id.toLowerCase().includes(trimmedQuery)
          );
        });
        if (matchingTools.length === 0) return null;
        return {
          ...group,
          matchingTools,
        };
      })
      .filter(Boolean);
  }, [serverGroups, statusFilter, hasSearch, trimmedQuery]);

  const toggleServerCollapse = (serverName) => {
    setExpandedServers((prev) => {
      const next = new Set(prev);
      if (next.has(serverName)) next.delete(serverName);
      else next.add(serverName);
      return next;
    });
  };

  const allVisibleExpanded =
    filteredGroups.length > 0 && filteredGroups.every((group) => expandedServers.has(group.server));

  const handleToggleExpandAll = () => {
    if (allVisibleExpanded) {
      setExpandedServers(new Set());
      return;
    }
    setExpandedServers(new Set(filteredGroups.map((group) => group.server)));
  };

  const enabledCount = useMemo(() => tools.filter((tool) => tool.enabled).length, [tools]);
  const isGlobalBusy = pendingTarget !== null || status === "loading";

  const allPresets = useMemo(
    () => [
      ...MCP_PRESETS.map((preset) => ({ ...preset, isCustom: false })),
      ...customPresets.map((preset) => ({ ...preset, isCustom: true })),
    ],
    [customPresets]
  );

  const activePresetId = useMemo(() => {
    if (tools.length === 0) return null;
    for (const preset of allPresets) {
      if (preset.servers === null) {
        if (tools.every((tool) => tool.enabled)) return preset.id;
        continue;
      }
      const serverSet = new Set(preset.servers);
      const matchingTools = tools.filter((tool) => serverSet.has(tool.server));
      if (
        matchingTools.length > 0 &&
        matchingTools.every((tool) => tool.enabled) &&
        tools.every((tool) => serverSet.has(tool.server) || !tool.enabled)
      ) {
        return preset.id;
      }
    }
    return null;
  }, [tools, allPresets]);

  const handleMigrateDirectMcp = async () => {
    if (hygieneMigrating) return;
    setHygieneMigrating(true);
    setBannerNotice("");
    try {
      const res = await fetch("/api/native-hygiene", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ action: "hygiene.migrateDirectMcp", dryRun: false }),
      });
      const body = await res.json().catch(() => ({}));
      if (!mountedRef.current) return;
      if (res.ok) {
        if (body.scan && Array.isArray(body.scan.directMcpLeaks)) {
          setDirectMcpLeaks(body.scan.directMcpLeaks);
        } else {
          loadBannerMeta();
        }
        setBannerNotice("Migrated direct MCP configs to 9Router Hub.");
      } else {
        setBannerNotice(body?.error || `Migration failed (HTTP ${res.status}).`);
      }
    } catch {
      if (mountedRef.current) setBannerNotice("Failed to migrate direct MCP configs.");
    } finally {
      if (mountedRef.current) setHygieneMigrating(false);
    }
  };

  const handleToggleUltraLean = async () => {
    if (ultraLeanBusy || !controlAuto) return;
    setUltraLeanBusy(true);
    setBannerNotice("");
    const nextUltraLean = !controlAuto.ultraLeanMcp;
    try {
      const res = await fetch("/api/native-control", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          action: "auto.setConfig",
          autoSwitchEnabled: controlAuto.autoSwitchEnabled,
          modeLocked: controlAuto.modeLocked,
          autoReapOnSwitch: controlAuto.autoReapOnSwitch,
          ultraLeanMcp: nextUltraLean,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!mountedRef.current) return;
      if (res.ok && body?.auto) {
        setControlAuto({
          autoSwitchEnabled: body.auto.autoSwitchEnabled !== false,
          modeLocked: Boolean(body.auto.modeLocked),
          autoReapOnSwitch: body.auto.autoReapOnSwitch !== false,
          ultraLeanMcp: Boolean(body.auto.ultraLeanMcp),
        });
        setBannerNotice(`Ultra-Lean Mode ${nextUltraLean ? "enabled" : "disabled"}.`);
      } else {
        setBannerNotice(body?.error || `Unable to toggle Ultra-Lean Mode (HTTP ${res.status}).`);
      }
    } catch {
      if (mountedRef.current) setUltraLeanBusy(false);
      if (mountedRef.current) setBannerNotice("Failed to update Ultra-Lean Mode.");
    } finally {
      if (mountedRef.current) setUltraLeanBusy(false);
    }
  };

  return (
    <div className="max-w-4xl mx-auto space-y-4">
      <Card padding="md">
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-3 min-w-0">
            <div className="size-10 rounded-[10px] bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[20px]">handyman</span>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg font-semibold text-text-main">MCP Tools</h2>
                {tools.length > 0 && (
                  <>
                    <Badge variant="default" size="sm">
                      {enabledCount} / {tools.length} enabled
                    </Badge>
                    <Badge variant="default" size="sm">
                      {serverGroups.length} {serverGroups.length === 1 ? "server" : "servers"}
                    </Badge>
                  </>
                )}
              </div>
              <p className="text-xs text-text-muted mt-0.5">
                Enable or disable built-in native MCP tools exposed by 9Router.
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
            onClick={loadTools}
          >
            Refresh
          </Button>
        </div>
      </Card>

      <Card padding="md">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  security
                </span>
                <span className="text-xs font-semibold text-text-main">
                  Direct-MCP Leak Detector
                </span>
              </div>
              {directMcpLeaks === null ? (
                <Badge variant="default" size="sm">Checking...</Badge>
              ) : directMcpLeaks.length === 0 ? (
                <Badge variant="success" size="sm">Zero direct MCP leaks</Badge>
              ) : (
                <Badge variant="warning" size="sm">
                  {directMcpLeaks.length} leaked {directMcpLeaks.length === 1 ? "config" : "configs"}
                </Badge>
              )}
            </div>

            {directMcpLeaks && directMcpLeaks.length > 0 ? (
              <div className="rounded-[8px] border border-amber-500/30 bg-amber-500/5 p-2.5 space-y-2">
                <div className="space-y-1">
                  {directMcpLeaks.map((leak) => (
                    <div key={leak.id} className="text-[11px] font-mono text-text-muted break-all">
                      <span className="text-text-main font-semibold">{leak.label}:</span>{" "}
                      {leak.directServers.join(", ")} ({leak.path})
                    </div>
                  ))}
                </div>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  icon="hub"
                  loading={hygieneMigrating}
                  disabled={hygieneMigrating}
                  onClick={handleMigrateDirectMcp}
                >
                  Migrate to 9Router Hub
                </Button>
              </div>
            ) : (
              <p className="text-[11px] text-text-muted">
                Client configs route exclusively through the unified 9Router MCP hub.
              </p>
            )}
          </div>

          <div className="flex items-start justify-between gap-3 md:border-l md:border-border-subtle md:pl-4">
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  bolt
                </span>
                <span id="ultra-lean-mcp-label" className="text-xs font-semibold text-text-main">
                  9router_guide Meta-Tool &amp; Ultra-Lean Mode
                </span>
                <Badge variant={controlAuto?.ultraLeanMcp ? "success" : "default"} size="sm">
                  {controlAuto?.ultraLeanMcp ? "Active" : "Standard"}
                </Badge>
              </div>
              <p className="text-[11px] text-text-muted leading-relaxed">
                All 817 tools stay callable via <code className="font-mono">9router_guide(call_mcp)</code> without bloating <code className="font-mono">tools/list</code>.
              </p>
              {bannerNotice && (
                <p className="text-[11px] text-primary font-medium">{bannerNotice}</p>
              )}
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={Boolean(controlAuto?.ultraLeanMcp)}
              aria-labelledby="ultra-lean-mcp-label"
              aria-busy={ultraLeanBusy}
              disabled={!controlAuto || ultraLeanBusy}
              onClick={handleToggleUltraLean}
              className={cn(
                "relative inline-flex w-11 h-6 shrink-0 cursor-pointer rounded-full mt-0.5",
                "transition-colors duration-200 ease-in-out",
                "focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40",
                controlAuto?.ultraLeanMcp ? "bg-brand-500" : "bg-surface-3",
                (!controlAuto || ultraLeanBusy) && "opacity-50 cursor-not-allowed"
              )}
            >
              <span
                className={cn(
                  "pointer-events-none inline-block size-5 mt-0.5 rounded-full bg-white shadow-sm",
                  "transform transition duration-200 ease-in-out",
                  controlAuto?.ultraLeanMcp ? "translate-x-5" : "translate-x-0.5"
                )}
              />
            </button>
          </div>
        </div>
      </Card>

      {status === "loading" && tools.length === 0 && (
        <Card padding="md" role="status" aria-live="polite" aria-busy="true">
          <div className="flex items-center justify-center gap-3 py-8 text-sm text-text-muted">
            <span className="material-symbols-outlined animate-spin text-[20px] text-primary">
              progress_activity
            </span>
            <span>Loading native MCP tools...</span>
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
              onClick={loadTools}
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
                  {errorMessage || "Authentication is required to manage native MCP tools."}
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
                onClick={loadTools}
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
                  {errorMessage || "Failed to communicate with /api/native-mcp."}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon="refresh"
              disabled={pendingTarget !== null}
              onClick={loadTools}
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
              extension_off
            </span>
            <h3 className="text-sm font-semibold text-text-main">No Native MCP Tools</h3>
            <p className="text-xs text-text-muted mt-1">
              No built-in MCP tools are currently registered on this server.
            </p>
          </div>
        </Card>
      )}

      {tools.length > 0 && status !== "unauthorized" && (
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
                  placeholder="Search tools, servers, or descriptions..."
                  aria-label="Search MCP tools"
                  className="w-full h-8 pl-9 pr-3 text-xs rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                />
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <div className="inline-flex items-center rounded-[8px] border border-border bg-surface p-0.5">
                  {[
                    { key: "all", label: "All" },
                    { key: "enabled", label: "Enabled" },
                    { key: "disabled", label: "Disabled" },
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

            <div className="border-t border-border-subtle pt-2.5 mt-2.5 space-y-2">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-xs font-medium text-text-muted mr-1">Presets:</span>
                {allPresets.map((preset) => {
                  const isActive = activePresetId === preset.id;
                  const isPresetPending =
                    pendingTarget === `preset:${preset.id}` ||
                    pendingTarget === `preset:delete:${preset.id}`;

                  if (preset.isCustom) {
                    return (
                      <div
                        key={preset.id}
                        className={cn(
                          "inline-flex items-center rounded-full border transition-colors",
                          isActive
                            ? "bg-primary/15 text-primary border-primary/30"
                            : "bg-surface text-text-muted border-border hover:text-text-main hover:bg-surface-2/60",
                          isGlobalBusy && "opacity-50"
                        )}
                      >
                        <button
                          type="button"
                          disabled={isGlobalBusy}
                          aria-pressed={isActive}
                          aria-busy={isPresetPending}
                          onClick={() => handleApplyPreset(preset)}
                          className={cn(
                            "inline-flex items-center gap-1 pl-2.5 pr-1 py-1 text-xs font-medium cursor-pointer",
                            isGlobalBusy && "cursor-not-allowed"
                          )}
                        >
                          {isPresetPending && (
                            <span className="material-symbols-outlined animate-spin text-[13px]">
                              progress_activity
                            </span>
                          )}
                          <span>{preset.label}</span>
                        </button>
                        <button
                          type="button"
                          disabled={isGlobalBusy}
                          aria-label={`Delete preset ${preset.label}`}
                          onClick={() => handleDeletePreset(preset)}
                          className={cn(
                            "pr-2 pl-0.5 py-1 text-xs leading-none opacity-60 hover:opacity-100 hover:text-red-500 transition-colors cursor-pointer",
                            isGlobalBusy && "cursor-not-allowed"
                          )}
                        >
                          ×
                        </button>
                      </div>
                    );
                  }

                  return (
                    <button
                      key={preset.id}
                      type="button"
                      disabled={isGlobalBusy}
                      aria-pressed={isActive}
                      aria-busy={isPresetPending}
                      onClick={() => handleApplyPreset(preset)}
                      className={cn(
                        "inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-full border transition-colors cursor-pointer",
                        isActive
                          ? "bg-primary/15 text-primary border-primary/30"
                          : "bg-surface text-text-muted border-border hover:text-text-main hover:bg-surface-2/60",
                        isGlobalBusy && "opacity-50 cursor-not-allowed"
                      )}
                    >
                      {isPresetPending && (
                        <span className="material-symbols-outlined animate-spin text-[13px]">
                          progress_activity
                        </span>
                      )}
                      <span>{preset.label}</span>
                    </button>
                  );
                })}

                {!isSavingPreset ? (
                  <button
                    type="button"
                    disabled={isGlobalBusy}
                    onClick={() => {
                      setIsSavingPreset(true);
                      setPresetName("");
                      setPresetError("");
                    }}
                    className={cn(
                      "inline-flex items-center px-2.5 py-1 text-xs font-medium rounded-full border border-dashed border-border text-text-muted hover:text-text-main hover:border-text-muted transition-colors cursor-pointer",
                      isGlobalBusy && "opacity-50 cursor-not-allowed"
                    )}
                  >
                    + Save preset
                  </button>
                ) : (
                  <form
                    onSubmit={handleSavePreset}
                    className="inline-flex items-center gap-1.5 flex-wrap"
                  >
                    <input
                      type="text"
                      value={presetName}
                      onChange={(e) => {
                        setPresetName(e.target.value);
                        if (presetError) setPresetError("");
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          setIsSavingPreset(false);
                          setPresetName("");
                          setPresetError("");
                        }
                      }}
                      placeholder="Preset name"
                      aria-label="Preset name"
                      disabled={isGlobalBusy}
                      autoFocus
                      className="h-7 w-36 px-2.5 text-xs rounded-[6px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                    />
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      loading={pendingTarget === "preset:save"}
                      disabled={isGlobalBusy}
                    >
                      Save
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={isGlobalBusy}
                      onClick={() => {
                        setIsSavingPreset(false);
                        setPresetName("");
                        setPresetError("");
                      }}
                    >
                      Cancel
                    </Button>
                  </form>
                )}
              </div>

              {presetError && (
                <p role="alert" className="text-xs text-red-500">
                  {presetError}
                </p>
              )}
            </div>
          </Card>

          {filteredGroups.length === 0 ? (
            <Card padding="md" role="status">
              <div className="text-center py-6">
                <p className="text-sm font-medium text-text-main">No matching tools</p>
                <p className="text-xs text-text-muted mt-1">
                  Adjust your search query or status filter.
                </p>
              </div>
            </Card>
          ) : (
            <div className="space-y-3" role="list" aria-label="MCP Servers">
              {filteredGroups.map((group) => {
                const isExpanded = hasSearch || expandedServers.has(group.server);
                const isServerPending = pendingTarget === `server:${group.server}`;
                const allServerEnabled =
                  group.totalInServer > 0 && group.enabledInServer === group.totalInServer;

                return (
                  <Card key={group.server} padding="none" role="listitem">
                    <div className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-surface-2/40 transition-colors">
                      <button
                        type="button"
                        onClick={() => toggleServerCollapse(group.server)}
                        aria-expanded={isExpanded}
                        className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[18px] text-text-muted shrink-0">
                          {isExpanded ? "expand_more" : "chevron_right"}
                        </span>
                        <span className="text-sm font-semibold text-text-main truncate">
                          {group.server}
                        </span>
                        <Badge
                          variant={group.enabledInServer > 0 ? "success" : "default"}
                          size="sm"
                        >
                          {group.enabledInServer} / {group.totalInServer}
                        </Badge>
                        {serverCallCounts[group.server] && (
                          <Badge
                            variant={serverCallCounts[group.server].calls === 0 ? "warning" : "default"}
                            size="sm"
                          >
                            {serverCallCounts[group.server].calls} calls · ~{serverCallCounts[group.server].maxSchemaTokens} tok
                          </Badge>
                        )}
                      </button>

                      <button
                        type="button"
                        role="switch"
                        aria-checked={allServerEnabled}
                        aria-label={`Toggle all tools in ${group.server}`}
                        aria-busy={isServerPending}
                        disabled={isGlobalBusy}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleServerToggle(group);
                        }}
                        className={cn(
                          "relative inline-flex w-11 h-6 shrink-0 cursor-pointer rounded-full",
                          "transition-colors duration-200 ease-in-out",
                          "focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40",
                          allServerEnabled ? "bg-brand-500" : "bg-surface-3",
                          isGlobalBusy && "opacity-50 cursor-not-allowed"
                        )}
                      >
                        <span
                          className={cn(
                            "pointer-events-none inline-block size-5 mt-0.5 rounded-full bg-white shadow-sm",
                            "transform transition duration-200 ease-in-out",
                            allServerEnabled ? "translate-x-5" : "translate-x-0.5"
                          )}
                        />
                      </button>
                    </div>

                    {isExpanded && (
                      <div
                        className="divide-y divide-border-subtle border-t border-border-subtle"
                        role="list"
                        aria-label={`${group.server} tools`}
                      >
                        {group.matchingTools.map((tool) => {
                          const isPending = pendingTarget === `tool:${tool.id}`;
                          return (
                            <div
                              key={tool.id}
                              role="listitem"
                              className="flex items-center justify-between gap-4 px-4 py-3 pl-10 hover:bg-surface-2/40 transition-colors"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span
                                    id={`native-mcp-tool-label-${tool.id}`}
                                    className="text-sm font-medium text-text-main"
                                  >
                                    {tool.name}
                                  </span>
                                  <Badge variant={tool.enabled ? "success" : "default"} size="sm" dot>
                                    {tool.enabled ? "Enabled" : "Disabled"}
                                  </Badge>
                                  {(() => {
                                    const calls =
                                      toolCallCounts[tool.name] ??
                                      toolCallCounts[tool.id] ??
                                      toolCallCounts[`mcp__${tool.server}__${tool.name}`];
                                    if (typeof calls !== "number") return null;
                                    return (
                                      <Badge variant={calls === 0 ? "warning" : "default"} size="sm">
                                        {calls} {calls === 1 ? "call" : "calls"}
                                      </Badge>
                                    );
                                  })()}
                                </div>
                                {tool.description && (
                                  <p className="text-xs text-text-muted mt-0.5 truncate">
                                    {tool.description}
                                  </p>
                                )}
                              </div>

                              <button
                                type="button"
                                role="switch"
                                aria-checked={Boolean(tool.enabled)}
                                aria-labelledby={`native-mcp-tool-label-${tool.id}`}
                                aria-busy={isPending}
                                disabled={isGlobalBusy}
                                onClick={() => handleToggle(tool)}
                                className={cn(
                                  "relative inline-flex w-11 h-6 shrink-0 cursor-pointer rounded-full",
                                  "transition-colors duration-200 ease-in-out",
                                  "focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40",
                                  tool.enabled ? "bg-brand-500" : "bg-surface-3",
                                  isGlobalBusy && "opacity-50 cursor-not-allowed"
                                )}
                              >
                                <span
                                  className={cn(
                                    "pointer-events-none inline-block size-5 mt-0.5 rounded-full bg-white shadow-sm",
                                    "transform transition duration-200 ease-in-out",
                                    tool.enabled ? "translate-x-5" : "translate-x-0.5"
                                  )}
                                />
                              </button>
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

      <div className="rounded-[10px] border border-border bg-surface px-4 py-3 text-xs text-text-muted space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>
            IDE Hub: <code className="font-mono text-text-main">9router-mcp-hub</code> (auto-refreshes IDE tools)
          </span>
          <code className="font-mono text-text-main">{UNIFIED_MCP_ENDPOINT}</code>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 border-t border-border-subtle">
          <span className="font-medium text-text-main">CLI:</span>
          <code className="font-mono text-text-main">9router-mcp add &lt;name&gt; -- &lt;command&gt; [args]</code>
          <code className="font-mono text-text-main">9router-mcp add-url &lt;name&gt; &lt;https://...&gt;</code>
          <code className="font-mono text-text-main">9router-mcp sync</code>
        </div>
      </div>
    </div>
  );
}
