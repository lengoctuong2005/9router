"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Card, Button, Toggle, Input } from "@/shared/components";

const PERMISSION_MODES = [
  { value: "acceptEdits", label: "Accept Edits (Recommended)" },
  { value: "default", label: "Default" },
  { value: "plan", label: "Plan Only" },
  { value: "dontAsk", label: "Don't Ask" },
  { value: "bypassPermissions", label: "Bypass Permissions" },
];

export default function TelegramPage() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [actionLoading, setActionLoading] = useState("");
  const [statusMsg, setStatusMsg] = useState({ type: "", text: "" });
  const hasHydratedRef = useRef(false);
  const chatIdsDirtyRef = useRef(false);
  const pollErrorActiveRef = useRef(false);

  const [form, setForm] = useState({
    enabled: false,
    botToken: "",
    allowedChatIdsText: "",
    workDir: "",
    claudeEnabled: true,
    claudeModel: "",
    claudePermissionMode: "acceptEdits",
    terminalEnabled: false,
  });

  const [configMeta, setConfigMeta] = useState({
    configured: false,
    maskedToken: "",
    tokenSource: "none",
    allowedChatIds: [],
    claudeEnabled: true,
    terminalEnabled: false,
  });
  const [runtime, setRuntime] = useState(null);

  const syncMeta = useCallback((config, nextRuntime) => {
    if (config) {
      setConfigMeta({
        configured: Boolean(config.configured),
        maskedToken: config.maskedToken || "",
        tokenSource: config.tokenSource || "none",
        allowedChatIds: config.allowedChatIds || [],
        claudeEnabled: config.claudeEnabled !== false,
        terminalEnabled: config.terminalEnabled === true,
      });
    }
    setRuntime(nextRuntime || null);
  }, []);

  const applyPayload = useCallback((data) => {
    if (!data?.config) return;
    syncMeta(data.config, data.runtime);
    hasHydratedRef.current = true;
    chatIdsDirtyRef.current = false;
    setForm((prev) => ({
      ...prev,
      enabled: Boolean(data.config.enabled),
      allowedChatIdsText: (data.config.allowedChatIds || []).join(", "),
      workDir: data.config.workDir || "",
      claudeEnabled: data.config.claudeEnabled !== false,
      claudeModel: data.config.claudeModel || "",
      claudePermissionMode: data.config.claudePermissionMode || "acceptEdits",
      terminalEnabled: data.config.terminalEnabled === true,
    }));
  }, [syncMeta]);

  const fetchStatus = useCallback(async (forceHydrate = false) => {
    try {
      const res = await fetch("/api/telegram", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (forceHydrate || !hasHydratedRef.current) {
        applyPayload(data);
      } else {
        syncMeta(data.config, data.runtime);
        if (!chatIdsDirtyRef.current && data.config) {
          setForm((prev) => ({
            ...prev,
            allowedChatIdsText: (data.config.allowedChatIds || []).join(", "),
          }));
        }
      }
      if (pollErrorActiveRef.current) {
        pollErrorActiveRef.current = false;
        setStatusMsg({ type: "", text: "" });
      }
    } catch (err) {
      if (forceHydrate || !hasHydratedRef.current) {
        pollErrorActiveRef.current = true;
        setStatusMsg({ type: "error", text: err?.message || "Failed to load Telegram status" });
      }
    } finally {
      setLoading(false);
    }
  }, [applyPayload, syncMeta]);

  useEffect(() => {
    const initTimer = setTimeout(() => {
      fetchStatus(true);
    }, 0);
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      fetchStatus(false);
    }, 10000);
    const onVisibleOrFocus = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      fetchStatus(false);
    };
    window.addEventListener("focus", onVisibleOrFocus);
    document.addEventListener("visibilitychange", onVisibleOrFocus);
    return () => {
      clearTimeout(initTimer);
      clearInterval(timer);
      window.removeEventListener("focus", onVisibleOrFocus);
      document.removeEventListener("visibilitychange", onVisibleOrFocus);
    };
  }, [fetchStatus]);

  const busy = saving || Boolean(actionLoading);

  const runAction = async (action, extra = {}) => {
    setActionLoading(action);
    setStatusMsg({ type: "", text: "" });
    pollErrorActiveRef.current = false;
    try {
      const res = await fetch("/api/telegram", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...extra }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      if (data.config) {
        if (action === "save" || action === "removeChatId" || !hasHydratedRef.current) {
          applyPayload(data);
        } else {
          syncMeta(data.config, data.runtime);
          if (action === "start" || action === "stop" || action === "restart") {
            setForm((prev) => ({ ...prev, enabled: Boolean(data.config.enabled) }));
          }
          if (!chatIdsDirtyRef.current) {
            setForm((prev) => ({
              ...prev,
              allowedChatIdsText: (data.config.allowedChatIds || []).join(", "),
            }));
          }
        }
      } else if (data.runtime !== undefined) {
        setRuntime(data.runtime);
      }
      if ((action === "start" && extra.botToken) || (action === "save" && extra.clearToken)) {
        setForm((prev) => ({ ...prev, botToken: "" }));
      }
      if (action === "testToken" && data.bot) {
        setStatusMsg({ type: "success", text: `Token valid: @${data.bot.username}` });
      } else if (action === "generatePairCode" && data.pairing) {
        setStatusMsg({ type: "success", text: `Pairing code: ${data.pairing.code}` });
      } else {
        setStatusMsg({ type: "success", text: `Action "${action}" completed` });
      }
    } catch (err) {
      setStatusMsg({ type: "error", text: err?.message || "Operation failed" });
    } finally {
      setActionLoading("");
    }
  };

  const handleSave = async (e) => {
    e.preventDefault();
    setSaving(true);
    setStatusMsg({ type: "", text: "" });
    pollErrorActiveRef.current = false;
    try {
      const res = await fetch("/api/telegram", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save",
          enabled: form.enabled,
          ...(form.botToken.trim() ? { botToken: form.botToken.trim() } : {}),
          allowedChatIds: form.allowedChatIdsText,
          workDir: form.workDir,
          claudeEnabled: form.claudeEnabled,
          claudeModel: form.claudeModel,
          claudePermissionMode: form.claudePermissionMode,
          terminalEnabled: form.terminalEnabled,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to save Telegram settings");
      applyPayload(data);
      setForm((prev) => ({ ...prev, botToken: "" }));
      setStatusMsg({ type: "success", text: "Telegram settings saved" });
    } catch (err) {
      setStatusMsg({ type: "error", text: err?.message || "Save failed" });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex flex-col gap-6 max-w-4xl animate-pulse" aria-busy="true">
        <div className="h-12 rounded-lg bg-surface-2" />
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="h-24 rounded-lg bg-surface-2" />
          <div className="h-24 rounded-lg bg-surface-2" />
          <div className="h-24 rounded-lg bg-surface-2" />
        </div>
        <div className="h-80 rounded-lg bg-surface-2" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6 max-w-4xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-text-main">Telegram Control Bot</h1>
          <p className="text-sm text-text-muted">
            Monitor usage, request details, and quotas, plus run per-chat Claude sessions and interactive terminals via Telegram.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {runtime?.running ? (
            <Button
              variant="outline"
              onClick={() => runAction("stop")}
              disabled={busy}
            >
              Stop Bot
            </Button>
          ) : (
            <Button
              onClick={() => runAction("start", form.botToken.trim() ? { botToken: form.botToken.trim() } : {})}
              disabled={busy || (!configMeta.configured && !form.botToken.trim())}
            >
              Start Bot
            </Button>
          )}
          <Button
            variant="ghost"
            onClick={() => runAction("restart")}
            disabled={busy || !configMeta.configured}
          >
            Restart
          </Button>
        </div>
      </div>

      {statusMsg.text && (
        <div
          className={`px-4 py-2.5 rounded-lg text-sm border ${
            statusMsg.type === "error"
              ? "bg-red-500/10 border-red-500/30 text-red-500"
              : "bg-emerald-500/10 border-emerald-500/30 text-emerald-500"
          }`}
        >
          {statusMsg.text}
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card padding="md">
          <div className="text-xs uppercase tracking-wider text-text-muted mb-1">Bot Listener</div>
          <div className="text-sm font-semibold text-text-main">
            {runtime?.running ? `Online (@${runtime.botInfo?.username || "bot"})` : "Offline"}
          </div>
          {runtime?.lastError && (
            <div className="text-xs text-red-500 mt-1 break-words">{runtime.lastError}</div>
          )}
        </Card>

        <Card padding="md">
          <div className="flex items-center justify-between gap-2 mb-1">
            <span className="text-xs uppercase tracking-wider text-text-muted">Always-On Claude</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => runAction("stopClaude")}
                disabled={busy || !runtime?.claude?.running}
                className="text-xs text-red-500 hover:underline cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Stop
              </button>
              <button
                type="button"
                onClick={() => runAction("restartClaude")}
                disabled={busy || !runtime?.running || !configMeta.claudeEnabled}
                className="text-xs text-primary hover:underline cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Restart
              </button>
            </div>
          </div>
          <div className="text-sm font-semibold text-text-main">
            {runtime?.claude?.running ? `Running (${runtime.claude.activeChats || 1} active, PID ${runtime.claude.pid})` : "Standby"}
          </div>
          <div className="text-xs text-text-muted mt-1">
            Turns: {runtime?.claude?.turnCount || 0} {runtime?.claude?.busy ? "• Thinking" : ""}
          </div>
          {runtime?.claude?.lastError && (
            <div className="text-xs text-red-500 mt-1 break-words">{runtime.claude.lastError}</div>
          )}
        </Card>

        <Card padding="md">
          <div className="flex items-center justify-between gap-2 mb-1">
            <span className="text-xs uppercase tracking-wider text-text-muted">Persistent Terminal</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => runAction("stopTerminal")}
                disabled={busy || !runtime?.terminal?.running}
                className="text-xs text-red-500 hover:underline cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Stop
              </button>
              <button
                type="button"
                onClick={() => runAction("restartTerminal")}
                disabled={busy || !runtime?.running || !configMeta.terminalEnabled}
                className="text-xs text-primary hover:underline cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Restart
              </button>
            </div>
          </div>
          <div className="text-sm font-semibold text-text-main">
            {runtime?.terminal?.running
              ? `Running (${runtime.terminal.activeChats || 1} active, ${runtime.terminal.mode.toUpperCase()} PID ${runtime.terminal.pid})`
              : "Standby"}
          </div>
          <div className="text-xs text-text-muted mt-1 truncate" title={runtime?.terminal?.workDir || ""}>
            {runtime?.terminal?.workDir || form.workDir}
          </div>
        </Card>
      </div>

      <Card padding="lg">
        <form onSubmit={handleSave} className="flex flex-col gap-5">
          <Toggle
            checked={form.enabled}
            onChange={(val) => setForm((prev) => ({ ...prev, enabled: val }))}
            label="Enable Telegram Bot on Startup"
            description="Automatically start the Telegram bot listener when 9Router launches."
          />

          <div className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
            <div className="md:col-span-2">
              <Input
                id="telegram-bot-token"
                type="password"
                label="Telegram Bot Token"
                placeholder={configMeta.configured ? `Saved (${configMeta.maskedToken})` : "123456789:ABC..."}
                value={form.botToken}
                onChange={(e) => setForm((prev) => ({ ...prev, botToken: e.target.value }))}
                hint={configMeta.tokenSource === "env" ? "Loaded from TELEGRAM_BOT_TOKEN env" : "Leave blank to keep existing saved token"}
              />
            </div>
            <Button
              type="button"
              variant="outline"
              onClick={() => runAction("testToken", { botToken: form.botToken })}
              disabled={busy}
            >
              Test Token
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => runAction("save", { clearToken: true })}
              disabled={busy || configMeta.tokenSource !== "db"}
            >
              Clear Token
            </Button>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="allowed-chats" className="text-sm font-medium text-text-main">
                Allowed Private Chat IDs
              </label>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => runAction("generatePairCode")}
                disabled={busy}
              >
                Generate 1-Time Pair Code
              </Button>
            </div>
            <Input
              id="allowed-chats"
              placeholder="e.g. 123456789, 987654321"
              value={form.allowedChatIdsText}
              onChange={(e) => {
                chatIdsDirtyRef.current = true;
                setForm((prev) => ({ ...prev, allowedChatIdsText: e.target.value }));
              }}
              hint="Fail-closed: only listed private 1-on-1 Telegram chats can run commands, or pair with /pair <CODE>."
            />
            {runtime?.activePairing && (
              <div className="p-3 rounded-lg bg-primary/10 border border-primary/20 text-sm text-text-main flex items-center justify-between">
                <span>
                  Send in private Telegram chat: <code className="font-mono font-semibold">/pair {runtime.activePairing.code}</code>
                </span>
                <span className="text-xs text-text-muted">Expires in 10m</span>
              </div>
            )}
            {configMeta.allowedChatIds.length > 0 && (
              <div className="flex flex-wrap gap-2 pt-1">
                {configMeta.allowedChatIds.map((id) => (
                  <span
                    key={id}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-surface-2 text-xs font-mono text-text-main"
                  >
                    {id}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => runAction("removeChatId", { chatId: id })}
                      className="text-text-muted hover:text-red-500 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                      aria-label={`Remove ${id}`}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <Input
            id="telegram-workdir"
            label="Shared Workspace Directory (Claude & Terminal)"
            placeholder="/path/to/workspace"
            value={form.workDir}
            onChange={(e) => setForm((prev) => ({ ...prev, workDir: e.target.value }))}
          />

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-border-subtle">
            <div className="flex flex-col gap-3">
              <Toggle
                checked={form.claudeEnabled}
                onChange={(val) => setForm((prev) => ({ ...prev, claudeEnabled: val }))}
                label="Always-On Claude Bridge"
                description="Keep a per-chat persistent Claude CLI session open for /claude and /c."
              />
              <Input
                id="claude-model"
                label="Claude Model Override"
                placeholder="Default CLI model (e.g. sonnet, opus)"
                value={form.claudeModel}
                onChange={(e) => setForm((prev) => ({ ...prev, claudeModel: e.target.value }))}
              />
              <div className="flex flex-col gap-1.5">
                <label htmlFor="claude-perm-mode" className="text-sm font-medium text-text-main">
                  Claude Permission Mode
                </label>
                <select
                  id="claude-perm-mode"
                  value={form.claudePermissionMode}
                  onChange={(e) => setForm((prev) => ({ ...prev, claudePermissionMode: e.target.value }))}
                  className="h-10 px-3 rounded-[10px] bg-surface-2 text-sm text-text-main border border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                >
                  {PERMISSION_MODES.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex flex-col gap-3">
              <Toggle
                checked={form.terminalEnabled}
                onChange={(val) => setForm((prev) => ({ ...prev, terminalEnabled: val }))}
                label="Interactive Terminal PTY"
                description="Keep a per-chat persistent shell session open for /term and /sh."
              />
              <div className="p-3 rounded-lg bg-surface-2 text-xs text-text-muted leading-relaxed">
                <div className="font-semibold text-text-main mb-1">Telegram Commands (Menu at left of chat bar)</div>
                <div><code>/usage</code>, <code>/details</code>, <code>/quota</code>, <code>/req</code>, <code>/logs</code>, <code>/status</code></div>
                <div><code>/claude</code>, <code>/c &lt;prompt&gt;</code>, <code>/claude_stop</code>, <code>/claude_kill</code>, <code>/claude_reset</code></div>
                <div><code>/term</code>, <code>/sh &lt;cmd&gt;</code>, <code>/ctrlc</code>, <code>/term_stop</code>, <code>/term_reset</code></div>
              </div>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="submit" disabled={busy}>
              {saving ? "Saving..." : "Save Configuration"}
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
