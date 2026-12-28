"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { Badge, Card, Button, Input, Modal, Select, Toggle, ConfirmModal } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { getCurrentLocale, onLocaleChange, translate } from "@/i18n/runtime";
import {
  WENYAN_LOCALES,
  CAVEMAN_LEVELS,
  PONYTAIL_LEVELS,
} from "../endpoint/endpointConstants";

const EMPTY_PRESET = { name: "", system: "", pairs: [] };
const PROMPT_FIELD = "w-full rounded-lg border border-border bg-transparent p-2.5 text-sm focus:border-primary focus:outline-none";

function CustomPromptPresets({ settings, onChange }) {
  const { enabled, presets, active } = settings;
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const selected = presets.find(p => p.name === active);
  const editor = draft || EMPTY_PRESET;

  const closeEditor = () => {
    if (saving) return;
    setActionsOpen(false);
    setDraft(null);
    setError("");
  };

  const persist = async (patch) => {
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not save preset");
      onChange({ enabled: data.customPromptEnabled, ...data.customPromptConfig });
      if (patch.customPromptConfig) setDraft(null);
    } catch (err) {
      setError(err.message || "Could not save preset");
    } finally {
      setSaving(false);
    }
  };

  const saveConfig = (name, list) => persist({ customPromptConfig: { active: name, presets: list } });
  const edit = (changes) => {
    setError("");
    setDraft({ originalName: active, ...editor, ...changes });
  };
  const savePreset = (event) => {
    event.preventDefault();
    if (!draft || saving) return;
    const { originalName, system, pairs } = draft;
    const name = draft.name.trim();
    if (!name) return setError("Enter a preset name");
    if (presets.some(p => p.name !== originalName && p.name.toLowerCase() === name.toLowerCase())) {
      return setError("Preset names must be unique");
    }
    if (pairs.some(pair => !pair.user.trim() || !pair.assistant.trim())) {
      return setError("Complete both messages in each pair");
    }
    const preset = { name, system, pairs };
    saveConfig(name, originalName
      ? presets.map(p => p.name === originalName ? preset : p)
      : [...presets, preset]);
  };
  const movePair = (index, offset) => {
    const pairs = [...editor.pairs];
    const target = index + offset;
    [pairs[index], pairs[target]] = [pairs[target], pairs[index]];
    edit({ pairs });
  };

  return (
    <section className="pt-4 mt-4 border-t border-border space-y-3">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0 flex-1">
          <p className="font-medium">Custom prompt presets</p>
          <p className="text-sm text-text-muted">Add a system prompt and example conversations before the original messages.</p>
        </div>
        <Toggle checked={enabled} disabled={saving} onChange={value => persist({ customPromptEnabled: value })} />
      </div>
      {enabled && (
        <div className="flex flex-wrap items-center gap-2">
          {selected ? (
            <>
              <div className="flex min-w-0 basis-full items-center gap-3 sm:flex-1">
                <label htmlFor="active-prompt-preset" className="shrink-0 text-sm text-text-muted">Active preset</label>
                <Select
                  id="active-prompt-preset"
                  data-i18n-skip="true"
                  className="min-w-0 flex-1"
                  selectClassName="truncate"
                  value={active}
                  options={presets.map(p => ({ value: p.name, label: p.name }))}
                  disabled={saving}
                  onChange={e => saveConfig(e.target.value, presets)}
                />
              </div>
              <Button size="sm" variant="secondary" icon="edit" disabled={saving}
                onClick={() => edit(selected)}>Edit</Button>
            </>
          ) : (
            <span className="text-sm text-text-muted">No presets yet</span>
          )}
          <Button size="sm" icon="add" disabled={saving} className="ml-auto"
            onClick={() => edit({ ...EMPTY_PRESET, originalName: "" })}>New preset</Button>
        </div>
      )}
      {!draft && error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      {draft && createPortal(confirmDelete ? (
        <ConfirmModal isOpen title="Delete preset" confirmText="Delete" loading={saving}
          message="Delete this preset and all its message pairs? The first remaining preset will become active."
          onClose={() => { if (!saving) setConfirmDelete(false); }}
          onConfirm={async () => {
            const remaining = presets.filter(p => p.name !== active);
            await saveConfig(remaining[0]?.name || "", remaining);
            setConfirmDelete(false);
          }} />
      ) : (
        <Modal isOpen size="xl" title={draft.originalName ? "Edit preset" : "New preset"}
          onClose={closeEditor} closeOnOverlay={false}
          footer={
            <div className="flex w-full flex-wrap items-center justify-end gap-2">
              {error && <p role="alert" className="w-full text-sm text-red-500">{error}</p>}
              {draft.originalName && (
                <div className="relative mr-auto"
                  onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setActionsOpen(false); }}
                  onKeyDown={e => {
                    if (e.key !== "Escape" || !actionsOpen) return;
                    e.stopPropagation();
                    setActionsOpen(false);
                    e.currentTarget.querySelector("button").focus();
                  }}>
                  <Button size="sm" variant="ghost" icon="more_horiz" disabled={saving}
                    aria-label="Actions" title="Actions" aria-expanded={actionsOpen}
                    onClick={e => { e.currentTarget.focus(); setActionsOpen(open => !open); }} />
                  {actionsOpen && (
                    <div className="lg-menu absolute bottom-full left-0 z-10 mb-2 min-w-44 rounded-xl p-1.5"
                      onMouseDown={e => e.preventDefault()}>
                      <Button fullWidth variant="ghost" className="justify-start" icon="content_copy"
                        onClick={() => {
                          setActionsOpen(false);
                          edit({ name: `${active} (2)`, originalName: "" });
                        }}>Duplicate</Button>
                      <Button fullWidth variant="ghost" className="justify-start text-red-500 hover:text-red-500" icon="delete"
                        onClick={() => { setActionsOpen(false); setConfirmDelete(true); }}>Delete preset</Button>
                    </div>
                  )}
                </div>
              )}
              <Button size="sm" variant="ghost" onClick={closeEditor} disabled={saving}>Cancel</Button>
              <Button type="submit" form="prompt-preset-form" size="sm" loading={saving}>
                {draft.originalName ? "Save" : "Save and activate"}
              </Button>
            </div>
          }>
          <form id="prompt-preset-form" onSubmit={savePreset}>
            <fieldset className="space-y-3 min-w-0" disabled={saving}>
              <Input label="Preset name" value={editor.name} required onChange={e => edit({ name: e.target.value })} />
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">System prompt (optional)</span>
                <textarea id="custom-prompt" rows={3} className={PROMPT_FIELD} value={editor.system}
                  placeholder="e.g. Prefer editing existing files over creating new ones."
                  onChange={e => edit({ system: e.target.value })} />
              </label>
              {editor.pairs.map((pair, index) => (
                <fieldset key={index} className="min-w-0 rounded-lg border border-border px-3 pb-2">
                  <div className="flex items-center justify-between py-1.5">
                    <span className="text-xs font-medium text-text-muted"><span>Pair</span> {index + 1}</span>
                    <div className="flex gap-1">
                      <Button variant="ghost" size="xs" icon="arrow_upward" aria-label="Move up" title="Move up"
                        disabled={index === 0} onClick={() => movePair(index, -1)} />
                      <Button variant="ghost" size="xs" icon="arrow_downward" aria-label="Move down" title="Move down"
                        disabled={index === editor.pairs.length - 1} onClick={() => movePair(index, 1)} />
                      <Button variant="ghost" size="xs" icon="close" aria-label="Remove pair" title="Remove pair"
                        onClick={() => edit({ pairs: editor.pairs.filter((_, i) => i !== index) })} />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {[["user", "User"], ["assistant", "Assistant"]].map(([field, label]) => (
                      <label key={field} className="space-y-1 text-sm font-medium">
                        <span>{label}</span>
                        <textarea className={`${PROMPT_FIELD} font-normal`} rows={3} value={pair[field]} required
                          onChange={e => edit({ pairs: editor.pairs.map((p, i) => i === index ? { ...p, [field]: e.target.value } : p) })} />
                      </label>
                    ))}
                  </div>
                </fieldset>
              ))}
              <Button size="sm" variant="secondary" icon="add"
                onClick={() => edit({ pairs: [...editor.pairs, { user: "", assistant: "" }] })}>Add pair</Button>
            </fieldset>
          </form>
          <p className="mt-3 text-xs text-text-muted">The active preset is sent to AI providers. Do not include secrets.</p>
        </Modal>
      ), document.body)}
    </section>
  );
}

