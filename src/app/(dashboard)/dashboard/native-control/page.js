"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Badge, Button, Card } from "@/shared/components";
import { cn } from "@/shared/utils/cn";

const ENDPOINT = "/api/native-control";
const CLAUDE_MODES = ["default", "acceptEdits", "plan", "bypassPermissions"];
const HERMES_APPROVAL_MODES = ["off", "smart", "manual"];
const TOKEN_SAVER_ITEMS = [
  { field: "rtkEnabled", label: "RTK", desc: "Compress tool results before model context" },
  { field: "ponytailEnabled", label: "Ponytail", desc: "Inject minimalist senior-dev prompt mode" },
  { field: "cavemanEnabled", label: "Caveman", desc: "Ultra-terse output compression" },
  {
    field: "antigravityFilterBypassEnabled",
    label: "Filter Bypass",
    desc: "Auto-retry once on false upstream filter refusals",
  },
];
const QUICK_LINKS = [
  { href: "/dashboard/native-mcp", label: "MCP Tools", icon: "handyman" },
  { href: "/dashboard/native-hooks", label: "Hooks", icon: "webhook" },
  { href: "/dashboard/native-permissions", label: "Permissions", icon: "shield_lock" },
  { href: "/dashboard/native-activity", label: "Activity", icon: "history" },
];

const GUIDE_MODES = ["eco", "code", "hardware", "research", "web", "full", "auto"];
const HYGIENE_SAFE_TARGETS = ["orphaned-clones", "tools-backup", "file-history-30d"];
const TOKEN_BAR_SEGMENTS = [
  { key: "claudeMdTokens", label: "CLAUDE.md", color: "bg-brand-500" },
  { key: "rulesTokens", label: "Rules", color: "bg-emerald-500" },
  { key: "agentsTokens", label: "Agents", color: "bg-amber-500" },
  { key: "skillsTokens", label: "Skills", color: "bg-sky-500" },
  { key: "favoritesTokens", label: "Favorites", color: "bg-rose-500" },
];

function SwitchControl({ checked, disabled, busy, label, labelId, onToggle }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={Boolean(checked)}
      aria-label={labelId ? undefined : label}
      aria-labelledby={labelId}
      aria-busy={busy}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        "relative inline-flex w-11 h-6 shrink-0 cursor-pointer rounded-full",
        "transition-colors duration-200 ease-in-out",
        "focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40",
        checked ? "bg-brand-500" : "bg-surface-3",
        disabled && "opacity-50 cursor-not-allowed"
      )}
    >
      <span
        className={cn(
          "pointer-events-none inline-block size-5 mt-0.5 rounded-full bg-white shadow-sm",
          "transform transition duration-200 ease-in-out",
          checked ? "translate-x-5" : "translate-x-0.5"
        )}
      />
    </button>
  );
}

function formatTokens(count) {
  const num = Number(count) || 0;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
  return String(num);
}

function formatKb(bytes) {
  const num = Number(bytes) || 0;
  return `${(num / 1024).toFixed(1)} KB`;
}