export default function TokenSaverClient() {
  const [rtkEnabled, setRtkEnabledState] = useState(true);
  const [toolPruningEnabled, setToolPruningEnabled] = useState(false);
  const [toolPruningMaxTools, setToolPruningMaxTools] = useState(12);
  const [headroomEnabled, setHeadroomEnabled] = useState(false);
  const [headroomUrl, setHeadroomUrl] = useState("http://localhost:8787");
  const [headroomTimeoutMs, setHeadroomTimeoutMs] = useState(3000);
  const [headroomStatus, setHeadroomStatus] = useState({
    installed: false,
    running: false,
    python: null,
    loading: true,
  });
  const [showHeadroomInstallModal, setShowHeadroomInstallModal] =
    useState(false);
  const [headroomActionLoading, setHeadroomActionLoading] = useState(false);
  const [headroomActionError, setHeadroomActionError] = useState("");
  const [headroomExtras, setHeadroomExtras] = useState({
    version: null,
    extras: { code: false, ml: false },
    available: ["code", "ml"],
    loading: false,
  });
  const [pendingExtras, setPendingExtras] = useState([]);
  const [extrasActionLoading, setExtrasActionLoading] = useState(false);
  const [extrasActionError, setExtrasActionError] = useState("");
  const [removingExtra, setRemovingExtra] = useState(null);
  const [installLog, setInstallLog] = useState("");
  const [extrasConfirm, setExtrasConfirm] = useState(null);
  const [codeAware, setCodeAware] = useState(false);
  const [kompress, setKompress] = useState(true);
  const [restartingProxy, setRestartingProxy] = useState(false);
  const logPollRef = useRef(null);
  const [cavemanEnabled, setCavemanEnabled] = useState(false);
  const [cavemanLevel, setCavemanLevel] = useState("full");
  const [ponytailEnabled, setPonytailEnabled] = useState(false);
  const [ponytailLevel, setPonytailLevel] = useState("full");
  const [promptSettings, setPromptSettings] = useState(null);
  const [reaAllowEnabled, setReaAllowEnabled] = useState(false);
  const [antigravityFilterBypassEnabled, setAntigravityFilterBypassEnabled] = useState(true);
  const [cleanBoundaryCompaction, setCleanBoundaryCompaction] = useState(false);
  const [visionTileOptimizerEnabled, setVisionTileOptimizerEnabled] = useState(true);
  const [dejaVuHintsEnabled, setDejaVuHintsEnabled] = useState(true);
  const [pxpipeEnabled, setPxpipeEnabled] = useState(false);
  const [pxpipeMinChars, setPxpipeMinChars] = useState(25000);
  const [pxpipeStatus, setPxpipeStatus] = useState({
    installed: false,
    installing: false,
    running: false,
    version: null,
    loading: true,
  });
  const [pxpipeHealth, setPxpipeHealth] = useState(null);
  const [showPxpipeModal, setShowPxpipeModal] = useState(false);
  const [pxpipeActionLoading, setPxpipeActionLoading] = useState(false);
  const [pxpipeActionError, setPxpipeActionError] = useState("");
  const [locale, setLocale] = useState(() => getCurrentLocale());
  const [autopsyReport, setAutopsyReport] = useState(null);
  const [autopsySession, setAutopsySession] = useState("");
  const [autopsyLoading, setAutopsyLoading] = useState(false);
  const [settingError, setSettingError] = useState("");
  const [cacheBudgetData, setCacheBudgetData] = useState(null);
  const [cacheBudgetLoading, setCacheBudgetLoading] = useState(true);
  const [cacheBudgetBusy, setCacheBudgetBusy] = useState("");
  const [cacheBudgetNotice, setCacheBudgetNotice] = useState(null);

  const { copied, copy } = useCopyToClipboard();

  useEffect(() => {
    return onLocaleChange(() => setLocale(getCurrentLocale()));
  }, []);

  const isWenyanLocale = WENYAN_LOCALES.includes(locale);
  const visibleCavemanLevels = isWenyanLocale
    ? CAVEMAN_LEVELS
    : CAVEMAN_LEVELS.filter((lvl) => !lvl.wenyan);

  const patchSetting = useCallback(async (patch) => {
    setSettingError("");
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const error = data?.error || `Failed to update setting (${res.status})`;
        setSettingError(error);
        return { ok: false, error };
      }
      return { ok: true };
    } catch (error) {
      const msg = error?.message || "Failed to update setting";
      setSettingError(msg);
      return { ok: false, error: msg };
    }
  }, []);

  useEffect(() => {
    const current = CAVEMAN_LEVELS.find((lvl) => lvl.id === cavemanLevel);
    if (current?.wenyan && !isWenyanLocale) {
      const id = setTimeout(() => {
        setCavemanLevel("ultra");
        patchSetting({ cavemanLevel: "ultra" });
      }, 0);
      return () => clearTimeout(id);
    }
  }, [isWenyanLocale, cavemanLevel, patchSetting]);

  const handleRtkEnabled = async (value) => {
    const prev = rtkEnabled;
    setRtkEnabledState(value);
    const result = await patchSetting({ rtkEnabled: value });
    if (!result.ok) setRtkEnabledState(prev);
  };

  const handleCavemanEnabled = async (value) => {
    const prev = cavemanEnabled;
    setCavemanEnabled(value);
    const result = await patchSetting({ cavemanEnabled: value });
    if (!result.ok) setCavemanEnabled(prev);
  };

  const handleHeadroomEnabled = async (value) => {
    const prev = headroomEnabled;
    const nextUrl = headroomUrl.trim() || "http://localhost:8787";
    setHeadroomUrl(nextUrl);
    setHeadroomEnabled(value);
    const result = await patchSetting({ headroomEnabled: value, headroomUrl: nextUrl });
    if (!result.ok) setHeadroomEnabled(prev);
  };

  const handleHeadroomUrlBlur = async () => {
    const next = headroomUrl.trim() || "http://localhost:8787";
    setHeadroomUrl(next);
    await patchSetting({ headroomUrl: next });
    refreshHeadroomStatus();
  };

  const refreshHeadroomStatus = useCallback(async () => {
    setHeadroomStatus((s) => ({ ...s, loading: true }));
    try {
      const res = await fetch("/api/headroom/status", {
        headers: { "Cache-Control": "no-store" },
      });
      const data = await res.json();
      setHeadroomStatus({ ...data, loading: false });
      if (!data?.installed) {
        setHeadroomExtras({
          version: null,
          extras: { code: false, ml: false },
          available: ["code", "ml"],
          loading: false,
        });
        setPendingExtras([]);
        return;
      }
      try {
        const er = await fetch("/api/headroom/extras", {
          headers: { "Cache-Control": "no-store" },
        });
        if (!er.ok) throw new Error("extras status failed");
        const ed = await er.json();
        setHeadroomExtras((s) => ({
          ...s,
          version: ed.version ?? null,
          extras: ed.extras || { code: false, ml: false },
          available: ed.available || ["code", "ml"],
          loading: false,
        }));
        setPendingExtras([]);
      } catch {
        setHeadroomExtras({
          version: null,
          extras: { code: false, ml: false },
          available: ["code", "ml"],
          loading: false,
        });
        setPendingExtras([]);
      }
    } catch {
      setHeadroomStatus({
        installed: false,
        running: false,
        python: null,
        loading: false,
      });
      setHeadroomExtras({
        version: null,
        extras: { code: false, ml: false },
        available: ["code", "ml"],
        loading: false,
      });
      setPendingExtras([]);
    }
  }, []);

  const handleHeadroomStart = useCallback(async () => {
    setHeadroomActionError("");
    setHeadroomActionLoading(true);
    try {
      const res = await fetch("/api/headroom/start", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to start proxy");
      await refreshHeadroomStatus();
    } catch (e) {
      setHeadroomActionError(e.message);
    } finally {
      setHeadroomActionLoading(false);
    }
  }, [refreshHeadroomStatus]);

  const handleHeadroomStop = useCallback(async () => {
    setHeadroomActionLoading(true);
    try {
      await fetch("/api/headroom/stop", { method: "POST" });
      await refreshHeadroomStatus();
    } finally {
      setHeadroomActionLoading(false);
    }
  }, [refreshHeadroomStatus]);

  const togglePendingExtra = (extra) => {
    setPendingExtras((cur) =>
      cur.includes(extra) ? cur.filter((e) => e !== extra) : [...cur, extra]
    );
  };

  // Poll the install log tail while a pip install/uninstall is running.
  const startLogPolling = useCallback(() => {
    setInstallLog("");
    if (logPollRef.current) clearInterval(logPollRef.current);
    const tick = async () => {
      try {
        const r = await fetch("/api/headroom/extras?log=1", {
          headers: { "Cache-Control": "no-store" },
        });
        const d = await r.json().catch(() => ({}));
        if (typeof d.log === "string") setInstallLog(d.log);
      } catch { /* ignore transient poll errors */ }
    };
    tick();
    logPollRef.current = setInterval(tick, 1500);
  }, []);

  const stopLogPolling = useCallback(() => {
    if (logPollRef.current) {
      clearInterval(logPollRef.current);
      logPollRef.current = null;
    }
  }, []);

  useEffect(() => () => stopLogPolling(), [stopLogPolling]);

  const installExtrasConfirmed = useCallback(async () => {
    if (pendingExtras.length === 0) return;
    setExtrasActionLoading(true);
    setExtrasActionError("");
    startLogPolling();
    try {
      const res = await fetch("/api/headroom/extras", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ extras: pendingExtras }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Install failed");
      setHeadroomExtras((s) => ({
        ...s,
        version: data.version ?? s.version,
        extras: data.extras || s.extras,
      }));
      setPendingExtras([]);
    } catch (e) {
      setExtrasActionError(e.message);
    } finally {
      stopLogPolling();
      setExtrasActionLoading(false);
    }
  }, [pendingExtras, startLogPolling, stopLogPolling]);

  const removeExtraConfirmed = useCallback(async (extra) => {
    setRemovingExtra(extra);
    setExtrasActionError("");
    startLogPolling();
    try {
      const res = await fetch("/api/headroom/extras", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ extras: [extra] }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Remove failed");
      setHeadroomExtras((s) => ({
        ...s,
        version: data.version ?? s.version,
        extras: data.extras || s.extras,
      }));
    } catch (e) {
      setExtrasActionError(e.message);
    } finally {
      stopLogPolling();
      setRemovingExtra(null);
    }
  }, [startLogPolling, stopLogPolling]);

  const handleInstallExtras = useCallback(() => {
    if (pendingExtras.length === 0) return;
    // Warn about the heavy ~1GB torch download before installing [ml].
    if (pendingExtras.includes("ml")) {
      setExtrasConfirm({
        title: `${translate("Install")} [ml]`,
        message: "[ml] downloads ~1 GB (torch + huggingface-hub). Continue?",
        confirmText: "Install",
        variant: "primary",
        onConfirm: installExtrasConfirmed,
      });
      return;
    }
    installExtrasConfirmed();
  }, [pendingExtras, installExtrasConfirmed]);

  const handleRemoveExtra = useCallback((extra) => {
    setExtrasConfirm({
      title: `${translate("Remove")} [${extra}]`,
      message: `${translate("Remove")} [${extra}] ${translate("and its packages?")}`,
      confirmText: "Remove",
      variant: "danger",
      onConfirm: () => removeExtraConfirmed(extra),
    });
  }, [removeExtraConfirmed]);

  // Toggle an extra's active state (persist setting), then restart the proxy so
  // the new --code-aware / --disable-kompress flags take effect.
  const toggleExtraActive = useCallback(async (extra, value) => {
    setExtrasActionError("");
    const prev = extra === "code" ? codeAware : kompress;
    if (extra === "code") setCodeAware(value);
    if (extra === "ml") setKompress(value);
    const key = extra === "code" ? "headroomCodeAware" : "headroomKompress";
    const patchResult = await patchSetting({ [key]: value });
    if (!patchResult.ok) {
      if (extra === "code") setCodeAware(prev);
      if (extra === "ml") setKompress(prev);
      return;
    }
    if (!headroomStatus.running) return;
    setRestartingProxy(true);
    try {
      const res = await fetch("/api/headroom/restart", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Restart failed");
      await refreshHeadroomStatus();
    } catch (e) {
      setExtrasActionError(e.message);
    } finally {
      setRestartingProxy(false);
    }
  }, [codeAware, kompress, headroomStatus.running, patchSetting, refreshHeadroomStatus]);

  const handleCavemanLevel = async (level) => {
    const prev = cavemanLevel;
    setCavemanLevel(level);
    const result = await patchSetting({ cavemanLevel: level });
    if (!result.ok) setCavemanLevel(prev);
  };

  const handlePonytailEnabled = async (value) => {
    const prev = ponytailEnabled;
    setPonytailEnabled(value);
    const result = await patchSetting({ ponytailEnabled: value });
    if (!result.ok) setPonytailEnabled(prev);
  };

  const handlePonytailLevel = async (level) => {
    const prev = ponytailLevel;
    setPonytailLevel(level);
    const result = await patchSetting({ ponytailLevel: level });
    if (!result.ok) setPonytailLevel(prev);
  };

  const handleReaAllowEnabled = async (value) => {
    const prev = reaAllowEnabled;
    setReaAllowEnabled(value);
    const result = await patchSetting({ reaAllowEnabled: value });
    if (!result.ok) setReaAllowEnabled(prev);
  };

  const handleAntigravityFilterBypassEnabled = async (value) => {
    const prev = antigravityFilterBypassEnabled;
    setAntigravityFilterBypassEnabled(value);
    const result = await patchSetting({ antigravityFilterBypassEnabled: value });
    if (!result.ok) setAntigravityFilterBypassEnabled(prev);
  };

  const handleCleanBoundaryCompaction = async (value) => {
    const prev = cleanBoundaryCompaction;
    setCleanBoundaryCompaction(value);
    const result = await patchSetting({ cleanBoundaryCompaction: value });
    if (!result.ok) setCleanBoundaryCompaction(prev);
  };

  const handleVisionTileOptimizerEnabled = async (value) => {
    const prev = visionTileOptimizerEnabled;
    setVisionTileOptimizerEnabled(value);
    const result = await patchSetting({ visionTileOptimizerEnabled: value });
    if (!result.ok) setVisionTileOptimizerEnabled(prev);
  };

  const handleDejaVuHintsEnabled = async (value) => {
    const prev = dejaVuHintsEnabled;
    setDejaVuHintsEnabled(value);
    const result = await patchSetting({ dejaVuHintEnabled: value });
    if (!result.ok) setDejaVuHintsEnabled(prev);
  };

  const refreshPxpipeStatus = useCallback(async () => {
    setPxpipeStatus((s) => ({ ...s, loading: true }));
    try {
      const res = await fetch("/api/pxpipe/status", {
        headers: { "Cache-Control": "no-store" },
      });
      const data = await res.json();
      setPxpipeStatus({ ...data, loading: false });
      if (typeof data.minChars === "number") setPxpipeMinChars(data.minChars);
    } catch {
      setPxpipeStatus({ installed: false, installing: false, running: false, version: null, loading: false });
    }
  }, []);

  const runPxpipeHealth = useCallback(async () => {
    try {
      const res = await fetch("/api/pxpipe/health", { method: "POST" });
      setPxpipeHealth(await res.json());
    } catch (e) {
      setPxpipeHealth({ healthy: false, checks: [], error: e.message });
    }
  }, []);

  const pxpipeAction = useCallback(
    async (endpoint) => {
      setPxpipeActionError("");
      setPxpipeActionLoading(true);
      try {
        const res = await fetch(`/api/pxpipe/${endpoint}`, { method: "POST" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `PXPIPE ${endpoint} failed`);
        await refreshPxpipeStatus();
        await runPxpipeHealth();
      } catch (e) {
        setPxpipeActionError(e.message);
      } finally {
        setPxpipeActionLoading(false);
      }
    },
    [refreshPxpipeStatus, runPxpipeHealth]
  );

  const handlePxpipeEnabled = async (value) => {
    const prev = pxpipeEnabled;
    setPxpipeEnabled(value);
    const result = await patchSetting({ pxpipeEnabled: value });
    if (!result.ok) setPxpipeEnabled(prev);
  };

  const handlePxpipeMinCharsBlur = () => {
    const next = Math.max(0, Number(pxpipeMinChars) || 25000);
    setPxpipeMinChars(next);
    patchSetting({ pxpipeMinChars: next });
  };

  const loadCacheBudget = useCallback(async () => {
    setCacheBudgetLoading(true);
    try {
      const res = await fetch("/api/gen-next", { cache: "no-store" });
      const payload = await res.json().catch(() => null);
      if (!res.ok) {
        setCacheBudgetNotice({
          type: "error",
          text: payload?.error || `Failed to load Gen-Next cache telemetry (${res.status})`,
        });
        return;
      }
      setCacheBudgetData(payload?.cacheAndBudget || payload || null);
    } catch (error) {
      setCacheBudgetNotice({
        type: "error",
        text: error?.message || "Unable to reach /api/gen-next",
      });
    } finally {
      setCacheBudgetLoading(false);
    }
  }, []);

  const runCacheBudgetAction = useCallback(
    async (action, successMessage) => {
      setCacheBudgetBusy(action);
      setCacheBudgetNotice(null);
      try {
        const res = await fetch("/api/gen-next", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action }),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(payload?.error || `Action ${action} failed (${res.status})`);
        }
        setCacheBudgetNotice({ type: "success", text: successMessage });
        await loadCacheBudget();
      } catch (error) {
        setCacheBudgetNotice({
          type: "error",
          text: error?.message || `Action ${action} failed`,
        });
      } finally {
        setCacheBudgetBusy("");
      }
    },
    [loadCacheBudget]
  );

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (active) loadCacheBudget();
    });
    return () => {
      active = false;
    };
  }, [loadCacheBudget]);

  const loadAutopsyReport = useCallback(async (sessionFilter = "") => {
    try {
      const qs = new URLSearchParams({ limit: "120" });
      if (sessionFilter) qs.set("sessionId", sessionFilter);
      const res = await fetch(`/api/usage/token-autopsy?${qs.toString()}`, { cache: "no-store" });
      if (!res.ok) return;
      const payload = await res.json().catch(() => null);
      if (payload && typeof payload === "object") {
        setAutopsyReport(payload);
      }
    } catch {}
    finally {
      setAutopsyLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (active) loadAutopsyReport(autopsySession);
    });
    return () => {
      active = false;
    };
  }, [loadAutopsyReport, autopsySession]);

  const handleHeadroomTimeoutBlur = () => {
    const raw = Math.round(Number(headroomTimeoutMs));
    const next = Number.isFinite(raw) && raw > 0 ? raw : 3000;
    setHeadroomTimeoutMs(next);
    patchSetting({ headroomTimeoutMs: next });
  };

  useEffect(() => {
    const loadSettings = async () => {
      try {
        const res = await fetch("/api/settings");
        if (res.ok) {
          const data = await res.json();
          setRtkEnabledState(data.rtkEnabled !== false);
          setToolPruningEnabled(data.toolPruningEnabled === true);
          if (typeof data.toolPruningMaxTools === "number") setToolPruningMaxTools(data.toolPruningMaxTools);
          setHeadroomEnabled(!!data.headroomEnabled);
          setHeadroomUrl(data.headroomUrl || "http://localhost:8787");
          if (typeof data.headroomTimeoutMs === "number") setHeadroomTimeoutMs(data.headroomTimeoutMs);
          setCodeAware(data.headroomCodeAware === true);
          setKompress(data.headroomKompress !== false);
          setCavemanEnabled(!!data.cavemanEnabled);
          setCavemanLevel(data.cavemanLevel || "full");
          setPonytailEnabled(!!data.ponytailEnabled);
          setPonytailLevel(data.ponytailLevel || "full");
          setPromptSettings({ enabled: !!data.customPromptEnabled, ...data.customPromptConfig });
          setReaAllowEnabled(!!data.reaAllowEnabled);
          setAntigravityFilterBypassEnabled(data.antigravityFilterBypassEnabled !== false);
          setCleanBoundaryCompaction(data.cleanBoundaryCompaction === true);
          setVisionTileOptimizerEnabled(data.visionTileOptimizerEnabled !== false);
          setDejaVuHintsEnabled(data.dejaVuHintEnabled !== false && data.dejaVuHintsEnabled !== false);
          setPxpipeEnabled(!!data.pxpipeEnabled);
          if (typeof data.pxpipeMinChars === "number") setPxpipeMinChars(data.pxpipeMinChars);
          refreshHeadroomStatus();
          // PRD: run the PXPIPE health check automatically when the page opens
          refreshPxpipeStatus().then(runPxpipeHealth);
        }
      } catch {}
    };
    loadSettings();
  }, [refreshHeadroomStatus, refreshPxpipeStatus, runPxpipeHealth]);

  const headroomRunning = !!headroomStatus.running;
  const headroomStatusLabel = headroomStatus.loading
    ? "Checking…"
    : headroomRunning
      ? "Running"
      : headroomStatus.localUrl !== false && !headroomStatus.installed
        ? "Not installed"
        : headroomStatus.localUrl !== false
          ? "Stopped"
          : "External";
  const headroomLocalUrl = headroomStatus.localUrl !== false;
  const headroomCanStart = !!headroomStatus.canStart;
  const headroomManaged =
    headroomLocalUrl && !!headroomStatus.managedPid;

  const pxpipeHealthy = pxpipeHealth?.healthy === true;
  const pxpipeStatusLabel = pxpipeStatus.loading
    ? "Checking…"
    : pxpipeStatus.installing
      ? "Installing…"
      : !pxpipeStatus.installed
        ? "Not installed"
        : pxpipeHealthy
          ? "Healthy"
          : pxpipeStatus.running
            ? "Running"
            : "Stopped";
  const pxpipeChipClass =
    pxpipeHealthy || pxpipeStatus.running
      ? "bg-success/15 text-success"
      : "bg-warning/15 text-warning";

  const cacheRoiRaw = cacheBudgetData?.cacheRoi || {};
  const cacheRoiSnapshot =
    cacheRoiRaw?.snapshot && typeof cacheRoiRaw.snapshot === "object"
      ? cacheRoiRaw.snapshot
      : cacheRoiRaw?.entries && typeof cacheRoiRaw.entries === "object"
        ? cacheRoiRaw.entries
        : cacheRoiRaw;
  const cacheRoiEntries = Array.isArray(cacheRoiSnapshot)
    ? cacheRoiSnapshot
    : Object.entries(cacheRoiSnapshot || {})
        .filter(([, value]) => value && typeof value === "object" && !Array.isArray(value))
        .map(([key, value]) => ({ key, ...value }));
  const cacheNetSavingsUsd = Number(
    cacheRoiRaw?.netSavingsUsd ??
      cacheBudgetData?.netSavingsUsd ??
      cacheRoiEntries.reduce((sum, item) => sum + (Number(item?.netSavingsUsd) || 0), 0)
  );
  const bypassedStages = Array.isArray(cacheRoiRaw?.bypassedStages)
    ? cacheRoiRaw.bypassedStages
    : Array.isArray(cacheBudgetData?.bypassedStages)
      ? cacheBudgetData.bypassedStages
      : cacheRoiEntries.filter((item) => item?.bypassed);
  const deadWeightStages = Array.isArray(cacheBudgetData?.deadWeightStages)
    ? cacheBudgetData.deadWeightStages
    : Array.isArray(cacheBudgetData?.deadWeight)
      ? cacheBudgetData.deadWeight
      : Array.isArray(cacheRoiRaw?.deadWeightStages)
        ? cacheRoiRaw.deadWeightStages
        : [];
  const localDedupStats = cacheBudgetData?.localDedup || cacheBudgetData?.dedup || {};
  const pureActionCacheCount = Number(
    cacheBudgetData?.pureActionCacheCount ??
      cacheBudgetData?.pureActionCache?.count ??
      cacheBudgetData?.pureActionCache?.rows ??
      cacheBudgetData?.pureActionCacheRows ??
      localDedupStats?.pureActionCount ??
      0
  );

  return (
    <div className="space-y-6 p-6">
      {settingError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-sm text-red-500"
        >
          <span>{settingError}</span>
          <button
            type="button"
            onClick={() => setSettingError("")}
            className="text-xs underline hover:opacity-80"
          >
            Dismiss
          </button>
        </div>
      )}
      <Card id="rtk">
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-lg font-semibold flex items-center gap-2">
            <span className="material-symbols-outlined text-primary">
              bolt
            </span>
            Token Saver
          </h2>
        </div>
        <div className="flex items-center justify-between pt-2 pb-4 border-b border-border gap-4">
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              Compress tool output{" "}
              <a
                href="https://github.com/rtk-ai/rtk"
                target="_blank"
                rel="noreferrer"
                className="text-xs font-normal text-primary underline hover:opacity-80"
              >
                (RTK)
              </a>
            </p>
            <p className="text-sm text-text-muted">
              git/grep/ls/tree/logs → 60-90% fewer input tokens
            </p>
          </div>
          <Toggle
            checked={rtkEnabled}
            onChange={() => handleRtkEnabled(!rtkEnabled)}
          />
        </div>
        <div className="flex items-center justify-between py-4 border-b border-border gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <p className="font-medium">Dynamic per-turn tool pruning</p>
            <p className="text-sm text-text-muted">
              Keep history-used, forced, built-in, and top-K relevant tools per turn instead of resending 40+ schemas. Claude models always get the full list.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <input
              type="number"
              min={4}
              max={64}
              value={toolPruningMaxTools}
              onChange={(e) => {
                const v = Math.max(4, Math.min(64, Number(e.target.value) || 12));
                setToolPruningMaxTools(v);
              }}
              onBlur={() => patchSetting({ toolPruningMaxTools })}
              aria-label="Max tools per turn"
              className="w-16 rounded border border-border bg-bg px-2 py-1 text-sm text-text-main"
            />
            <Toggle
              checked={toolPruningEnabled}
              onChange={() => {
                const next = !toolPruningEnabled;
                setToolPruningEnabled(next);
                patchSetting({ toolPruningEnabled: next, toolPruningMaxTools });
              }}
            />
          </div>
        </div>
        <div className="flex items-center justify-between py-4 gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-3 flex-wrap">
              <p className="font-medium">
                Compress context{" "}
                <a
                  href="https://github.com/chopratejas/headroom"
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs font-normal text-primary underline hover:opacity-80"
                >
                  (Headroom)
                </a>
              </p>
              <span
                className={`text-xs px-2 py-0.5 rounded ${headroomRunning ? "bg-success/15 text-success" : "bg-warning/15 text-warning"}`}
              >
                {headroomStatusLabel}
              </span>
              <button
                type="button"
                onClick={() => setShowHeadroomInstallModal(true)}
                className="text-xs text-primary underline hover:opacity-80"
              >
                {headroomRunning ? "Manage" : "Setup"}
              </button>
            </div>
            <p className="text-sm text-text-muted mt-1">
              Compress prompts via /v1/compress before routing to the model
            </p>
          </div>
          <Toggle
            checked={headroomEnabled}
            onChange={() => handleHeadroomEnabled(!headroomEnabled)}
          />
        </div>
        {headroomStatus.installed && (
          <div className="mb-3 ml-1 pl-3 pb-4 border-l-2 border-border">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs text-text-muted">
                Compression extras
                {headroomExtras.version ? ` · v${headroomExtras.version}` : ""}:
              </span>
              {headroomExtras.available.map((extra) => {
                const installed = !!headroomExtras.extras[extra];
                const pending = pendingExtras.includes(extra);
                const extraTitle =
                  extra === "code"
                    ? "tree-sitter AST compression for code responses"
                    : "Kompress-v2 HF model for prose/agentic traces (~+1GB)";

                if (installed) {
                  const active = extra === "code" ? codeAware : kompress;
                  return (
                    <div
                      key={extra}
                      className="flex items-center gap-1.5 text-xs px-2 py-1 rounded border border-success/40 bg-success/5 text-text-main"
                      title={extraTitle}
                    >
                      <Toggle
                        size="sm"
                        checked={active}
                        disabled={restartingProxy}
                        onChange={() => toggleExtraActive(extra, !active)}
                      />
                      <span className="font-medium">[{extra}]</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveExtra(extra)}
                        disabled={removingExtra === extra}
                        className="ml-1 text-error underline hover:opacity-80 disabled:opacity-50"
                        title={`${translate("Uninstall")} [${extra}]`}
                      >
                        {removingExtra === extra ? "Uninstalling…" : "Uninstall"}
                      </button>
                    </div>
                  );
                }

                return (
                  <label
                    key={extra}
                    className={`flex items-center gap-1.5 text-xs px-2 py-1 rounded border cursor-pointer transition-colors ${
                      pending
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border text-text-muted hover:bg-surface-2"
                    }`}
                    title={extraTitle}
                  >
                    <input
                      type="checkbox"
                      className="w-3 h-3"
                      checked={pending}
                      onChange={() => togglePendingExtra(extra)}
                    />
                    <span className="font-medium">[{extra}]</span>
                    <span className="opacity-70">not installed</span>
                  </label>
                );
              })}
              {pendingExtras.length > 0 && (
                <button
                  onClick={handleInstallExtras}
                  disabled={extrasActionLoading}
                  className="text-xs px-2.5 py-1 rounded bg-primary text-white hover:opacity-90 disabled:opacity-50"
                >
                  {extrasActionLoading
                    ? "Installing…"
                    : `${translate("Install")} [proxy,${pendingExtras.join(",")}]`}
                </button>
              )}
            </div>
            {extrasActionError && (
              <p className="text-xs text-error mt-1">{extrasActionError}</p>
            )}
            {restartingProxy && (
              <p className="text-xs text-text-muted mt-1">Restarting proxy…</p>
            )}
            {(extrasActionLoading || removingExtra) && installLog && (
              <pre className="mt-2 max-h-32 overflow-auto rounded bg-surface-2 p-2 text-[10px] leading-tight text-text-muted whitespace-pre-wrap">
                {installLog}
              </pre>
            )}
            <p className="text-xs text-text-muted mt-1">
              Installing adds the package; use <code>on</code>/<code>off</code>{" "}
              to activate it (restarts the proxy). Default install is{" "}
              <code>[proxy]</code> only (SmartCrusher for JSON). Adding{" "}
              <code>[code]</code> enables AST compression
              (Python/JS/TS/Go/Rust/Java/C/C++/Perl). Adding <code>[ml]</code>{" "}
              enables the Kompress-v2 HF model for prose/agentic traces but
              adds ~1 GB (torch + huggingface-hub).
            </p>
          </div>
        )}
        <div className="flex items-center justify-between pt-4 border-t border-border gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              Compress LLM output{" "}
              <a
                href="https://github.com/JuliusBrussee/caveman"
                target="_blank"
                rel="noreferrer"
                className="text-xs font-normal text-primary underline hover:opacity-80"
              >
                (Caveman)
              </a>
            </p>
            <p className="text-sm text-text-muted">
              Terse-style system prompt → ~65% fewer output tokens (up to 87%)
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {cavemanEnabled && (
              <div className="flex flex-col items-end gap-1">
                <div className="flex items-center gap-1.5">
                  {visibleCavemanLevels.map((lvl) => (
                    <button
                      key={lvl.id}
                      type="button"
                      aria-pressed={cavemanLevel === lvl.id}
                      onClick={() => handleCavemanLevel(lvl.id)}
                      className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                        cavemanLevel === lvl.id
                          ? "bg-primary/10 text-primary border-primary/40"
                          : "bg-transparent border-border text-text-muted hover:bg-surface-2"
                      }`}
                      title={lvl.desc}
                    >
                      {lvl.label}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-primary">
                  {
                    CAVEMAN_LEVELS.find((lvl) => lvl.id === cavemanLevel)
                      ?.desc
                  }
                </p>
              </div>
            )}
            <Toggle
              checked={cavemanEnabled}
              onChange={() => handleCavemanEnabled(!cavemanEnabled)}
            />
          </div>
        </div>
        <div className="flex items-center justify-between pt-4 mt-4 border-t border-border gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              Lazy senior dev{" "}
              <a
                href="https://github.com/DietrichGebert/ponytail"
                target="_blank"
                rel="noreferrer"
                className="text-xs font-normal text-primary underline hover:opacity-80"
              >
                (Ponytail)
              </a>
            </p>
            <p className="text-sm text-text-muted">
              Bias the model toward minimal code: YAGNI, reuse stdlib,
              deletion over addition
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {ponytailEnabled && (
              <div className="flex flex-col items-end gap-1">
                <div className="flex items-center gap-1.5">
                  {PONYTAIL_LEVELS.map((lvl) => (
                    <button
                      key={lvl.id}
                      type="button"
                      aria-pressed={ponytailLevel === lvl.id}
                      onClick={() => handlePonytailLevel(lvl.id)}
                      className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                        ponytailLevel === lvl.id
                          ? "bg-primary/10 text-primary border-primary/40"
                          : "bg-transparent border-border text-text-muted hover:bg-surface-2"
                      }`}
                      title={lvl.desc}
                    >
                      {lvl.label}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-primary">
                  {
                    PONYTAIL_LEVELS.find((lvl) => lvl.id === ponytailLevel)
                      ?.desc
                  }
                </p>
              </div>
            )}
            <Toggle
              checked={ponytailEnabled}
              onChange={() => handlePonytailEnabled(!ponytailEnabled)}
            />
          </div>
        </div>
        {promptSettings && (
          <CustomPromptPresets settings={promptSettings} onChange={setPromptSettings} />
        )}
        <div className="flex items-center justify-between pt-4 mt-4 border-t border-border gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              REA allow{" "}
              <a
                href="https://github.com/morluto/rea"
                target="_blank"
                rel="noreferrer"
                className="text-xs font-normal text-primary underline hover:opacity-80"
              >
                morluto/rea
              </a>
            </p>
            <p className="text-sm text-text-muted">
              Replaces the built-in security-policy paragraphs with REA
              reverse-engineering guidance and injects it into requests that
              carry none
            </p>
          </div>
          <Toggle
            checked={reaAllowEnabled}
            onChange={() => handleReaAllowEnabled(!reaAllowEnabled)}
          />
        </div>
        <div className="flex items-center justify-between pt-4 mt-4 border-t border-border gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              Antigravity Filter Bypass{" "}
              <a
                href="https://github.com/v1ktorrr0x/antigravity-filter-bypass"
                target="_blank"
                rel="noreferrer"
                className="text-xs font-normal text-primary underline hover:opacity-80"
              >
                v1ktorrr0x/antigravity-filter-bypass
              </a>
            </p>
            <p className="text-sm text-text-muted">
              Detects Gemini/Antigravity false-positive filter interruptions on
              the trailing response line or content_filter finish and retries
              once with the Execution Continuity Directive
            </p>
          </div>
          <Toggle
            checked={antigravityFilterBypassEnabled}
            onChange={() => handleAntigravityFilterBypassEnabled(!antigravityFilterBypassEnabled)}
          />
        </div>
        {/* PXPIPE hidden from UI — experimental, not exposed to users yet */}
        {false && (
        <div className="flex items-center justify-between pt-4 mt-4 border-t border-border gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-3 flex-wrap">
              <p className="font-medium">
                Compress prompts as images{" "}
                <a
                  href="https://github.com/teamchong/pxpipe"
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs font-normal text-primary underline hover:opacity-80"
                >
                  (PXPIPE)
                </a>
              </p>
              <span className={`text-xs px-2 py-0.5 rounded ${pxpipeChipClass}`}>
                {pxpipeStatusLabel}
              </span>
              <button
                type="button"
                onClick={() => setShowPxpipeModal(true)}
                className="text-xs text-primary underline hover:opacity-80"
              >
                {pxpipeStatus.installed ? "Manage" : "Setup"}
              </button>
              <a
                href="/dashboard/pxpipe"
                className="text-xs text-primary underline hover:opacity-80"
              >
                Dashboard
              </a>
            </div>
            <p className="text-sm text-text-muted mt-1">
              Transforms large textual context into optimized images before
              sending to the LLM. Ideal for huge prompts, tool outputs and long
              conversations.
            </p>
          </div>
          <Toggle
            checked={pxpipeEnabled}
            disabled={!pxpipeStatus.installed}
            onChange={() => handlePxpipeEnabled(!pxpipeEnabled)}
          />
        </div>
        )}
        <div className="flex items-center justify-between pt-4 mt-4 border-t border-border gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <p className="font-medium">Clean-Boundary Compaction</p>
            <p className="text-sm text-text-muted">
              Preserves clean tool-call and turn boundaries when compacting long conversation histories
            </p>
          </div>
          <Toggle
            checked={cleanBoundaryCompaction}
            onChange={() => handleCleanBoundaryCompaction(!cleanBoundaryCompaction)}
          />
        </div>
        <div className="flex items-center justify-between pt-4 mt-4 border-t border-border gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <p className="font-medium">Vision Tile &amp; Hash Cache Optimizer</p>
            <p className="text-sm text-text-muted">
              Normalizes image tiles and deduplicates repeated visual payloads across turns
            </p>
          </div>
          <Toggle
            checked={visionTileOptimizerEnabled}
            onChange={() => handleVisionTileOptimizerEnabled(!visionTileOptimizerEnabled)}
          />
        </div>
        <div className="flex items-center justify-between pt-4 mt-4 border-t border-border gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <p className="font-medium">DejaVu Error Fix Hint Injection</p>
            <p className="text-sm text-text-muted">
              Injects previously verified resolution hints when recurring tool or build errors appear
            </p>
          </div>
          <Toggle
            checked={dejaVuHintsEnabled}
            onChange={() => handleDejaVuHintsEnabled(!dejaVuHintsEnabled)}
          />
        </div>
      </Card>

      <Card padding="lg" className="mt-4">
        <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="material-symbols-outlined text-primary text-[20px]">
              auto_graph
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <p className="font-medium text-text-main">
                  Gen 6-7 Cache ROI, Dead-Weight Pruner &amp; Pure Action Cache
                </p>
                {cacheBudgetLoading && (
                  <Badge variant="info" size="sm" dot>
                    Syncing
                  </Badge>
                )}
              </div>
              <p className="text-xs text-text-muted">
                Live net savings, auto-bypassed compression stages, 30-day dead-weight candidates, local dedup hits, and verified pure-action proofs.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon="refresh"
              disabled={cacheBudgetLoading || !!cacheBudgetBusy}
              onClick={loadCacheBudget}
            >
              Refresh
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              icon="restart_alt"
              loading={cacheBudgetBusy === "cacheRoi.reset"}
              disabled={!!cacheBudgetBusy}
              onClick={() => runCacheBudgetAction("cacheRoi.reset", "Cache ROI metrics reset.")}
            >
              Reset Cache ROI
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              icon="cleaning_services"
              loading={cacheBudgetBusy === "dedup.clear"}
              disabled={!!cacheBudgetBusy}
              onClick={() => runCacheBudgetAction("dedup.clear", "Local dedup cache cleared.")}
            >
              Clear Dedup
            </Button>
          </div>
        </div>

        {cacheBudgetNotice && (
          <div
            className={`mb-3 rounded-lg border px-3 py-2 text-xs flex items-center justify-between gap-2 ${
              cacheBudgetNotice.type === "error"
                ? "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400"
                : "border-green-500/30 bg-green-500/10 text-green-600 dark:text-green-400"
            }`}
          >
            <span>{cacheBudgetNotice.text}</span>
            <button
              type="button"
              onClick={() => setCacheBudgetNotice(null)}
              className="text-current opacity-70 hover:opacity-100"
              aria-label="Dismiss notice"
            >
              <span className="material-symbols-outlined text-[14px]">close</span>
            </button>
          </div>
        )}

        {cacheBudgetLoading && !cacheBudgetData ? (
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            {[0, 1, 2, 3, 4].map((slot) => (
              <div
                key={slot}
                className="h-16 rounded-lg border border-border-subtle bg-surface-2/60 animate-pulse"
              />
            ))}
          </div>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
              <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                <div className="text-text-muted">Net Cache ROI</div>
                <div className={`mt-1 text-sm font-semibold font-mono ${cacheNetSavingsUsd < 0 ? "text-red-500" : "text-text-main"}`}>
                  ${Number.isFinite(cacheNetSavingsUsd) ? cacheNetSavingsUsd.toFixed(4) : "0.0000"}
                </div>
              </div>
              <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                <div className="text-text-muted">Bypassed Stages</div>
                <div className="mt-1 text-sm font-semibold text-text-main">
                  {bypassedStages.length}
                </div>
              </div>
              <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                <div className="text-text-muted">30d Dead-Weight</div>
                <div className="mt-1 text-sm font-semibold text-text-main">
                  {deadWeightStages.length}
                </div>
              </div>
              <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                <div className="text-text-muted">Local Dedup Hits</div>
                <div className="mt-1 text-sm font-semibold text-text-main">
                  {Number(localDedupStats?.hits ?? 0).toLocaleString()}
                </div>
              </div>
              <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                <div className="text-text-muted">Pure Action Proofs</div>
                <div className="mt-1 text-sm font-semibold text-text-main">
                  {Number.isFinite(pureActionCacheCount) ? pureActionCacheCount.toLocaleString() : "0"}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
              <div className="rounded-lg border border-border-subtle bg-bg p-3">
                <div className="flex items-center justify-between mb-2">
                  <p className="font-medium text-text-main">Bypassed Compression Stages</p>
                  <Badge variant={bypassedStages.length > 0 ? "warning" : "success"} size="sm">
                    {bypassedStages.length > 0 ? `${bypassedStages.length} bypassed` : "All healthy"}
                  </Badge>
                </div>
                {bypassedStages.length === 0 ? (
                  <p className="text-text-muted">No stages are currently auto-bypassed for negative cache ROI.</p>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {bypassedStages.map((item, idx) => {
                      const label =
                        typeof item === "string"
                          ? item
                          : `${item?.provider || "provider"}:${item?.stage || item?.key || idx}`;
                      return (
                        <Badge key={`${label}-${idx}`} variant="warning" size="sm">
                          {label}
                        </Badge>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-border-subtle bg-bg p-3">
                <div className="flex items-center justify-between mb-2">
                  <p className="font-medium text-text-main">30-Day Dead-Weight Candidates</p>
                  <Badge variant={deadWeightStages.length > 0 ? "warning" : "default"} size="sm">
                    {deadWeightStages.length} candidate{deadWeightStages.length === 1 ? "" : "s"}
                  </Badge>
                </div>
                {deadWeightStages.length === 0 ? (
                  <p className="text-text-muted">No zero-invocation or non-positive ROI stages in the 30-day window.</p>
                ) : (
                  <ul className="space-y-1">
                    {deadWeightStages.slice(0, 6).map((item, idx) => (
                      <li key={`${item?.stage || idx}`} className="flex items-center justify-between gap-2 font-mono">
                        <span className="truncate text-text-main">{item?.stage || String(item)}</span>
                        <span className="shrink-0 text-text-muted">
                          {Number(item?.invocations ?? 0)} runs · ${Number(item?.netSavingsUsd ?? 0).toFixed(4)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
        )}
      </Card>

      <Card padding="lg" className="mt-4">
        <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
          <div>
            <p className="font-medium">Token Autopsy</p>
            <p className="text-xs text-text-muted">
              Prompt token breakdown across recent requests: system rules, MCP schemas, file reads, and shell outputs.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {autopsyReport?.sessions?.length > 0 && (
              <select
                value={autopsySession}
                onChange={(e) => setAutopsySession(e.target.value)}
                aria-label="Filter token autopsy by session"
                className="h-8 rounded border border-border bg-transparent px-2 text-xs"
              >
                <option value="">All sessions</option>
                {autopsyReport.sessions.map((s) => (
                  <option key={s.sessionId} value={s.sessionId}>
                    {s.sessionId} ({s.requests})
                  </option>
                ))}
              </select>
            )}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={autopsyLoading}
              onClick={() => {
                setAutopsyLoading(true);
                loadAutopsyReport(autopsySession);
              }}
            >
              {autopsyLoading ? "Scanning…" : "Refresh"}
            </Button>
          </div>
        </div>

        {!autopsyReport || !(autopsyReport.totals?.autopsySamples > 0) ? (
          <p className="text-xs text-text-muted">
            No autopsy telemetry recorded yet. New proxied requests populate this breakdown automatically.
          </p>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              {[
                { label: "System & Rules", val: autopsyReport.totals?.systemTokens || 0 },
                { label: "MCP Schemas", val: autopsyReport.totals?.mcpSchemaTokens || 0 },
                { label: "File Reads", val: autopsyReport.totals?.fileReadTokens || 0 },
                { label: "Shell Outputs", val: autopsyReport.totals?.commandOutputTokens || 0 },
              ].map((bucket) => {
                const total = Math.max(1, autopsyReport.totals?.totalEstTokens || 1);
                const pct = Math.round((bucket.val / total) * 100);
                return (
                  <div key={bucket.label} className="rounded border border-border p-2.5">
                    <div className="text-text-muted">{bucket.label}</div>
                    <div className="mt-1 text-sm font-semibold">
                      {bucket.val.toLocaleString()} tok <span className="text-xs font-normal text-text-muted">({pct}%)</span>
                    </div>
                  </div>
                );
              })}
            </div>

            {autopsyReport.alerts?.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {autopsyReport.alerts.map((alert, idx) => (
                  <span
                    key={`${alert.type}-${idx}`}
                    className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-[11px] text-amber-600 dark:text-amber-400"
                  >
                    {alert.label}
                  </span>
                ))}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
              <div className="rounded border border-border p-2.5">
                <p className="font-medium mb-1.5">Top Repeated File Reads</p>
                {autopsyReport.repeatedFiles?.length > 0 ? (
                  <ul className="space-y-1">
                    {autopsyReport.repeatedFiles.slice(0, 5).map((item) => (
                      <li key={item.path} className="flex items-center justify-between gap-2 font-mono">
                        <span className="truncate">{item.path}</span>
                        <span className="shrink-0 text-amber-600 dark:text-amber-400">
                          {item.maxReadsInTurn}x · {item.wastedTokens.toLocaleString()} tok
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-text-muted">No repeated file reads detected.</p>
                )}
              </div>

              <div className="rounded border border-border p-2.5">
                <p className="font-medium mb-1.5">Heaviest MCP Tool Schemas</p>
                {autopsyReport.topSchemas?.length > 0 ? (
                  <ul className="space-y-1">
                    {autopsyReport.topSchemas.slice(0, 5).map((item) => (
                      <li key={item.name} className="flex items-center justify-between gap-2 font-mono">
                        <span className="truncate">{item.name}</span>
                        <span className="shrink-0 text-text-muted">
                          {item.maxSchemaTokens.toLocaleString()} tok/req · {item.calls} calls
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-text-muted">No tool schemas detected.</p>
                )}
              </div>
            </div>
          </div>
        )}
      </Card>

      <Modal
        isOpen={showHeadroomInstallModal}
        title={headroomRunning ? "Headroom" : "Setup Headroom"}
        onClose={() => setShowHeadroomInstallModal(false)}
      >
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between text-sm">
            <span>Status</span>
            <span
              className={headroomRunning ? "text-success" : "text-warning"}
            >
              {headroomStatusLabel}
            </span>
          </div>
          {headroomRunning && (
            <a
              href="/api/headroom/proxy/dashboard"
              target="_blank"
              rel="noreferrer"
              className="w-full rounded border border-border px-4 py-2 text-center text-sm hover:bg-surface-2"
            >
              Open Headroom Dashboard
            </a>
          )}
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium">Proxy URL</p>
            <Input
              value={headroomUrl}
              onChange={(e) => setHeadroomUrl(e.target.value)}
              onBlur={handleHeadroomUrlBlur}
              placeholder="http://localhost:8787"
              className="font-mono text-sm"
            />
            <p className="text-xs text-text-muted">
              Use a local proxy for Start/Stop, or an external Docker sidecar
              like http://headroom:8787.
            </p>
          </div>
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium">Timeout (ms)</p>
            <Input
              value={String(headroomTimeoutMs)}
              onChange={(e) => setHeadroomTimeoutMs(e.target.value)}
              onBlur={handleHeadroomTimeoutBlur}
              placeholder="3000"
              className="font-mono text-sm"
            />
            <p className="text-xs text-text-muted">
              Request timeout in milliseconds. Defaults to 3000 ms.
            </p>
          </div>
          {headroomManaged ? (
            <Button
              onClick={handleHeadroomStop}
              variant="ghost"
              fullWidth
              disabled={headroomActionLoading}
            >
              {headroomActionLoading ? "Stopping…" : "Stop Headroom"}
            </Button>
          ) : headroomRunning ? (
            <p className="text-sm text-success">
              Headroom proxy is reachable. You can enable the token saver.
            </p>
          ) : headroomCanStart ? (
            <Button
              onClick={handleHeadroomStart}
              fullWidth
              disabled={headroomActionLoading}
            >
              {headroomActionLoading ? "Starting…" : "Start Headroom"}
            </Button>
          ) : !headroomLocalUrl ? (
            <p className="text-sm text-warning">
              Start Headroom separately at the configured URL, then recheck.
            </p>
          ) : !headroomStatus.python ? (
            <p className="text-sm text-warning">
              Python ≥ 3.10 required for local managed mode. Install Python
              first, or use an external proxy URL.
            </p>
          ) : (
            <div className="flex flex-col gap-1">
              <p className="text-sm font-medium">Install then click Start:</p>
              <div className="flex items-center gap-2">
                <pre className="flex-1 rounded bg-black/5 dark:bg-white/5 p-2 text-xs font-mono overflow-x-auto">
                  {`pip install "headroom-ai[proxy]"`}
                </pre>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    copy(`pip install "headroom-ai[proxy]"`)
                  }
                >
                  {copied ? "Copied" : "Copy"}
                </Button>
              </div>
              <p className="text-sm text-text-muted">
                If pip reports an externally managed Python environment, install with{" "}
                <code>{`pipx install "headroom-ai[proxy]"`}</code>.
              </p>
            </div>
          )}
          {headroomActionError && (
            <p className="text-sm text-warning">{headroomActionError}</p>
          )}
          <div className="flex gap-2">
            <Button
              onClick={() => refreshHeadroomStatus()}
              variant="ghost"
              fullWidth
            >
              Recheck
            </Button>
            <Button
              onClick={() => setShowHeadroomInstallModal(false)}
              fullWidth
            >
              Done
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={false}
        title={pxpipeStatus.installed ? "PXPIPE" : "Setup PXPIPE"}
        onClose={() => setShowPxpipeModal(false)}
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-text-muted">
            Compress prompts using multimodal encoding. Runs in-process — no
            extra server or environment variables required.
          </p>
          <div className="flex items-center justify-between text-sm">
            <span>Status</span>
            <span className={pxpipeHealthy || pxpipeStatus.running ? "text-success" : "text-warning"}>
              {pxpipeStatusLabel}
              {pxpipeStatus.version ? ` · v${pxpipeStatus.version}` : ""}
            </span>
          </div>
          {pxpipeHealth?.checks?.length > 0 && (
            <div className="flex flex-col gap-1 rounded border border-border p-3">
              <p className="text-sm font-medium mb-1">Health check</p>
              {pxpipeHealth.checks.map((check) => (
                <div key={check.id} className="flex items-center justify-between text-xs">
                  <span className={check.ok ? "text-success" : "text-warning"}>
                    {check.ok ? "●" : "○"} {check.label}
                  </span>
                  {check.detail && (
                    <span className="text-text-muted font-mono truncate max-w-[50%]">{check.detail}</span>
                  )}
                </div>
              ))}
              {pxpipeHealth.error && (
                <p className="text-xs text-warning mt-1">{pxpipeHealth.error}</p>
              )}
            </div>
          )}
          {!pxpipeStatus.installed ? (
            <div className="flex flex-col gap-2">
              <p className="text-sm text-warning">PXPIPE is not installed.</p>
              <Button
                onClick={() => pxpipeAction("install")}
                fullWidth
                disabled={pxpipeActionLoading || pxpipeStatus.installing}
              >
                {pxpipeActionLoading || pxpipeStatus.installing ? "Installing…" : "Install"}
              </Button>
              <p className="text-xs text-text-muted">
                Installs the npm package <code className="font-mono">pxpipe-proxy</code> into
                the 9Router data directory. May take a few minutes.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              {pxpipeStatus.running ? (
                <>
                  <Button onClick={() => pxpipeAction("restart")} variant="ghost" disabled={pxpipeActionLoading}>
                    Restart
                  </Button>
                  <Button onClick={() => pxpipeAction("stop")} variant="ghost" disabled={pxpipeActionLoading}>
                    Stop
                  </Button>
                </>
              ) : (
                <Button onClick={() => pxpipeAction("start")} disabled={pxpipeActionLoading}>
                  {pxpipeActionLoading ? "Starting…" : "Start"}
                </Button>
              )}
              <Button onClick={() => pxpipeAction("install")} variant="ghost" disabled={pxpipeActionLoading}>
                Repair
              </Button>
              <a
                href="/dashboard/pxpipe#logs"
                className="col-span-2 rounded border border-border px-4 py-2 text-center text-sm hover:bg-surface-2"
              >
                Open Logs
              </a>
            </div>
          )}
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium">Minimum prompt size (chars)</p>
            <Input
              value={String(pxpipeMinChars)}
              onChange={(e) => setPxpipeMinChars(e.target.value)}
              onBlur={handlePxpipeMinCharsBlur}
              placeholder="25000"
              className="font-mono text-sm"
            />
            <p className="text-xs text-text-muted">
              Requests smaller than this bypass PXPIPE and are sent as-is.
            </p>
          </div>
          {pxpipeActionError && (
            <p className="text-sm text-warning">{pxpipeActionError}</p>
          )}
          <div className="flex gap-2">
            <Button
              onClick={() => refreshPxpipeStatus().then(runPxpipeHealth)}
              variant="ghost"
              fullWidth
            >
              Recheck
            </Button>
            <Button onClick={() => setShowPxpipeModal(false)} fullWidth>
              Done
            </Button>
          </div>
        </div>
      </Modal>

      <ConfirmModal
        isOpen={!!extrasConfirm}
        onClose={() => setExtrasConfirm(null)}
        onConfirm={() => {
          const fn = extrasConfirm?.onConfirm;
          setExtrasConfirm(null);
          fn?.();
        }}
        title={extrasConfirm?.title}
        message={extrasConfirm?.message}
        confirmText={extrasConfirm?.confirmText}
        variant={extrasConfirm?.variant}
      />
    </div>
  );
}