export default function NativeControlPage() {
  const [data, setData] = useState(null);
  const [status, setStatus] = useState("loading");
  const [errorMessage, setErrorMessage] = useState("");
  const [pendingTarget, setPendingTarget] = useState(null);
  const [reapIdle, setReapIdle] = useState(true);
  const [ruleHarnessFilter, setRuleHarnessFilter] = useState("all");
  const [ruleSearch, setRuleSearch] = useState("");
  const [lastNotice, setLastNotice] = useState("");
  const [detectCwd, setDetectCwd] = useState("");
  const [detectPrompt, setDetectPrompt] = useState("");
  const [detectResult, setDetectResult] = useState(null);
  const [openSections, setOpenSections] = useState(() => ({
    slim: true,
    guide: false,
    profiles: false,
    hygiene: false,
    projectProfile: false,
    docPins: false,
    dejaVuHints: false,
    canary: false,
  }));
  const [slimBusy, setSlimBusy] = useState("");
  const [slimFeedback, setSlimFeedback] = useState(null);
  const [guidePrompt, setGuidePrompt] = useState("");
  const [guideCwd, setGuideCwd] = useState("");
  const [guideSessionId, setGuideSessionId] = useState("default");
  const [guideBusy, setGuideBusy] = useState(false);
  const [guideResult, setGuideResult] = useState(null);
  const [guideProfiles, setGuideProfiles] = useState({ sessionProfiles: {}, keyProfiles: {} });
  const [profileBusy, setProfileBusy] = useState("");
  const [newSessionKey, setNewSessionKey] = useState("");
  const [newSessionMode, setNewSessionMode] = useState("auto");
  const [hygieneData, setHygieneData] = useState(null);
  const [hygieneBusy, setHygieneBusy] = useState("");
  const [hygieneFeedback, setHygieneFeedback] = useState(null);
  const [localRegistry, setLocalRegistry] = useState(null);
  const [registryLoading, setRegistryLoading] = useState(false);
  const [registryError, setRegistryError] = useState("");
  const [pendingRegistryServers, setPendingRegistryServers] = useState(() => new Set());
  const [projectProfileCwd, setProjectProfileCwd] = useState("");
  const [projectProfileData, setProjectProfileData] = useState(null);
  const [profileDefaultCombo, setProfileDefaultCombo] = useState("");
  const [profileSmartMode, setProfileSmartMode] = useState("auto");
  const [profileVerifyFastCmd, setProfileVerifyFastCmd] = useState("");
  const [profileMcpWorkingSet, setProfileMcpWorkingSet] = useState("");
  const [profileAllowedDirs, setProfileAllowedDirs] = useState("");
  const [projectProfileBusy, setProjectProfileBusy] = useState(false);
  const [projectProfileFeedback, setProjectProfileFeedback] = useState(null);
  const [docPins, setDocPins] = useState([]);
  const [docPinSearchResults, setDocPinSearchResults] = useState(null);
  const [docPinQuery, setDocPinQuery] = useState("");
  const [docPinKey, setDocPinKey] = useState("");
  const [docPinTitle, setDocPinTitle] = useState("");
  const [docPinVersion, setDocPinVersion] = useState("");
  const [docPinContent, setDocPinContent] = useState("");
  const [docPinBusy, setDocPinBusy] = useState("");
  const [docPinError, setDocPinError] = useState("");
  const [dejaVuHints, setDejaVuHints] = useState([]);
  const [dejaVuBusy, setDejaVuBusy] = useState("");
  const [dejaVuError, setDejaVuError] = useState("");
  const [hintPattern, setHintPattern] = useState("");
  const [hintCause, setHintCause] = useState("");
  const [hintFix, setHintFix] = useState("");
  const [canaryHealthUrl, setCanaryHealthUrl] = useState("http://127.0.0.1:20128/api/health");
  const [canarySampleCount, setCanarySampleCount] = useState("3");
  const [canaryMaxRssMb, setCanaryMaxRssMb] = useState("1024");
  const [canaryBusy, setCanaryBusy] = useState(false);
  const [canaryError, setCanaryError] = useState("");
  const [canaryResult, setCanaryResult] = useState(null);

  const mountedRef = useRef(false);
  const pendingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const abortRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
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

  const loadState = useCallback(async () => {
    if (pendingRef.current) return null;

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setStatus("offline");
      setErrorMessage("Browser is offline. Reconnect to reach the local 9Router server.");
      return null;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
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
        await applyErrorResponse(res, `Failed to load control state (HTTP ${res.status}).`, seq);
        return null;
      }

      const raw = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== requestSeqRef.current) return null;

      if (!raw || typeof raw !== "object" || !Array.isArray(raw.modes) || !raw.rules) {
        setStatus("failed");
        setErrorMessage("Failed to parse native control response.");
        return null;
      }

      setData(raw);
      setStatus("ready");
      return raw;
    } catch (error) {
      if (error?.name === "AbortError" || !mountedRef.current || seq !== requestSeqRef.current) {
        return null;
      }
      setStatus("offline");
      setErrorMessage("Unable to reach 9Router server. Check that the server is running and try again.");
      return null;
    }
  }, [applyErrorResponse]);

  const loadGuideProfiles = useCallback(async () => {
    try {
      const res = await fetch("/api/native-guide", {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!res.ok || !mountedRef.current) return;
      const body = await res.json().catch(() => null);
      if (!body || !mountedRef.current) return;
      setGuideProfiles({
        sessionProfiles: body.sessionProfiles && typeof body.sessionProfiles === "object" ? body.sessionProfiles : {},
        keyProfiles: body.keyProfiles && typeof body.keyProfiles === "object" ? body.keyProfiles : {},
      });
    } catch {}
  }, []);

  const loadHygiene = useCallback(async () => {
    try {
      const res = await fetch("/api/native-hygiene", {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!res.ok || !mountedRef.current) return;
      const body = await res.json().catch(() => null);
      if (body && mountedRef.current) {
        setHygieneData(body);
      }
    } catch {}
  }, []);

  const loadLocalRegistry = useCallback(async () => {
    setRegistryLoading(true);
    setRegistryError("");
    try {
      const res = await fetch("/api/native-mcp", {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!mountedRef.current) return;
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setRegistryError(
          typeof body?.error === "string" && body.error.trim()
            ? body.error.trim()
            : `Failed to load local MCP registry (HTTP ${res.status}).`
        );
        return;
      }
      if (body?.localRegistry && typeof body.localRegistry === "object") {
        setLocalRegistry({
          servers: Array.isArray(body.localRegistry.servers) ? body.localRegistry.servers : [],
          profiles:
            body.localRegistry.profiles && typeof body.localRegistry.profiles === "object"
              ? body.localRegistry.profiles
              : {},
        });
      }
    } catch {
      if (mountedRef.current) {
        setRegistryError("Unable to reach /api/native-mcp.");
      }
    } finally {
      if (mountedRef.current) setRegistryLoading(false);
    }
  }, []);

  const loadProjectProfile = useCallback(async (cwdOverride) => {
    setProjectProfileBusy(true);
    setProjectProfileFeedback(null);
    try {
      const targetCwd = typeof cwdOverride === "string" ? cwdOverride.trim() : "";
      const qs = targetCwd ? `?cwd=${encodeURIComponent(targetCwd)}` : "";
      const res = await fetch(`/api/native-control/project-profile${qs}`, {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      const body = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        if (res.status !== 401) {
          setProjectProfileFeedback({ ok: false, message: body?.error || `HTTP ${res.status}` });
        }
        return;
      }
      if (body && typeof body === "object") {
        setProjectProfileData(body);
        const profile = body.profile && typeof body.profile === "object" ? body.profile : {};
        setProfileDefaultCombo(typeof profile.default_combo === "string" ? profile.default_combo : "");
        setProfileSmartMode(typeof profile.smart_mode === "string" && profile.smart_mode ? profile.smart_mode : "auto");
        setProfileVerifyFastCmd(typeof profile.verify_fast_cmd === "string" ? profile.verify_fast_cmd : "");
        setProfileMcpWorkingSet(Array.isArray(profile.mcp_working_set) ? profile.mcp_working_set.join(", ") : "");
        setProfileAllowedDirs(Array.isArray(profile.allowed_dirs) ? profile.allowed_dirs.join(", ") : "");
      }
    } catch {
      if (mountedRef.current) {
        setProjectProfileFeedback({ ok: false, message: "Unable to load project profile." });
      }
    } finally {
      if (mountedRef.current) setProjectProfileBusy(false);
    }
  }, []);

  const loadDocPins = useCallback(async (qOverride = "") => {
    const query = typeof qOverride === "string" ? qOverride.trim() : "";
    try {
      const qs = query ? `?q=${encodeURIComponent(query)}` : "";
      const res = await fetch(`/api/knowledge/doc-pin${qs}`, {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      const body = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        if (res.status !== 401) {
          setDocPinError(body?.error || `HTTP ${res.status}`);
        }
        return;
      }
      if (query) {
        setDocPinSearchResults(Array.isArray(body?.results) ? body.results : []);
      } else {
        setDocPins(Array.isArray(body?.docs) ? body.docs : []);
        setDocPinSearchResults(null);
      }
      setDocPinError("");
    } catch {
      if (mountedRef.current) {
        setDocPinError("Unable to load pinned docs.");
      }
    }
  }, []);

  const loadDejaVuHints = useCallback(async () => {
    try {
      const res = await fetch("/api/native-knowledge/hints", {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      const body = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        if (res.status !== 401) {
          setDejaVuError(body?.error || `HTTP ${res.status}`);
        }
        return;
      }
      setDejaVuHints(Array.isArray(body?.hints) ? body.hints : []);
      setDejaVuError("");
    } catch {
      if (mountedRef.current) {
        setDejaVuError("Unable to load deja-vu hints.");
      }
    }
  }, []);

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (!active) return;
      loadState();
      loadGuideProfiles();
      loadHygiene();
      loadLocalRegistry();
      loadProjectProfile();
      loadDocPins();
      loadDejaVuHints();
    });
    return () => {
      active = false;
    };
  }, [loadState, loadGuideProfiles, loadHygiene, loadLocalRegistry, loadProjectProfile, loadDocPins, loadDejaVuHints]);

  const sendAction = async (targetKey, payload, errorLabel, successLabel) => {
    if (pendingRef.current) return;

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setStatus("offline");
      setErrorMessage("Cannot update settings while offline.");
      return;
    }

    pendingRef.current = true;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setPendingTarget(targetKey);
    setErrorMessage("");
    setLastNotice("");

    try {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      if (!res.ok) {
        await applyErrorResponse(res, `Failed to update ${errorLabel} (HTTP ${res.status}).`, seq);
        return;
      }

      const raw = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== requestSeqRef.current) return;

      if (!raw || typeof raw !== "object" || !Array.isArray(raw.modes) || !raw.rules) {
        setStatus("failed");
        setErrorMessage("Server returned an invalid control payload.");
        return;
      }

      setData(raw);
      setStatus("ready");
      if (successLabel) setLastNotice(successLabel);
      return raw;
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

  const allRules = useMemo(() => {
    if (!data?.rules) return [];
    const claudeRules = Array.isArray(data.rules.claude) ? data.rules.claude : [];
    const geminiRules = Array.isArray(data.rules.gemini) ? data.rules.gemini : [];
    return [...claudeRules, ...geminiRules];
  }, [data]);

  const filteredRules = useMemo(() => {
    const q = ruleSearch.trim().toLowerCase();
    return allRules.filter((rule) => {
      if (ruleHarnessFilter !== "all" && rule.harness !== ruleHarnessFilter) return false;
      if (q && !rule.name.toLowerCase().includes(q) && !rule.harness.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [allRules, ruleHarnessFilter, ruleSearch]);

  const enabledRulesCount = useMemo(
    () => allRules.filter((rule) => rule.enabled).length,
    [allRules]
  );

  const isGlobalBusy = pendingTarget !== null || status === "loading";
  const mcpTokens = data?.mcp?.estSchemaTokens || 0;
  const ruleTokens = data?.rules?.activeEstTokens || 0;
  const totalContextTokens = mcpTokens + ruleTokens;

  const claudeDenyPresets = data?.permissions?.claude?.denyPresets || [];
  const claudeDenyAllEnabled =
    claudeDenyPresets.length > 0 && claudeDenyPresets.every((preset) => preset.enabled);
  const claudeDefaultMode = data?.permissions?.claude?.defaultMode || "default";
  const hermesApprovalsMode = data?.permissions?.hermes?.approvals?.mode || "off";
  const hermesHardStop = Boolean(data?.permissions?.hermes?.tool_loop_guardrails?.hard_stop_enabled);

  const bridgeProbe = data?.stackHealth?.bridge;
  const bridgeRamMb =
    typeof bridgeProbe?.totalChildRssMb === "number" ? bridgeProbe.totalChildRssMb : 0;
  const bridgeProcs =
    typeof bridgeProbe?.activeCount === "number" ? bridgeProbe.activeCount : 0;

  const autoConfig = {
    autoSwitchEnabled: data?.auto?.autoSwitchEnabled !== false,
    modeLocked: Boolean(data?.auto?.modeLocked),
    autoReapOnSwitch: data?.auto?.autoReapOnSwitch !== false,
  };
  const lastAutoDetect = data?.auto?.lastAutoDetect || null;
  const autoStatusBadge = autoConfig.modeLocked
    ? { label: "Locked", variant: "warning" }
    : autoConfig.autoSwitchEnabled
      ? { label: "Auto ON", variant: "success" }
      : { label: "Manual", variant: "default" };

  const updateAutoConfig = (patch, targetKey, notice) =>
    sendAction(
      targetKey,
      { action: "auto.setConfig", ...autoConfig, ...patch },
      "auto-switch config",
      notice
    );

  const runDetectTest = async (apply) => {
    const raw = await sendAction(
      apply ? "auto:detectApply" : "auto:detectPreview",
      {
        action: "auto.detect",
        cwd: detectCwd.trim(),
        prompt: detectPrompt,
        trigger: "prompt",
        apply,
      },
      "auto-detect",
      apply ? "Auto-detect evaluated" : "Auto-detect preview ready"
    );
    if (raw?.actionResult?.detection) {
      setDetectResult(raw.actionResult);
    }
  };

  const toggleSection = (key) => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const runHarnessSlim = async (actionKey, payload, notice) => {
    if (slimBusy) return;
    setSlimBusy(actionKey);
    setSlimFeedback(null);
    try {
      const res = await fetch("/api/native-knowledge", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!mountedRef.current) return;
      setSlimFeedback({ ok: res.ok, status: res.status, body });
      if (res.ok) {
        setLastNotice(notice);
        if (payload.action === "harness.restore" || payload.dryRun === false) {
          loadState();
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        setSlimFeedback({ ok: false, body: { error: err?.message || "Request failed" } });
      }
    } finally {
      if (mountedRef.current) setSlimBusy("");
    }
  };

  const runGuideSimulation = async () => {
    if (guideBusy) return;
    setGuideBusy(true);
    setGuideResult(null);
    try {
      const payload = {
        action: "route",
        prompt: guidePrompt,
        cwd: guideCwd.trim(),
        sessionKey: guideSessionId.trim() || "default",
      };
      const res = await fetch("/api/native-guide", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!mountedRef.current) return;
      setGuideResult({ ok: res.ok, ...body });
    } catch (err) {
      if (mountedRef.current) {
        setGuideResult({ ok: false, error: err?.message || "Simulation failed" });
      }
    } finally {
      if (mountedRef.current) setGuideBusy(false);
    }
  };

  const updateSessionMode = async (sessionKey, modeId) => {
    const trimmed = String(sessionKey || "").trim();
    if (!trimmed || profileBusy) return;
    setProfileBusy(`session:${trimmed}`);
    try {
      const res = await fetch("/api/native-guide", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          action: "session.setMode",
          sessionKey: trimmed,
          modeId: !modeId || modeId === "auto" ? null : modeId,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!mountedRef.current) return;
      if (res.ok) {
        setGuideProfiles((prev) => ({
          ...prev,
          sessionProfiles:
            body.sessionProfiles && typeof body.sessionProfiles === "object"
              ? body.sessionProfiles
              : prev.sessionProfiles,
        }));
        setLastNotice(`Session ${trimmed} set to ${modeId || "default"}`);
      }
    } finally {
      if (mountedRef.current) setProfileBusy("");
    }
  };

  const runHygieneAction = async (busyKey, payload, notice) => {
    if (hygieneBusy) return;
    setHygieneBusy(busyKey);
    setHygieneFeedback(null);
    try {
      const res = await fetch("/api/native-hygiene", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!mountedRef.current) return;
      setHygieneFeedback({ ok: res.ok, status: res.status, result: body.result || body });
      if (res.ok) {
        if (body.scan) setHygieneData(body.scan);
        setLastNotice(notice);
      }
    } catch (err) {
      if (mountedRef.current) {
        setHygieneFeedback({ ok: false, result: { error: err?.message || "Request failed" } });
      }
    } finally {
      if (mountedRef.current) setHygieneBusy("");
    }
  };

  const saveProjectProfileHandler = async () => {
    if (projectProfileBusy) return;
    const profilePayload = {
      default_combo: profileDefaultCombo.trim(),
      smart_mode: profileSmartMode.trim() || "auto",
      verify_fast_cmd: profileVerifyFastCmd.trim(),
      mcp_working_set: profileMcpWorkingSet
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      allowed_dirs: profileAllowedDirs
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    };
    if (
      projectProfileData?.profile?.compression_flags &&
      typeof projectProfileData.profile.compression_flags === "object"
    ) {
      profilePayload.compression_flags = projectProfileData.profile.compression_flags;
    }
    setProjectProfileBusy(true);
    setProjectProfileFeedback(null);
    try {
      const res = await fetch("/api/native-control/project-profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          cwd: projectProfileCwd.trim() || undefined,
          profile: profilePayload,
        }),
      });
      const body = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setProjectProfileFeedback({ ok: false, message: body?.error || `HTTP ${res.status}` });
        return;
      }
      setProjectProfileData({ ...body, found: true });
      if (body?.profile && typeof body.profile === "object") {
        setProfileDefaultCombo(typeof body.profile.default_combo === "string" ? body.profile.default_combo : "");
        setProfileSmartMode(typeof body.profile.smart_mode === "string" && body.profile.smart_mode ? body.profile.smart_mode : "auto");
        setProfileVerifyFastCmd(typeof body.profile.verify_fast_cmd === "string" ? body.profile.verify_fast_cmd : "");
        setProfileMcpWorkingSet(Array.isArray(body.profile.mcp_working_set) ? body.profile.mcp_working_set.join(", ") : "");
        setProfileAllowedDirs(Array.isArray(body.profile.allowed_dirs) ? body.profile.allowed_dirs.join(", ") : "");
      }
      setProjectProfileFeedback({ ok: true, message: `Saved ${body?.profilePath || ".9router.json"}` });
      setLastNotice("Project profile saved");
    } catch {
      if (mountedRef.current) {
        setProjectProfileFeedback({ ok: false, message: "Unable to save project profile." });
      }
    } finally {
      if (mountedRef.current) setProjectProfileBusy(false);
    }
  };

  const pinDocHandler = async () => {
    if (docPinBusy) return;
    const docKey = docPinKey.trim();
    const content = docPinContent.trim();
    if (!docKey || !content) {
      setDocPinError("docKey and content are required.");
      return;
    }
    setDocPinBusy("pin");
    setDocPinError("");
    try {
      const res = await fetch("/api/knowledge/doc-pin", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          docKey,
          title: docPinTitle.trim() || docKey,
          version: docPinVersion.trim(),
          content,
        }),
      });
      const body = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setDocPinError(body?.error || `HTTP ${res.status}`);
        return;
      }
      setDocPinKey("");
      setDocPinTitle("");
      setDocPinVersion("");
      setDocPinContent("");
      setLastNotice(`Pinned ${docKey}`);
      await loadDocPins();
    } catch {
      if (mountedRef.current) {
        setDocPinError("Unable to pin document.");
      }
    } finally {
      if (mountedRef.current) setDocPinBusy("");
    }
  };

  const unpinDocHandler = async (docKey) => {
    if (!docKey || docPinBusy) return;
    setDocPinBusy(`del:${docKey}`);
    setDocPinError("");
    try {
      const res = await fetch(`/api/knowledge/doc-pin?docKey=${encodeURIComponent(docKey)}`, {
        method: "DELETE",
        headers: { Accept: "application/json" },
      });
      const body = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setDocPinError(body?.error || `HTTP ${res.status}`);
        return;
      }
      setDocPins((prev) => prev.filter((item) => item.docKey !== docKey));
      if (docPinSearchResults) {
        setDocPinSearchResults((prev) => (prev ? prev.filter((item) => item.docKey !== docKey) : null));
      }
      setLastNotice(`Unpinned ${docKey}`);
    } catch {
      if (mountedRef.current) {
        setDocPinError("Unable to unpin document.");
      }
    } finally {
      if (mountedRef.current) setDocPinBusy("");
    }
  };

  const saveDejaVuHint = async () => {
    if (dejaVuBusy) return;
    const pattern = hintPattern.trim();
    const cause = hintCause.trim();
    const fix = hintFix.trim();
    if (!pattern || !cause || !fix) {
      setDejaVuError("pattern, cause, and fix are required.");
      return;
    }
    setDejaVuBusy("save");
    setDejaVuError("");
    try {
      const res = await fetch("/api/native-knowledge/hints", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ pattern, cause, fix }),
      });
      const body = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setDejaVuError(body?.error || `HTTP ${res.status}`);
        return;
      }
      setHintPattern("");
      setHintCause("");
      setHintFix("");
      setLastNotice("Deja-vu hint saved");
      await loadDejaVuHints();
    } catch {
      if (mountedRef.current) {
        setDejaVuError("Unable to save deja-vu hint.");
      }
    } finally {
      if (mountedRef.current) setDejaVuBusy("");
    }
  };

  const removeDejaVuHint = async (id) => {
    if (!id || dejaVuBusy) return;
    setDejaVuBusy(`del:${id}`);
    setDejaVuError("");
    try {
      const res = await fetch(`/api/native-knowledge/hints?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { Accept: "application/json" },
      });
      const body = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setDejaVuError(body?.error || `HTTP ${res.status}`);
        return;
      }
      setDejaVuHints((prev) => prev.filter((item) => item.id !== id));
      setLastNotice("Deja-vu hint deleted");
    } catch {
      if (mountedRef.current) {
        setDejaVuError("Unable to delete deja-vu hint.");
      }
    } finally {
      if (mountedRef.current) setDejaVuBusy("");
    }
  };

  const runCanaryCheck = async (mode) => {
    if (canaryBusy) return;
    const healthUrl = canaryHealthUrl.trim();
    if (!healthUrl) {
      setCanaryError("healthUrl is required.");
      return;
    }
    setCanaryBusy(true);
    setCanaryError("");
    try {
      const res =
        mode === "probe"
          ? await fetch(`/api/native-control/canary?healthUrl=${encodeURIComponent(healthUrl)}`, {
              method: "GET",
              cache: "no-store",
              headers: { Accept: "application/json" },
            })
          : await fetch("/api/native-control/canary", {
              method: "POST",
              headers: { "Content-Type": "application/json", Accept: "application/json" },
              body: JSON.stringify({
                action: "watch",
                healthUrl,
                thresholds: {
                  sampleCount: Math.max(1, Math.min(20, Math.floor(Number(canarySampleCount) || 3))),
                  sampleIntervalMs: 500,
                  maxRssMb: Math.max(1, Number(canaryMaxRssMb) || 1024),
                },
              }),
            });
      const body = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setCanaryError(body?.error || `HTTP ${res.status}`);
        return;
      }
      setCanaryResult(body);
      setLastNotice(body?.breached ? "Canary breached" : "Canary healthy");
    } catch {
      if (mountedRef.current) {
        setCanaryError("Unable to reach /api/native-control/canary.");
      }
    } finally {
      if (mountedRef.current) setCanaryBusy(false);
    }
  };

  const toggleRegistryServer = async (server) => {
    if (!server?.name || pendingRegistryServers.has(server.name)) return;
    const nextEnabled = !Boolean(server.enabled);
    const prevServers = localRegistry?.servers || [];

    setRegistryError("");
    setPendingRegistryServers((prev) => {
      const next = new Set(prev);
      next.add(server.name);
      return next;
    });
    setLocalRegistry((prev) =>
      prev
        ? {
            ...prev,
            servers: prev.servers.map((item) =>
              item.name === server.name ? { ...item, enabled: nextEnabled } : item
            ),
          }
        : prev
    );

    try {
      const res = await fetch("/api/native-mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          action: "registry.toggleServer",
          serverName: server.name,
          enabled: nextEnabled,
        }),
      });
      const body = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setLocalRegistry((prev) => (prev ? { ...prev, servers: prevServers } : prev));
        setRegistryError(
          typeof body?.error === "string" && body.error.trim()
            ? body.error.trim()
            : `Failed to toggle ${server.name} (HTTP ${res.status}).`
        );
        return;
      }
      if (body?.localRegistry && typeof body.localRegistry === "object") {
        setLocalRegistry({
          servers: Array.isArray(body.localRegistry.servers) ? body.localRegistry.servers : [],
          profiles:
            body.localRegistry.profiles && typeof body.localRegistry.profiles === "object"
              ? body.localRegistry.profiles
              : {},
        });
      }
      setLastNotice(`${server.name} ${nextEnabled ? "enabled" : "disabled"}`);
    } catch {
      if (!mountedRef.current) return;
      setLocalRegistry((prev) => (prev ? { ...prev, servers: prevServers } : prev));
      setRegistryError(`Network error while toggling ${server.name}.`);
    } finally {
      if (mountedRef.current) {
        setPendingRegistryServers((prev) => {
          const next = new Set(prev);
          next.delete(server.name);
          return next;
        });
      }
    }
  };

  const staticAudit = data?.staticTokenAudit || null;
  const staticTotal = Math.max(Number(staticAudit?.totalStaticTokens) || 0, 1);
  const sessionEntries = Object.entries(guideProfiles.sessionProfiles || {});
  const keyProfileEntries = Object.entries(guideProfiles.keyProfiles || {});
  const mcpReadOnlyFiltered = Boolean(data?.mcp?.readOnlyFiltered);
  const mcpTokensBefore = data?.mcp?.estSchemaTokensBefore ?? data?.mcp?.estSchemaTokens ?? 0;
  const mcpTokensAfter = data?.mcp?.estSchemaTokensAfter ?? data?.mcp?.estSchemaTokens ?? 0;
  const mcpSavedTokens = data?.mcp?.savedSchemaTokens ?? 0;
  const mcpUnannotatedCount = data?.mcp?.unannotatedTools ?? 0;
  const codeModeEnabled = Boolean(data?.auto?.ultraLeanMcp);
  const codeModeHarnesses = Array.isArray(data?.auto?.codeModeHarnesses)
    ? data.auto.codeModeHarnesses
    : [];
  const registryServers = Array.isArray(localRegistry?.servers) ? localRegistry.servers : [];

  return (
    <div className="max-w-5xl mx-auto space-y-4">
      <Card padding="md">
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-3 min-w-0">
            <div className="size-10 rounded-[10px] bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[20px]">tune</span>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg font-semibold text-text-main">Smart Control</h2>
                {lastNotice && (
                  <Badge variant="success" size="sm">
                    {lastNotice}
                  </Badge>
                )}
              </div>
              <p className="text-xs text-text-muted mt-0.5">
                Rotate MCP presets, modular rules, token savers, and agent permissions from one panel.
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
            onClick={loadState}
          >
            Refresh
          </Button>
        </div>
      </Card>

      {status === "loading" && !data && (
        <Card padding="md" role="status" aria-live="polite" aria-busy="true">
          <div className="flex items-center justify-center gap-3 py-8 text-sm text-text-muted">
            <span className="material-symbols-outlined animate-spin text-[20px] text-primary">
              progress_activity
            </span>
            <span>Loading native control state...</span>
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
              onClick={loadState}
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
                  {errorMessage || "Authentication is required to manage native control."}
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
                onClick={loadState}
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
                  {errorMessage || "Failed to communicate with /api/native-control."}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon="refresh"
              disabled={pendingTarget !== null}
              onClick={loadState}
            >
              Retry
            </Button>
          </div>
        </Card>
      )}

      {data && status !== "unauthorized" && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <Card padding="sm">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-text-muted">Active Mode</span>
                <Badge variant={data.activeMode ? "primary" : "default"} size="sm">
                  {data.activeMode || "custom"}
                </Badge>
              </div>
              <div className="mt-2 text-lg font-semibold text-text-main truncate">
                {data.modes.find((m) => m.id === data.activeMode)?.label || "Custom Profile"}
              </div>
              <p className="text-[11px] text-text-muted mt-0.5 truncate">
                MCP preset: {data.mcp?.activePreset || "none"}
              </p>
            </Card>

            <Card padding="sm">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-text-muted">Est. Context Tokens</span>
                <Badge variant="default" size="sm">
                  MCP + Rules
                </Badge>
              </div>
              <div className="mt-2 text-lg font-semibold text-text-main font-mono">
                {formatTokens(totalContextTokens)}
              </div>
              <p className="text-[11px] text-text-muted mt-0.5 font-mono truncate">
                {formatTokens(mcpTokens)} MCP + {formatTokens(ruleTokens)} Rules
              </p>
            </Card>

            <Card padding="sm">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-text-muted">Active Rules & Hooks</span>
                <Badge variant="success" size="sm">
                  {data.mcp?.enabledTools ?? 0}/{data.mcp?.totalTools ?? 0} tools
                </Badge>
              </div>
              <div className="mt-2 text-lg font-semibold text-text-main font-mono">
                {enabledRulesCount} / {allRules.length} rules
              </div>
              <p className="text-[11px] text-text-muted mt-0.5 font-mono truncate">
                {data.hooks?.enabled ?? 0} / {data.hooks?.total ?? 0} hooks active
              </p>
            </Card>

            <Card padding="sm">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-text-muted">Bridge RAM</span>
                <Badge variant={bridgeProbe?.ok ? "success" : "warning"} size="sm" dot>
                  {bridgeProcs} procs
                </Badge>
              </div>
              <div className="mt-2 flex items-center justify-between gap-2">
                <span className="text-lg font-semibold text-text-main font-mono">
                  {bridgeRamMb} MB
                </span>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  icon="bolt"
                  loading={pendingTarget === "ops:optimizeNow"}
                  disabled={isGlobalBusy}
                  onClick={() =>
                    sendAction(
                      "ops:optimizeNow",
                      { action: "ops.optimizeNow" },
                      "optimize now",
                      "RAM reaped and files hardened"
                    )
                  }
                >
                  Optimize Now
                </Button>
              </div>
            </Card>
          </div>

          <Card padding="none">
            <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="material-symbols-outlined text-[18px] text-primary">dns</span>
                <h3 className="text-sm font-semibold text-text-main">
                  MCP Filtering, Code Mode &amp; Local Registry
                </h3>
                <Badge variant={mcpReadOnlyFiltered ? "success" : "default"} size="sm">
                  {mcpReadOnlyFiltered ? "Read-Only Filter ON" : "Read-Only Filter OFF"}
                </Badge>
                <Badge variant={codeModeEnabled ? "primary" : "default"} size="sm">
                  Code Mode: {codeModeEnabled ? "ON" : "OFF"}
                </Badge>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                icon="refresh"
                loading={registryLoading}
                disabled={registryLoading}
                onClick={loadLocalRegistry}
              >
                Reload Registry
              </Button>
            </div>

            <div className="p-4 border-b border-border-subtle space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="rounded-[8px] border border-border-subtle px-3 py-2">
                  <span className="text-[11px] text-text-muted block">Schema Tokens (Before / After)</span>
                  <span className="text-xs font-mono font-semibold text-text-main">
                    {formatTokens(mcpTokensBefore)} &rarr; {formatTokens(mcpTokensAfter)}
                  </span>
                </div>
                <div className="rounded-[8px] border border-border-subtle px-3 py-2">
                  <span className="text-[11px] text-text-muted block">Saved Schema Tokens</span>
                  <span className="text-xs font-mono font-semibold text-text-main">
                    {formatTokens(mcpSavedTokens)} tok
                  </span>
                </div>
                <div className="rounded-[8px] border border-border-subtle px-3 py-2">
                  <span className="text-[11px] text-text-muted block">Unannotated Tools</span>
                  <span className="text-xs font-mono font-semibold text-text-main">
                    {mcpUnannotatedCount}
                  </span>
                </div>
                <div className="rounded-[8px] border border-border-subtle px-3 py-2">
                  <span className="text-[11px] text-text-muted block">Code-Mode Harnesses</span>
                  <div className="flex items-center gap-1 flex-wrap mt-0.5">
                    {codeModeHarnesses.length > 0 ? (
                      codeModeHarnesses.map((harness) => (
                        <Badge key={harness} variant="info" size="sm">
                          {harness}
                        </Badge>
                      ))
                    ) : (
                      <span className="text-xs text-text-muted">none</span>
                    )}
                  </div>
                </div>
              </div>

              {registryError && (
                <div
                  role="alert"
                  className="rounded-[8px] border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-400"
                >
                  {registryError}
                </div>
              )}
            </div>

            {registryServers.length === 0 ? (
              <div className="p-6 text-center text-xs text-text-muted">
                {registryLoading ? "Loading local MCP registry..." : "No local MCP registry servers found."}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left" aria-label="Local MCP Registry Servers">
                  <thead className="bg-surface-2/30 text-text-muted uppercase text-[11px] border-b border-border-subtle">
                    <tr>
                      <th className="px-4 py-2.5 font-semibold">Server</th>
                      <th className="px-4 py-2.5 font-semibold">Command</th>
                      <th className="px-4 py-2.5 font-semibold">Env Keys</th>
                      <th className="px-4 py-2.5 font-semibold">Status</th>
                      <th className="px-4 py-2.5 font-semibold text-right">Enabled</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle">
                    {registryServers.map((server) => {
                      const isPending = pendingRegistryServers.has(server.name);
                      const cmdPreview = [server.command, ...(server.args || [])]
                        .filter(Boolean)
                        .join(" ");
                      return (
                        <tr key={server.name} className="hover:bg-surface-2/40 transition-colors">
                          <td className="px-4 py-2.5 font-mono font-medium text-text-main whitespace-nowrap">
                            {server.name}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-text-muted max-w-xs truncate">
                            {cmdPreview || "-"}
                          </td>
                          <td className="px-4 py-2.5 text-text-muted whitespace-nowrap">
                            {Array.isArray(server.envKeys) && server.envKeys.length > 0
                              ? server.envKeys.join(", ")
                              : "-"}
                          </td>
                          <td className="px-4 py-2.5 whitespace-nowrap">
                            <Badge variant={server.enabled ? "success" : "default"} size="sm">
                              {server.enabled ? "Enabled" : "Disabled"}
                            </Badge>
                          </td>
                          <td className="px-4 py-2.5 text-right whitespace-nowrap">
                            <SwitchControl
                              checked={Boolean(server.enabled)}
                              disabled={isPending}
                              busy={isPending}
                              label={`Toggle ${server.name} MCP server`}
                              onToggle={() => toggleRegistryServer(server)}
                            />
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
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  auto_mode
                </span>
                <h3 className="text-sm font-semibold text-text-main">Auto-Detect &amp; Auto-Switch</h3>
                <Badge variant={autoStatusBadge.variant} size="sm" dot>
                  {autoStatusBadge.label}
                </Badge>
              </div>
              <span className="text-[11px] text-text-muted">
                Cooldown: {data?.auto?.minSwitchIntervalSec ?? 20}s
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-3">
              <div className="flex items-center justify-between gap-3 rounded-[8px] border border-border-subtle px-3 py-2.5">
                <div className="min-w-0">
                  <span id="auto-switch-enabled" className="text-xs font-medium text-text-main block">
                    Auto-Switch Mode
                  </span>
                  <span className="text-[11px] text-text-muted">
                    Detect domain and rotate on prompt
                  </span>
                </div>
                <SwitchControl
                  checked={autoConfig.autoSwitchEnabled}
                  disabled={isGlobalBusy}
                  busy={pendingTarget === "auto:autoSwitchEnabled"}
                  labelId="auto-switch-enabled"
                  onToggle={() =>
                    updateAutoConfig(
                      { autoSwitchEnabled: !autoConfig.autoSwitchEnabled },
                      "auto:autoSwitchEnabled",
                      `Auto-Switch ${!autoConfig.autoSwitchEnabled ? "enabled" : "disabled"}`
                    )
                  }
                />
              </div>

              <div className="flex items-center justify-between gap-3 rounded-[8px] border border-border-subtle px-3 py-2.5">
                <div className="min-w-0">
                  <span id="auto-mode-locked" className="text-xs font-medium text-text-main block">
                    Lock Current Mode
                  </span>
                  <span className="text-[11px] text-text-muted">
                    Keep active mode fixed across prompts
                  </span>
                </div>
                <SwitchControl
                  checked={autoConfig.modeLocked}
                  disabled={isGlobalBusy}
                  busy={pendingTarget === "auto:modeLocked"}
                  labelId="auto-mode-locked"
                  onToggle={() =>
                    updateAutoConfig(
                      { modeLocked: !autoConfig.modeLocked },
                      "auto:modeLocked",
                      `Mode ${!autoConfig.modeLocked ? "locked" : "unlocked"}`
                    )
                  }
                />
              </div>

              <div className="flex items-center justify-between gap-3 rounded-[8px] border border-border-subtle px-3 py-2.5">
                <div className="min-w-0">
                  <span id="auto-reap-on-switch" className="text-xs font-medium text-text-main block">
                    Auto-Reap Idle RAM
                  </span>
                  <span className="text-[11px] text-text-muted">
                    Reclaim idle MCP processes on switch
                  </span>
                </div>
                <SwitchControl
                  checked={autoConfig.autoReapOnSwitch}
                  disabled={isGlobalBusy}
                  busy={pendingTarget === "auto:autoReapOnSwitch"}
                  labelId="auto-reap-on-switch"
                  onToggle={() =>
                    updateAutoConfig(
                      { autoReapOnSwitch: !autoConfig.autoReapOnSwitch },
                      "auto:autoReapOnSwitch",
                      `Auto-Reap ${!autoConfig.autoReapOnSwitch ? "enabled" : "disabled"}`
                    )
                  }
                />
              </div>
            </div>

            <div className="rounded-[8px] border border-border-subtle bg-surface-2/30 px-3 py-2.5 mb-3">
              {lastAutoDetect ? (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[11px] font-medium text-text-muted">Last Detection:</span>
                      <Badge variant="primary" size="sm">
                        {lastAutoDetect.recommendedMode}
                      </Badge>
                      <Badge variant="default" size="sm">
                        {lastAutoDetect.confidence}
                      </Badge>
                      <Badge variant="info" size="sm">
                        {lastAutoDetect.source}
                      </Badge>
                      {lastAutoDetect.applied ? (
                        <Badge variant="success" size="sm">
                          applied
                        </Badge>
                      ) : (
                        <Badge variant="warning" size="sm">
                          {lastAutoDetect.skippedReason || "preview"}
                        </Badge>
                      )}
                    </div>
                    {lastAutoDetect.cwd && (
                      <span className="text-[11px] font-mono text-text-muted truncate max-w-xs">
                        {lastAutoDetect.cwd}
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-text-muted">{lastAutoDetect.reason}</p>
                  {Array.isArray(lastAutoDetect.matchedSignals) && lastAutoDetect.matchedSignals.length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                      {lastAutoDetect.matchedSignals.map((sig) => (
                        <Badge key={sig} variant="default" size="sm">
                          {sig}
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <p className="text-xs text-text-muted">No auto-detection recorded yet.</p>
              )}
            </div>

            <div className="space-y-2">
              <span className="text-xs font-medium text-text-main block">
                Test / Run Auto-Detect
              </span>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <input
                  type="text"
                  value={detectCwd}
                  disabled={isGlobalBusy}
                  onChange={(e) => setDetectCwd(e.target.value)}
                  placeholder="Workspace path, e.g. /home/tuong/Projects/9router"
                  aria-label="Workspace path"
                  className="w-full h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                />
                <input
                  type="text"
                  value={detectPrompt}
                  disabled={isGlobalBusy}
                  onChange={(e) => setDetectPrompt(e.target.value)}
                  placeholder="Sample prompt, e.g. fix kicad pcb drc or vitest"
                  aria-label="Sample prompt"
                  className="w-full h-8 px-2.5 text-xs rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                />
              </div>
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon="search"
                    loading={pendingTarget === "auto:detectPreview"}
                    disabled={isGlobalBusy}
                    onClick={() => runDetectTest(false)}
                  >
                    Preview Detect
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    icon="bolt"
                    loading={pendingTarget === "auto:detectApply"}
                    disabled={isGlobalBusy}
                    onClick={() => runDetectTest(true)}
                  >
                    Detect &amp; Apply
                  </Button>
                </div>
                {detectResult?.detection && (
                  <div className="flex items-center gap-2 flex-wrap text-xs">
                    <span className="text-text-muted">Result:</span>
                    <Badge variant="primary" size="sm">
                      {detectResult.detection.recommendedMode}
                    </Badge>
                    <Badge variant={detectResult.applied ? "success" : "default"} size="sm">
                      {detectResult.applied ? "applied" : detectResult.skippedReason || "preview only"}
                    </Badge>
                    <span className="text-[11px] text-text-muted">
                      {detectResult.detection.reason}
                    </span>
                  </div>
                )}
              </div>
            </div>
          </Card>

          <Card padding="md">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  auto_awesome_mosaic
                </span>
                <h3 className="text-sm font-semibold text-text-main">Smart Rotation Modes</h3>
              </div>

              <label className="inline-flex items-center gap-2 text-xs text-text-muted cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={reapIdle}
                  disabled={isGlobalBusy}
                  onChange={(e) => setReapIdle(e.target.checked)}
                  className="rounded border-border text-primary focus:ring-brand-500/40"
                />
                <span>Reap idle MCP RAM on switch</span>
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {data.modes.map((mode) => {
                const isActive = data.activeMode === mode.id;
                const isPending = pendingTarget === `mode:${mode.id}`;
                return (
                  <div
                    key={mode.id}
                    className={cn(
                      "flex flex-col justify-between gap-3 rounded-[10px] border p-3 transition-colors",
                      isActive
                        ? "border-primary bg-primary/5"
                        : "border-border-subtle bg-surface hover:border-border"
                    )}
                  >
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-text-main truncate">
                          {mode.label}
                        </span>
                        {isActive && (
                          <Badge variant="primary" size="sm">
                            Active
                          </Badge>
                        )}
                      </div>
                      <p className="text-[11px] text-text-muted leading-relaxed">
                        {mode.description}
                      </p>
                    </div>

                    <Button
                      type="button"
                      variant={isActive ? "primary" : "secondary"}
                      size="sm"
                      fullWidth
                      loading={isPending}
                      disabled={isGlobalBusy}
                      onClick={() =>
                        sendAction(
                          `mode:${mode.id}`,
                          { action: "mode.apply", modeId: mode.id, reapIdle },
                          mode.label,
                          `Applied ${mode.label}`
                        )
                      }
                    >
                      {isActive ? "Re-apply Mode" : "Apply Mode"}
                    </Button>
                  </div>
                );
              })}
            </div>
          </Card>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Card padding="none">
              <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-[18px] text-primary">savings</span>
                  <h3 className="text-sm font-semibold text-text-main">Token Saver</h3>
                </div>
                <Link
                  href="/dashboard/token-saver"
                  className="text-xs text-primary hover:underline font-medium"
                >
                  Details
                </Link>
              </div>

              <div className="divide-y divide-border-subtle">
                {TOKEN_SAVER_ITEMS.map((item) => {
                  const checked = Boolean(data.tokenSaver?.[item.field]);
                  const isPending = pendingTarget === `tokenSaver:${item.field}`;
                  return (
                    <div
                      key={item.field}
                      className="flex items-center justify-between gap-4 px-4 py-3 hover:bg-surface-2/40 transition-colors"
                    >
                      <div className="min-w-0">
                        <span
                          id={`token-saver-${item.field}`}
                          className="text-xs font-semibold text-text-main block"
                        >
                          {item.label}
                        </span>
                        <p className="text-[11px] text-text-muted mt-0.5">{item.desc}</p>
                      </div>
                      <SwitchControl
                        checked={checked}
                        disabled={isGlobalBusy}
                        busy={isPending}
                        labelId={`token-saver-${item.field}`}
                        onToggle={() =>
                          sendAction(
                            `tokenSaver:${item.field}`,
                            { action: "tokenSaver.toggle", field: item.field, enabled: !checked },
                            item.label,
                            `${item.label} ${!checked ? "enabled" : "disabled"}`
                          )
                        }
                      />
                    </div>
                  );
                })}
              </div>
            </Card>

            <Card padding="none">
              <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-[18px] text-primary">
                    shield_lock
                  </span>
                  <h3 className="text-sm font-semibold text-text-main">Quick Agent Permissions</h3>
                </div>
              </div>

              <div className="p-4 space-y-4">
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-text-main block">
                    Claude Default Mode
                  </span>
                  <div
                    role="group"
                    aria-label="Claude Default Mode"
                    className="inline-flex items-center rounded-[8px] border border-border bg-surface p-0.5 flex-wrap"
                  >
                    {CLAUDE_MODES.map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        disabled={isGlobalBusy}
                        onClick={() =>
                          sendAction(
                            `perm:claude.defaultMode:${mode}`,
                            { action: "permissions.quick", target: "claude.defaultMode", value: mode },
                            `Claude mode ${mode}`,
                            `Claude mode set to ${mode}`
                          )
                        }
                        className={cn(
                          "px-2.5 py-1 text-xs font-medium rounded-[6px] transition-colors cursor-pointer",
                          claudeDefaultMode === mode
                            ? "bg-primary/15 text-primary"
                            : "text-text-muted hover:text-text-main",
                          isGlobalBusy && "opacity-50 cursor-not-allowed"
                        )}
                      >
                        {mode}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-4 rounded-[8px] border border-border-subtle px-3 py-2.5">
                  <div className="min-w-0">
                    <span id="quick-claude-deny-all" className="text-xs font-medium text-text-main block">
                      Claude 5-Rule Safety Guard
                    </span>
                    <span className="text-[11px] text-text-muted">
                      4 core anti-hack rules are auto-enforced by every mode; toggle all 5 including .env read block
                    </span>
                  </div>
                  <SwitchControl
                    checked={claudeDenyAllEnabled}
                    disabled={isGlobalBusy}
                    busy={pendingTarget === "perm:claude.denyAll"}
                    labelId="quick-claude-deny-all"
                    onToggle={() =>
                      sendAction(
                        "perm:claude.denyAll",
                        {
                          action: "permissions.quick",
                          target: "claude.denyAll",
                          value: !claudeDenyAllEnabled,
                        },
                        "Claude 5-Rule Safety Guard",
                        `Safety Guard ${!claudeDenyAllEnabled ? "enabled" : "disabled"}`
                      )
                    }
                  />
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-text-main block">
                      Hermes Approvals
                    </span>
                    <div
                      role="group"
                      aria-label="Hermes Approvals"
                      className="inline-flex items-center rounded-[8px] border border-border bg-surface p-0.5"
                    >
                      {HERMES_APPROVAL_MODES.map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          disabled={isGlobalBusy}
                          onClick={() =>
                            sendAction(
                              `perm:hermes.approvals:${mode}`,
                              {
                                action: "permissions.quick",
                                target: "hermes.approvals.mode",
                                value: mode,
                              },
                              `Hermes approvals ${mode}`,
                              `Hermes approvals set to ${mode}`
                            )
                          }
                          className={cn(
                            "px-2.5 py-1 text-xs font-medium rounded-[6px] transition-colors cursor-pointer",
                            hermesApprovalsMode === mode
                              ? "bg-primary/15 text-primary"
                              : "text-text-muted hover:text-text-main",
                            isGlobalBusy && "opacity-50 cursor-not-allowed"
                          )}
                        >
                          {mode}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-3 rounded-[8px] border border-border-subtle px-3 py-2">
                    <span id="quick-hermes-hard-stop" className="text-xs font-medium text-text-main">
                      Hermes Hard Stop
                    </span>
                    <SwitchControl
                      checked={hermesHardStop}
                      disabled={isGlobalBusy}
                      busy={pendingTarget === "perm:hermes.hardStop"}
                      labelId="quick-hermes-hard-stop"
                      onToggle={() =>
                        sendAction(
                          "perm:hermes.hardStop",
                          {
                            action: "permissions.quick",
                            target: "hermes.hardStop",
                            value: !hermesHardStop,
                          },
                          "Hermes Hard Stop",
                          `Hermes Hard Stop ${!hermesHardStop ? "enabled" : "disabled"}`
                        )
                      }
                    />
                  </div>
                </div>

                <div className="pt-2 border-t border-border-subtle flex items-center gap-2 flex-wrap">
                  {QUICK_LINKS.map((item) => (
                    <Link
                      key={item.href}
                      href={item.href}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[6px] border border-border bg-surface hover:bg-surface-2 text-xs text-text-muted hover:text-text-main transition-colors"
                    >
                      <span className="material-symbols-outlined text-[14px] text-primary">
                        {item.icon}
                      </span>
                      <span>{item.label}</span>
                    </Link>
                  ))}
                </div>
              </div>
            </Card>
          </div>

          <Card padding="none">
            <div className="px-4 py-3 border-b border-border-subtle flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  menu_book
                </span>
                <h3 className="text-sm font-semibold text-text-main">Modular Rules Manager</h3>
                <Badge variant="default" size="sm">
                  {enabledRulesCount} / {allRules.length}
                </Badge>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <div className="inline-flex items-center rounded-[8px] border border-border bg-surface p-0.5">
                  {[
                    { id: "all", label: "All" },
                    { id: "claude", label: "Claude" },
                    { id: "gemini", label: "Gemini" },
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setRuleHarnessFilter(tab.id)}
                      className={cn(
                        "px-2.5 py-1 text-xs font-medium rounded-[6px] transition-colors cursor-pointer",
                        ruleHarnessFilter === tab.id
                          ? "bg-primary/15 text-primary"
                          : "text-text-muted hover:text-text-main"
                      )}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                <div className="relative w-48 sm:w-56">
                  <span className="material-symbols-outlined text-[16px] text-text-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none">
                    search
                  </span>
                  <input
                    type="search"
                    value={ruleSearch}
                    onChange={(e) => setRuleSearch(e.target.value)}
                    placeholder="Filter rules..."
                    aria-label="Filter modular rules"
                    className="w-full h-8 pl-8 pr-2.5 text-xs rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                </div>
              </div>
            </div>

            {filteredRules.length === 0 ? (
              <div className="p-6 text-center text-xs text-text-muted">
                No modular rules match the current filter.
              </div>
            ) : (
              <div className="divide-y divide-border-subtle" role="list" aria-label="Modular Rules">
                {filteredRules.map((rule) => {
                  const key = `${rule.harness}:${rule.name}`;
                  const isPending = pendingTarget === `rule:${key}`;
                  return (
                    <div
                      key={key}
                      role="listitem"
                      className="flex items-center justify-between gap-4 px-4 py-2.5 hover:bg-surface-2/40 transition-colors"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span
                            id={`rule-label-${key}`}
                            className="text-xs font-mono font-medium text-text-main"
                          >
                            {rule.name}
                          </span>
                          <Badge
                            variant={rule.harness === "claude" ? "primary" : "info"}
                            size="sm"
                          >
                            {rule.harness}
                          </Badge>
                          {rule.protected && (
                            <Badge variant="warning" size="sm">
                              Protected
                            </Badge>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-3 shrink-0">
                        <span className="text-[11px] font-mono text-text-muted hidden sm:inline">
                          {formatKb(rule.bytes)}
                        </span>
                        <span className="text-[11px] font-mono text-text-muted">
                          ~{formatTokens(rule.estTokens)} tok
                        </span>
                        <SwitchControl
                          checked={rule.enabled}
                          disabled={isGlobalBusy || rule.protected}
                          busy={isPending}
                          labelId={`rule-label-${key}`}
                          onToggle={() =>
                            sendAction(
                              `rule:${key}`,
                              {
                                action: "rule.toggle",
                                harness: rule.harness,
                                name: rule.name,
                                enabled: !rule.enabled,
                              },
                              rule.name,
                              `${rule.name} ${!rule.enabled ? "enabled" : "disabled"}`
                            )
                          }
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Card>

          <Card padding="none">
            <button
              type="button"
              onClick={() => toggleSection("slim")}
              aria-expanded={openSections.slim}
              className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-surface-2/40 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0 flex-wrap">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  compress
                </span>
                <h3 className="text-sm font-semibold text-text-main">
                  Static Prefix Token Meter &amp; Harness Slimming
                </h3>
                {staticAudit && (
                  <>
                    <Badge variant="primary" size="sm">
                      ~{formatTokens(staticAudit.totalStaticTokens)} tok
                    </Badge>
                    <Badge variant="default" size="sm">
                      {staticAudit.enabledPluginsCount ?? 0} plugins
                    </Badge>
                  </>
                )}
              </div>
              <span className="material-symbols-outlined text-[18px] text-text-muted shrink-0">
                {openSections.slim ? "expand_more" : "chevron_right"}
              </span>
            </button>

            {openSections.slim && (
              <div className="p-4 border-t border-border-subtle space-y-3">
                {staticAudit ? (
                  <>
                    <div className="h-3 w-full rounded-full bg-surface-2 overflow-hidden flex">
                      {TOKEN_BAR_SEGMENTS.map((seg) => {
                        const val = Number(staticAudit[seg.key]) || 0;
                        const pct = (val / staticTotal) * 100;
                        if (pct <= 0) return null;
                        return (
                          <div
                            key={seg.key}
                            style={{ width: `${pct}%` }}
                            title={`${seg.label}: ${val} tok`}
                            className={cn("h-full transition-all", seg.color)}
                          />
                        );
                      })}
                    </div>

                    <div className="flex items-center gap-3 flex-wrap text-[11px] text-text-muted">
                      {TOKEN_BAR_SEGMENTS.map((seg) => (
                        <span key={seg.key} className="inline-flex items-center gap-1.5 font-mono">
                          <span className={cn("size-2 rounded-full", seg.color)} />
                          <span>{seg.label}:</span>
                          <span className="text-text-main font-medium">
                            {formatTokens(staticAudit[seg.key])}
                          </span>
                        </span>
                      ))}
                      <span className="font-mono text-text-muted">
                        ({staticAudit.agentsCount ?? 0} agents, {staticAudit.skillsCount ?? 0} skills)
                      </span>
                    </div>
                  </>
                ) : (
                  <p className="text-xs text-text-muted">Static prefix audit unavailable.</p>
                )}

                <div className="flex items-center gap-2 flex-wrap">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon="science"
                    loading={slimBusy === "dryRun"}
                    disabled={Boolean(slimBusy)}
                    onClick={() =>
                      runHarnessSlim(
                        "dryRun",
                        { action: "harness.slim", dryRun: true, includePlugins: true },
                        "Slim dry-run complete"
                      )
                    }
                  >
                    Dry-Run Slim
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    icon="compress"
                    loading={slimBusy === "apply"}
                    disabled={Boolean(slimBusy)}
                    onClick={() =>
                      runHarnessSlim(
                        "apply",
                        { action: "harness.slim", dryRun: false, includePlugins: true },
                        "Harness slimmed"
                      )
                    }
                  >
                    Slim Harness Now
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon="restore"
                    loading={slimBusy === "restore"}
                    disabled={Boolean(slimBusy)}
                    onClick={() =>
                      runHarnessSlim("restore", { action: "harness.restore" }, "Harness backup restored")
                    }
                  >
                    Restore Backup
                  </Button>
                </div>

                {slimFeedback && (
                  <div
                    role="status"
                    className={cn(
                      "rounded-[8px] border p-2.5 text-[11px] font-mono overflow-x-auto",
                      slimFeedback.ok
                        ? "border-emerald-500/30 bg-emerald-500/5 text-text-main"
                        : "border-red-500/30 bg-red-500/5 text-red-400"
                    )}
                  >
                    <pre className="whitespace-pre-wrap break-words">
                      {JSON.stringify(slimFeedback.body, null, 2)}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </Card>

          <Card padding="none">
            <button
              type="button"
              onClick={() => toggleSection("guide")}
              aria-expanded={openSections.guide}
              className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-surface-2/40 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0 flex-wrap">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  explore
                </span>
                <h3 className="text-sm font-semibold text-text-main">
                  Context Broker Simulator (Test 9Router Guide)
                </h3>
                {guideResult && (
                  <Badge variant={guideResult.ok ? "success" : "warning"} size="sm">
                    {guideResult.skipped ? `skipped: ${guideResult.reason}` : `${guideResult.tokens ?? 0} tok`}
                  </Badge>
                )}
              </div>
              <span className="material-symbols-outlined text-[18px] text-text-muted shrink-0">
                {openSections.guide ? "expand_more" : "chevron_right"}
              </span>
            </button>

            {openSections.guide && (
              <div className="p-4 border-t border-border-subtle space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <input
                    type="text"
                    value={guidePrompt}
                    onChange={(e) => setGuidePrompt(e.target.value)}
                    placeholder="Prompt, e.g. fix kicad pcb drc or vitest"
                    aria-label="Guide simulator prompt"
                    className="sm:col-span-2 h-8 px-2.5 text-xs rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                  <input
                    type="text"
                    value={guideSessionId}
                    onChange={(e) => setGuideSessionId(e.target.value)}
                    placeholder="Session ID (default)"
                    aria-label="Guide simulator session ID"
                    className="h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                </div>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={guideCwd}
                    onChange={(e) => setGuideCwd(e.target.value)}
                    placeholder="Workspace cwd (optional)"
                    aria-label="Guide simulator cwd"
                    className="flex-1 h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    icon="play_arrow"
                    loading={guideBusy}
                    disabled={guideBusy}
                    onClick={runGuideSimulation}
                  >
                    Simulate Guide
                  </Button>
                </div>

                {guideResult && (
                  <div className="rounded-[8px] border border-border-subtle bg-surface-2/30 p-3 space-y-2">
                    {guideResult.error ? (
                      <p className="text-xs text-red-400">{guideResult.error}</p>
                    ) : (
                      <>
                        <div className="flex items-center gap-2 flex-wrap text-xs">
                          <Badge variant="primary" size="sm">
                            mode: {guideResult.mode || "none"}
                          </Badge>
                          <Badge variant="default" size="sm">
                            {guideResult.tokens ?? 0} tok
                          </Badge>
                          <Badge variant="default" size="sm">
                            {guideResult.latencyMs ?? 0} ms
                          </Badge>
                          {guideResult.skipped && (
                            <Badge variant="warning" size="sm">
                              skipped ({guideResult.reason})
                            </Badge>
                          )}
                          {Array.isArray(guideResult.domains) &&
                            guideResult.domains.map((dom) => (
                              <Badge key={dom} variant="info" size="sm">
                                {dom}
                              </Badge>
                            ))}
                        </div>

                        {Array.isArray(guideResult.items) && guideResult.items.length > 0 && (
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {guideResult.items.map((item) => (
                              <Badge key={item.id} variant="default" size="sm">
                                {item.source}: {item.id} ({item.tokens}t)
                              </Badge>
                            ))}
                          </div>
                        )}

                        {guideResult.injected && (
                          <pre className="p-2.5 rounded-[6px] border border-border bg-surface text-[11px] font-mono text-text-main whitespace-pre-wrap break-words overflow-x-auto">
                            {guideResult.injected}
                          </pre>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
          </Card>

          <Card padding="none">
            <button
              type="button"
              onClick={() => toggleSection("profiles")}
              aria-expanded={openSections.profiles}
              className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-surface-2/40 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0 flex-wrap">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  badge
                </span>
                <h3 className="text-sm font-semibold text-text-main">
                  Session-Scoped &amp; Multi-Key Profiles
                </h3>
                <Badge variant="default" size="sm">
                  {sessionEntries.length} sessions
                </Badge>
                <Badge variant="default" size="sm">
                  {keyProfileEntries.length} keys
                </Badge>
              </div>
              <span className="material-symbols-outlined text-[18px] text-text-muted shrink-0">
                {openSections.profiles ? "expand_more" : "chevron_right"}
              </span>
            </button>

            {openSections.profiles && (
              <div className="p-4 border-t border-border-subtle space-y-4">
                <div className="flex items-center gap-2 flex-wrap">
                  <input
                    type="text"
                    value={newSessionKey}
                    onChange={(e) => setNewSessionKey(e.target.value)}
                    placeholder="Session key, e.g. s-123"
                    aria-label="New session key"
                    className="flex-1 min-w-[160px] h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                  <select
                    value={newSessionMode}
                    onChange={(e) => setNewSessionMode(e.target.value)}
                    aria-label="New session mode"
                    className="h-8 px-2 text-xs rounded-[8px] border border-border bg-surface text-text-main"
                  >
                    {GUIDE_MODES.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={!newSessionKey.trim() || Boolean(profileBusy)}
                    loading={profileBusy === `session:${newSessionKey.trim()}`}
                    onClick={() => {
                      updateSessionMode(newSessionKey, newSessionMode);
                      setNewSessionKey("");
                    }}
                  >
                    Set Session Mode
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon="refresh"
                    onClick={loadGuideProfiles}
                  >
                    Reload
                  </Button>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                  <div className="rounded-[8px] border border-border-subtle divide-y divide-border-subtle">
                    <div className="px-3 py-2 text-xs font-semibold text-text-main bg-surface-2/30">
                      Session Profiles
                    </div>
                    {sessionEntries.length === 0 ? (
                      <div className="px-3 py-3 text-xs text-text-muted">No session overrides.</div>
                    ) : (
                      sessionEntries.map(([sKey, entry]) => {
                        const curMode = typeof entry === "string" ? entry : entry?.modeId || "auto";
                        return (
                          <div key={sKey} className="flex items-center justify-between gap-2 px-3 py-2">
                            <span className="text-xs font-mono text-text-main truncate">{sKey}</span>
                            <select
                              value={curMode}
                              disabled={Boolean(profileBusy)}
                              aria-label={`Mode for session ${sKey}`}
                              onChange={(e) => updateSessionMode(sKey, e.target.value)}
                              className="h-7 px-2 text-xs rounded-[6px] border border-border bg-surface text-text-main"
                            >
                              {GUIDE_MODES.map((m) => (
                                <option key={m} value={m}>
                                  {m}
                                </option>
                              ))}
                            </select>
                          </div>
                        );
                      })
                    )}
                  </div>

                  <div className="rounded-[8px] border border-border-subtle divide-y divide-border-subtle">
                    <div className="px-3 py-2 text-xs font-semibold text-text-main bg-surface-2/30">
                      Multi-Key Profiles
                    </div>
                    {keyProfileEntries.length === 0 ? (
                      <div className="px-3 py-3 text-xs text-text-muted">No API key profiles.</div>
                    ) : (
                      keyProfileEntries.map(([kId, entry]) => (
                        <div key={kId} className="flex items-center justify-between gap-2 px-3 py-2">
                          <span className="text-xs font-mono text-text-main truncate">{kId}</span>
                          <Badge variant="primary" size="sm">
                            {typeof entry === "string" ? entry : entry?.defaultMode || entry?.role || "default"}
                          </Badge>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            )}
          </Card>

          <Card padding="none">
            <button
              type="button"
              onClick={() => toggleSection("hygiene")}
              aria-expanded={openSections.hygiene}
              className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-surface-2/40 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0 flex-wrap">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  cleaning_services
                </span>
                <h3 className="text-sm font-semibold text-text-main">
                  Disk, Symlink &amp; Cross-Harness Hygiene
                </h3>
                {hygieneData && (
                  <>
                    <Badge
                      variant={hygieneData.symlinks?.loopCount > 0 ? "warning" : "success"}
                      size="sm"
                    >
                      {hygieneData.symlinks?.loopCount ?? 0} symlink loops
                    </Badge>
                    <Badge
                      variant={hygieneData.directMcpLeaks?.length > 0 ? "warning" : "success"}
                      size="sm"
                    >
                      {hygieneData.directMcpLeaks?.length ?? 0} MCP leaks
                    </Badge>
                  </>
                )}
              </div>
              <span className="material-symbols-outlined text-[18px] text-text-muted shrink-0">
                {openSections.hygiene ? "expand_more" : "chevron_right"}
              </span>
            </button>

            {openSections.hygiene && (
              <div className="p-4 border-t border-border-subtle space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 flex-wrap">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      icon="link_off"
                      loading={hygieneBusy === "repairSymlinks"}
                      disabled={Boolean(hygieneBusy)}
                      onClick={() =>
                        runHygieneAction(
                          "repairSymlinks",
                          { action: "hygiene.repairSymlinks", dryRun: false },
                          "Symlink loops repaired"
                        )
                      }
                    >
                      Repair Symlink Loops
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      icon="hub"
                      loading={hygieneBusy === "migrateMcp"}
                      disabled={Boolean(hygieneBusy)}
                      onClick={() =>
                        runHygieneAction(
                          "migrateMcp",
                          { action: "hygiene.migrateDirectMcp", dryRun: false },
                          "Direct MCPs migrated to 9Router Hub"
                        )
                      }
                    >
                      Migrate Direct MCPs
                    </Button>
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon="refresh"
                    onClick={loadHygiene}
                  >
                    Rescan
                  </Button>
                </div>

                {hygieneData?.buckets && (
                  <div className="divide-y divide-border-subtle rounded-[8px] border border-border-subtle">
                    {hygieneData.buckets.map((bucket) => {
                      const isSafeTarget = HYGIENE_SAFE_TARGETS.includes(bucket.id);
                      return (
                        <div
                          key={bucket.id}
                          className="flex items-center justify-between gap-3 px-3 py-2 flex-wrap"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="text-xs font-mono text-text-main truncate">
                              {bucket.label}
                            </span>
                            <Badge variant="default" size="sm">
                              {formatKb(bucket.bytes)}
                            </Badge>
                            <span className="text-[11px] text-text-muted">
                              {bucket.files} files
                            </span>
                          </div>
                          {isSafeTarget && (
                            <div className="flex items-center gap-1.5">
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                loading={hygieneBusy === `dry:${bucket.id}`}
                                disabled={Boolean(hygieneBusy)}
                                onClick={() =>
                                  runHygieneAction(
                                    `dry:${bucket.id}`,
                                    { action: "hygiene.clean", targetId: bucket.id, dryRun: true },
                                    `Dry-run ${bucket.id}`
                                  )
                                }
                              >
                                Dry-Run Clean
                              </Button>
                              <Button
                                type="button"
                                variant="primary"
                                size="sm"
                                loading={hygieneBusy === `clean:${bucket.id}`}
                                disabled={Boolean(hygieneBusy)}
                                onClick={() =>
                                  runHygieneAction(
                                    `clean:${bucket.id}`,
                                    { action: "hygiene.clean", targetId: bucket.id, dryRun: false },
                                    `Cleaned ${bucket.id}`
                                  )
                                }
                              >
                                Clean
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {hygieneData?.directMcpLeaks?.length > 0 && (
                  <div className="rounded-[8px] border border-amber-500/30 bg-amber-500/5 p-2.5 space-y-1">
                    <div className="text-xs font-semibold text-amber-400">Direct-MCP Leaks</div>
                    {hygieneData.directMcpLeaks.map((leak) => (
                      <div key={leak.id} className="text-[11px] font-mono text-text-muted">
                        {leak.label}: {leak.directServers.join(", ")} ({leak.path})
                      </div>
                    ))}
                  </div>
                )}

                {hygieneFeedback && (
                  <pre className="p-2.5 rounded-[8px] border border-border bg-surface text-[11px] font-mono text-text-main whitespace-pre-wrap break-words overflow-x-auto">
                    {JSON.stringify(hygieneFeedback.result, null, 2)}
                  </pre>
                )}
              </div>
            )}
          </Card>

          <Card padding="none">
            <button
              type="button"
              onClick={() => toggleSection("projectProfile")}
              aria-expanded={openSections.projectProfile}
              className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-surface-2/40 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0 flex-wrap">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  tune
                </span>
                <h3 className="text-sm font-semibold text-text-main">
                  Project Profile (.9router.json)
                </h3>
                {projectProfileData && (
                  <Badge variant={projectProfileData.found ? "success" : "default"} size="sm">
                    {projectProfileData.found ? "configured" : "not found"}
                  </Badge>
                )}
              </div>
              <span className="material-symbols-outlined text-[18px] text-text-muted shrink-0">
                {openSections.projectProfile ? "expand_more" : "chevron_right"}
              </span>
            </button>

            {openSections.projectProfile && (
              <div className="p-4 border-t border-border-subtle space-y-3">
                <div className="flex items-center gap-2 flex-wrap">
                  <input
                    type="text"
                    value={projectProfileCwd}
                    onChange={(e) => setProjectProfileCwd(e.target.value)}
                    placeholder="Project directory (defaults to server cwd)"
                    aria-label="Project profile directory"
                    className="flex-1 min-w-[220px] h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon="refresh"
                    loading={projectProfileBusy}
                    onClick={() => loadProjectProfile(projectProfileCwd)}
                  >
                    Load
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    icon="save"
                    loading={projectProfileBusy}
                    onClick={saveProjectProfileHandler}
                  >
                    Save .9router.json
                  </Button>
                </div>

                {projectProfileData?.profilePath && (
                  <div className="text-[11px] font-mono text-text-muted truncate">
                    Path: {projectProfileData.profilePath}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-text-muted">default_combo</span>
                    <input
                      type="text"
                      value={profileDefaultCombo}
                      onChange={(e) => setProfileDefaultCombo(e.target.value)}
                      placeholder="e.g. fast-code"
                      aria-label="Default combo"
                      className="w-full h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-text-muted">smart_mode</span>
                    <input
                      type="text"
                      value={profileSmartMode}
                      onChange={(e) => setProfileSmartMode(e.target.value)}
                      placeholder="auto"
                      aria-label="Smart mode"
                      className="w-full h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-text-muted">verify_fast_cmd</span>
                    <input
                      type="text"
                      value={profileVerifyFastCmd}
                      onChange={(e) => setProfileVerifyFastCmd(e.target.value)}
                      placeholder="e.g. npm run lint"
                      aria-label="Verify fast command"
                      className="w-full h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-text-muted">
                      mcp_working_set (comma-separated)
                    </span>
                    <input
                      type="text"
                      value={profileMcpWorkingSet}
                      onChange={(e) => setProfileMcpWorkingSet(e.target.value)}
                      placeholder="context7, sequential-thinking"
                      aria-label="MCP working set"
                      className="w-full h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-text-muted">
                      allowed_dirs (comma-separated)
                    </span>
                    <input
                      type="text"
                      value={profileAllowedDirs}
                      onChange={(e) => setProfileAllowedDirs(e.target.value)}
                      placeholder="src, tests"
                      aria-label="Allowed directories"
                      className="w-full h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                    />
                  </label>
                </div>

                {projectProfileFeedback && (
                  <p
                    className={cn(
                      "text-xs",
                      projectProfileFeedback.ok ? "text-green-600 dark:text-green-400" : "text-red-500"
                    )}
                  >
                    {projectProfileFeedback.message}
                  </p>
                )}
              </div>
            )}
          </Card>

          <Card padding="none">
            <button
              type="button"
              onClick={() => toggleSection("docPins")}
              aria-expanded={openSections.docPins}
              className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-surface-2/40 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0 flex-wrap">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  library_books
                </span>
                <h3 className="text-sm font-semibold text-text-main">
                  Pinned Docs (Version-Aware FTS)
                </h3>
                <Badge variant="default" size="sm">
                  {docPins.length} docs
                </Badge>
              </div>
              <span className="material-symbols-outlined text-[18px] text-text-muted shrink-0">
                {openSections.docPins ? "expand_more" : "chevron_right"}
              </span>
            </button>

            {openSections.docPins && (
              <div className="p-4 border-t border-border-subtle space-y-3">
                <div className="flex items-center gap-2 flex-wrap">
                  <input
                    type="search"
                    value={docPinQuery}
                    onChange={(e) => setDocPinQuery(e.target.value)}
                    placeholder="Search pinned docs (?q=)"
                    aria-label="Search pinned docs"
                    className="flex-1 min-w-[200px] h-8 px-2.5 text-xs rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon="search"
                    onClick={() => loadDocPins(docPinQuery)}
                  >
                    Search
                  </Button>
                  {docPinSearchResults !== null && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setDocPinQuery("");
                        loadDocPins("");
                      }}
                    >
                      Show All
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon="refresh"
                    onClick={() => loadDocPins(docPinQuery)}
                  >
                    Reload
                  </Button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <input
                    type="text"
                    value={docPinKey}
                    onChange={(e) => setDocPinKey(e.target.value)}
                    placeholder="docKey (e.g. nextjs-16)"
                    aria-label="Doc key"
                    className="h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                  <input
                    type="text"
                    value={docPinTitle}
                    onChange={(e) => setDocPinTitle(e.target.value)}
                    placeholder="Title (optional)"
                    aria-label="Doc title"
                    className="h-8 px-2.5 text-xs rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                  <input
                    type="text"
                    value={docPinVersion}
                    onChange={(e) => setDocPinVersion(e.target.value)}
                    placeholder="Version (e.g. 16.0)"
                    aria-label="Doc version"
                    className="h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                </div>

                <textarea
                  value={docPinContent}
                  onChange={(e) => setDocPinContent(e.target.value)}
                  rows={3}
                  placeholder="Markdown or reference content to pin..."
                  aria-label="Doc content"
                  className="w-full p-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                />

                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    icon="bookmark_add"
                    loading={docPinBusy === "pin"}
                    disabled={Boolean(docPinBusy)}
                    onClick={pinDocHandler}
                  >
                    Pin Doc
                  </Button>
                </div>

                {docPinError && (
                  <p className="text-xs text-red-500">{docPinError}</p>
                )}

                {docPinSearchResults !== null ? (
                  docPinSearchResults.length === 0 ? (
                    <p className="text-xs text-text-muted py-2">No matching doc chunks found.</p>
                  ) : (
                    <div className="divide-y divide-border-subtle rounded-[8px] border border-border-subtle">
                      {docPinSearchResults.map((chunk, idx) => (
                        <div key={`${chunk.docKey}-${chunk.chunkIndex}-${idx}`} className="px-3 py-2.5 space-y-1">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-xs font-mono font-semibold text-text-main">
                                {chunk.docKey}
                              </span>
                              {chunk.version && (
                                <Badge variant="info" size="sm">
                                  v{chunk.version}
                                </Badge>
                              )}
                              {chunk.heading && (
                                <span className="text-xs text-text-muted">{chunk.heading}</span>
                              )}
                            </div>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              icon="delete"
                              loading={docPinBusy === `del:${chunk.docKey}`}
                              disabled={Boolean(docPinBusy)}
                              onClick={() => unpinDocHandler(chunk.docKey)}
                            >
                              Unpin
                            </Button>
                          </div>
                          <pre className="text-[11px] font-mono text-text-muted whitespace-pre-wrap break-words max-h-28 overflow-y-auto">
                            {chunk.content}
                          </pre>
                        </div>
                      ))}
                    </div>
                  )
                ) : docPins.length === 0 ? (
                  <p className="text-xs text-text-muted py-2">No pinned docs recorded.</p>
                ) : (
                  <div className="divide-y divide-border-subtle rounded-[8px] border border-border-subtle">
                    {docPins.map((doc) => (
                      <div
                        key={doc.docKey}
                        className="flex items-center justify-between gap-3 px-3 py-2.5 flex-wrap"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-xs font-mono font-semibold text-text-main">
                              {doc.docKey}
                            </span>
                            {doc.version && (
                              <Badge variant="info" size="sm">
                                v{doc.version}
                              </Badge>
                            )}
                            <Badge variant="default" size="sm">
                              {doc.chunksCount ?? 0} chunks
                            </Badge>
                          </div>
                          {doc.title && doc.title !== doc.docKey && (
                            <div className="text-xs text-text-muted truncate">{doc.title}</div>
                          )}
                        </div>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          icon="delete"
                          loading={docPinBusy === `del:${doc.docKey}`}
                          disabled={Boolean(docPinBusy)}
                          onClick={() => unpinDocHandler(doc.docKey)}
                        >
                          Unpin
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </Card>

          <Card padding="none">
            <button
              type="button"
              onClick={() => toggleSection("dejaVuHints")}
              aria-expanded={openSections.dejaVuHints}
              className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-surface-2/40 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0 flex-wrap">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  psychology
                </span>
                <h3 className="text-sm font-semibold text-text-main">
                  Anti-Deja-Vu Fix Hints
                </h3>
                <Badge variant="default" size="sm">
                  {dejaVuHints.length} hints
                </Badge>
              </div>
              <span className="material-symbols-outlined text-[18px] text-text-muted shrink-0">
                {openSections.dejaVuHints ? "expand_more" : "chevron_right"}
              </span>
            </button>

            {openSections.dejaVuHints && (
              <div className="p-4 border-t border-border-subtle space-y-3">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                  <input
                    type="text"
                    value={hintPattern}
                    onChange={(e) => setHintPattern(e.target.value)}
                    placeholder="Error pattern / signature"
                    aria-label="Hint pattern"
                    className="h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                  <input
                    type="text"
                    value={hintCause}
                    onChange={(e) => setHintCause(e.target.value)}
                    placeholder="Root cause"
                    aria-label="Hint cause"
                    className="h-8 px-2.5 text-xs rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                  <input
                    type="text"
                    value={hintFix}
                    onChange={(e) => setHintFix(e.target.value)}
                    placeholder="Known fix"
                    aria-label="Hint fix"
                    className="h-8 px-2.5 text-xs rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                </div>

                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    icon="add"
                    loading={dejaVuBusy === "save"}
                    disabled={Boolean(dejaVuBusy)}
                    onClick={saveDejaVuHint}
                  >
                    Save Hint
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon="refresh"
                    onClick={loadDejaVuHints}
                  >
                    Reload
                  </Button>
                </div>

                {dejaVuError && (
                  <p className="text-xs text-red-500">{dejaVuError}</p>
                )}

                {dejaVuHints.length === 0 ? (
                  <p className="text-xs text-text-muted py-2">No anti-deja-vu hints recorded.</p>
                ) : (
                  <div className="divide-y divide-border-subtle rounded-[8px] border border-border-subtle">
                    {dejaVuHints.map((hint) => (
                      <div
                        key={hint.id}
                        className="flex items-start justify-between gap-3 px-3 py-2.5"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-xs font-mono font-semibold text-text-main break-all">
                              {hint.pattern}
                            </span>
                            <Badge variant="default" size="sm">
                              {hint.hitCount ?? 0} hits
                            </Badge>
                          </div>
                          <div className="text-xs text-text-muted">Cause: {hint.cause}</div>
                          <div className="text-xs text-text-main">Fix: {hint.fix}</div>
                        </div>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          icon="delete"
                          loading={dejaVuBusy === `del:${hint.id}`}
                          disabled={Boolean(dejaVuBusy)}
                          onClick={() => removeDejaVuHint(hint.id)}
                        >
                          Delete
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </Card>

          <Card padding="none">
            <button
              type="button"
              onClick={() => toggleSection("canary")}
              aria-expanded={openSections.canary}
              className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-surface-2/40 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0 flex-wrap">
                <span className="material-symbols-outlined text-[18px] text-primary">
                  health_and_safety
                </span>
                <h3 className="text-sm font-semibold text-text-main">
                  Canary Health Guard
                </h3>
                {canaryResult && (
                  <Badge variant={canaryResult.breached ? "error" : "success"} size="sm">
                    {canaryResult.breached ? "Breached" : "Healthy"}
                  </Badge>
                )}
                {(!canaryResult || canaryResult.dryRun) && (
                  <Badge variant="default" size="sm">
                    Dry-Run
                  </Badge>
                )}
              </div>
              <span className="material-symbols-outlined text-[18px] text-text-muted shrink-0">
                {openSections.canary ? "expand_more" : "chevron_right"}
              </span>
            </button>

            {openSections.canary && (
              <div className="p-4 border-t border-border-subtle space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                  <label className="block space-y-1 sm:col-span-2">
                    <span className="text-[11px] font-medium text-text-muted">healthUrl</span>
                    <input
                      type="text"
                      value={canaryHealthUrl}
                      onChange={(e) => setCanaryHealthUrl(e.target.value)}
                      placeholder="http://127.0.0.1:20128/api/health"
                      aria-label="Canary health URL"
                      className="w-full h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-text-muted">sampleCount</span>
                    <input
                      type="number"
                      min={1}
                      max={20}
                      value={canarySampleCount}
                      onChange={(e) => setCanarySampleCount(e.target.value)}
                      placeholder="3"
                      aria-label="Canary sample count"
                      className="w-full h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-text-muted">maxRssMb</span>
                    <input
                      type="number"
                      min={1}
                      value={canaryMaxRssMb}
                      onChange={(e) => setCanaryMaxRssMb(e.target.value)}
                      placeholder="1024"
                      aria-label="Canary max RSS MB"
                      className="w-full h-8 px-2.5 text-xs font-mono rounded-[8px] border border-border bg-surface text-text-main placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                    />
                  </label>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon="monitor_heart"
                    loading={canaryBusy}
                    disabled={canaryBusy}
                    onClick={() => runCanaryCheck("probe")}
                  >
                    Probe /api/health
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    icon="shield"
                    loading={canaryBusy}
                    disabled={canaryBusy}
                    onClick={() => runCanaryCheck("watch")}
                  >
                    Run Canary Watch
                  </Button>
                </div>

                {canaryError && (
                  <p className="text-xs text-red-500">{canaryError}</p>
                )}

                {canaryResult && (
                  <div className="rounded-[8px] border border-border-subtle bg-surface-2/30 p-3 space-y-2">
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      <div className="rounded-[8px] border border-border-subtle bg-surface px-3 py-2">
                        <span className="text-[11px] text-text-muted block">PID / Restarts</span>
                        <span className="text-xs font-mono font-semibold text-text-main">
                          {canaryResult.telemetry?.pid ?? canaryResult.latestSample?.pid ?? "-"} / {canaryResult.metrics?.observedRestarts ?? 0}
                        </span>
                      </div>
                      <div className="rounded-[8px] border border-border-subtle bg-surface px-3 py-2">
                        <span className="text-[11px] text-text-muted block">5xx Count / Rate</span>
                        <span className="text-xs font-mono font-semibold text-text-main">
                          {canaryResult.telemetry?.status5xx ?? canaryResult.metrics?.total5xx ?? 0} ({canaryResult.metrics?.observed5xxRate ?? 0})
                        </span>
                      </div>
                      <div className="rounded-[8px] border border-border-subtle bg-surface px-3 py-2">
                        <span className="text-[11px] text-text-muted block">RSS MB</span>
                        <span className="text-xs font-mono font-semibold text-text-main">
                          {canaryResult.telemetry?.rssMb ?? canaryResult.metrics?.maxRssMb ?? 0} MB
                        </span>
                      </div>
                      <div className="rounded-[8px] border border-border-subtle bg-surface px-3 py-2">
                        <span className="text-[11px] text-text-muted block">Status / Slope</span>
                        <span className="text-xs font-mono font-semibold text-text-main">
                          {canaryResult.breached ? "Breached" : "Healthy"} ({canaryResult.metrics?.rssSlopeMb ?? 0} MB)
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap text-xs">
                      <span className="text-[11px] text-text-muted">reasons:</span>
                      {Array.isArray(canaryResult.reasons) && canaryResult.reasons.length > 0 ? (
                        canaryResult.reasons.map((reason) => (
                          <Badge key={reason} variant="error" size="sm">
                            {reason}
                          </Badge>
                        ))
                      ) : (
                        <span className="text-xs text-text-muted font-mono">none</span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
