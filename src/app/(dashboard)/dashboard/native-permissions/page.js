"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Badge, Button, Card } from "@/shared/components";
import { cn } from "@/shared/utils/cn";

const ENDPOINT = "/api/native-permissions";
const CLAUDE_MODES = ["default", "acceptEdits", "plan", "bypassPermissions"];
const HERMES_APPROVAL_MODES = ["off", "manual", "smart"];

function normalizePayload(payload) {
  if (!payload || typeof payload !== "object" || !payload.claude || !payload.hermes || !payload.router) {
    return null;
  }

  const files = Array.isArray(payload.filePermissions)
    ? payload.filePermissions
    : Array.isArray(payload.files)
      ? payload.files
      : [];
  const mcpClients = Array.isArray(payload.mcpClients) ? payload.mcpClients : [];
  const denyPresets = Array.isArray(payload.claude.denyPresets) ? payload.claude.denyPresets : [];
  const rawSummary = payload.summary && typeof payload.summary === "object" ? payload.summary : {};

  const localAllow = Array.isArray(payload.claude.local?.allow)
    ? payload.claude.local.allow
    : Array.isArray(payload.claude.localAllow)
      ? payload.claude.localAllow
      : [];
  const localDeny = Array.isArray(payload.claude.local?.deny)
    ? payload.claude.local.deny
    : Array.isArray(payload.claude.localDeny)
      ? payload.claude.localDeny
      : [];

  const hermesApprovalsMode =
    typeof payload.hermes.approvals?.mode === "string"
      ? payload.hermes.approvals.mode
      : typeof payload.hermes.approvalsMode === "string"
        ? payload.hermes.approvalsMode
        : "off";
  const hermesDestructiveConfirm =
    typeof payload.hermes.approvals?.destructive_slash_confirm === "boolean"
      ? payload.hermes.approvals.destructive_slash_confirm
      : Boolean(payload.hermes.destructiveSlashConfirm);
  const hermesHardStop =
    typeof payload.hermes.tool_loop_guardrails?.hard_stop_enabled === "boolean"
      ? payload.hermes.tool_loop_guardrails.hard_stop_enabled
      : Boolean(payload.hermes.hardStopEnabled);
  const hermesRedactSecrets =
    typeof payload.hermes.security?.redact_secrets === "boolean"
      ? payload.hermes.security.redact_secrets
      : Boolean(payload.hermes.redactSecrets);
  const hermesProtectedInstructions =
    typeof payload.hermes.security?.protected_instruction_files === "boolean"
      ? payload.hermes.security.protected_instruction_files
      : Boolean(payload.hermes.protectedInstructionFiles);

  const rawStack = payload.stackHealth && typeof payload.stackHealth === "object" ? payload.stackHealth : null;
  const stackHealth = rawStack
    ? {
        router: rawStack.router && typeof rawStack.router === "object" ? rawStack.router : null,
        bridge: rawStack.bridge && typeof rawStack.bridge === "object" ? rawStack.bridge : null,
        contextforge: rawStack.contextforge && typeof rawStack.contextforge === "object" ? rawStack.contextforge : null,
      }
    : null;

  return {
    claude: {
      exists: Boolean(payload.claude.exists),
      defaultMode: typeof payload.claude.defaultMode === "string" ? payload.claude.defaultMode : "default",
      skipDangerousModePermissionPrompt: Boolean(payload.claude.skipDangerousModePermissionPrompt),
      allow: Array.isArray(payload.claude.allow) ? payload.claude.allow : [],
      deny: Array.isArray(payload.claude.deny) ? payload.claude.deny : [],
      localAllow,
      localDeny,
      denyPresets,
    },
    hermes: {
      exists: Boolean(payload.hermes.exists),
      approvalsMode: hermesApprovalsMode,
      destructiveSlashConfirm: hermesDestructiveConfirm,
      hardStopEnabled: hermesHardStop,
      redactSecrets: hermesRedactSecrets,
      protectedInstructionFiles: hermesProtectedInstructions,
    },
    gemini: {
      exists: Boolean(payload.gemini?.exists),
      authType:
        typeof payload.gemini?.securityAuthType === "string"
          ? payload.gemini.securityAuthType
          : typeof payload.gemini?.authType === "string"
            ? payload.gemini.authType
            : "",
    },
    router: {
      requireLogin: Boolean(payload.router.requireLogin),
      tunnelDashboardAccess: Boolean(payload.router.tunnelDashboardAccess),
      tunnelEnabled: Boolean(payload.router.tunnelEnabled),
      tailscaleEnabled: Boolean(payload.router.tailscaleEnabled),
    },
    files,
    mcpClients,
    stackHealth,
    jitLeases: Array.isArray(payload.jitLeases) ? payload.jitLeases : [],
    summary: {
      looseFiles: typeof rawSummary.looseFiles === "number" ? rawSummary.looseFiles : files.filter((f) => f.exists && !f.ok).length,
      syncedClients: typeof rawSummary.syncedClients === "number" ? rawSummary.syncedClients : mcpClients.filter((c) => c.exists && c.synced).length,
      existingClients: typeof rawSummary.existingClients === "number" ? rawSummary.existingClients : mcpClients.filter((c) => c.exists).length,
      activeDenyPresets: typeof rawSummary.activeDenyPresets === "number" ? rawSummary.activeDenyPresets : denyPresets.filter((p) => p.enabled).length,
      totalDenyPresets: typeof rawSummary.totalDenyPresets === "number" ? rawSummary.totalDenyPresets : denyPresets.length,
    },
  };
}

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

export default function NativePermissionsPage() {
  const [data, setData] = useState(null);
  const [status, setStatus] = useState("loading");
  const [errorMessage, setErrorMessage] = useState("");
  const [pendingTarget, setPendingTarget] = useState(null);
  const [jitSessionId, setJitSessionId] = useState("session-main");
  const [jitScope, setJitScope] = useState("shell");
  const [jitTarget, setJitTarget] = useState("");
  const [jitTtlMinutes, setJitTtlMinutes] = useState(15);
  const [jitMaxUses, setJitMaxUses] = useState(3);
  const [jitReason, setJitReason] = useState("");
  const [dryRunCommand, setDryRunCommand] = useState("");
  const [dryRunPath, setDryRunPath] = useState("");
  const [dryRunSessionId, setDryRunSessionId] = useState("");
  const [dryRunResult, setDryRunResult] = useState(null);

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

    const apiError = typeof errBody?.error === "string" && errBody.error.trim() ? errBody.error.trim() : "";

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

  const loadPermissions = useCallback(async () => {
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
        await applyErrorResponse(res, `Failed to load permissions (HTTP ${res.status}).`, seq);
        return null;
      }

      const raw = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== requestSeqRef.current) return null;

      const normalized = normalizePayload(raw);
      if (!normalized) {
        setStatus("failed");
        setErrorMessage("Failed to parse permissions response.");
        return null;
      }

      setData(normalized);
      if (raw?.dryRunResult) {
        setDryRunResult(raw.dryRunResult);
      }
      setStatus("ready");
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

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => active && loadPermissions());
    return () => {
      active = false;
    };
  }, [loadPermissions]);

  useEffect(() => {
    const handleOffline = () => {
      if (pendingRef.current || !mountedRef.current) return;
      setStatus("offline");
      setErrorMessage("Network connection lost. Waiting to reconnect.");
    };
    const handleOnline = () => {
      if (pendingRef.current || !mountedRef.current) return;
      loadPermissions();
    };
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, [loadPermissions]);

  const sendAction = async (targetKey, payload, errorLabel) => {
    if (pendingRef.current) return;

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setStatus("offline");
      setErrorMessage("Cannot update permissions while offline.");
      return;
    }

    pendingRef.current = true;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setPendingTarget(targetKey);
    setErrorMessage("");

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

      const normalized = normalizePayload(raw);
      if (!normalized) {
        setStatus("failed");
        setErrorMessage("Server returned an invalid permissions payload.");
        return;
      }

      setData(normalized);
      if (raw?.dryRunResult) {
        setDryRunResult(raw.dryRunResult);
      }
      setStatus("ready");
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

  const isGlobalBusy = pendingTarget !== null || status === "loading";
  const existingFiles = data ? data.files.filter((file) => file.exists) : [];

  return (
    <div className="max-w-4xl mx-auto space-y-4">
      <Card padding="md">
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-3 min-w-0">
            <div className="size-10 rounded-[10px] bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[20px]">shield_lock</span>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg font-semibold text-text-main">Permissions & Security</h2>
                {data && (
                  <>
                    <Badge variant="default" size="sm">
                      {data.summary.syncedClients} / {data.summary.existingClients} MCP synced
                    </Badge>
                    <Badge variant="default" size="sm">
                      {data.summary.activeDenyPresets} / {data.summary.totalDenyPresets} guardrails
                    </Badge>
                    {data.summary.looseFiles === 0 ? (
                      <Badge variant="success" size="sm" icon="verified_user">
                        Files locked
                      </Badge>
                    ) : (
                      <Badge variant="warning" size="sm" icon="warning">
                        {data.summary.looseFiles} loose {data.summary.looseFiles === 1 ? "file" : "files"}
                      </Badge>
                    )}
                  </>
                )}
              </div>
              <p className="text-xs text-text-muted mt-0.5">
                Manage agent permission policies, MCP hub client sync, and host secret file modes.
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
            onClick={loadPermissions}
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
            <span>Loading permissions and host security state...</span>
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
              onClick={loadPermissions}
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
                  {errorMessage || "Authentication is required to manage permissions."}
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
                onClick={loadPermissions}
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
                  {errorMessage || "Failed to communicate with /api/native-permissions."}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon="refresh"
              disabled={pendingTarget !== null}
              onClick={loadPermissions}
            >
              Retry
            </Button>
          </div>
        </Card>
      )}

      {data && status !== "unauthorized" && (
        <>
          {data.stackHealth && (
            <Card padding="md">
              <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
                <div className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-[18px] text-primary">monitor_heart</span>
                  <h3 className="text-sm font-semibold text-text-main">Stack Health</h3>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon="memory"
                    loading={pendingTarget === "ops:reapMcpChildren"}
                    disabled={isGlobalBusy}
                    onClick={() =>
                      sendAction(
                        "ops:reapMcpChildren",
                        { action: "ops.reapMcpChildren" },
                        "MCP child process reap"
                      )
                    }
                  >
                    Free MCP RAM
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon="restart_alt"
                    loading={pendingTarget === "ops:restartMcpBridge"}
                    disabled={isGlobalBusy}
                    onClick={() =>
                      sendAction(
                        "ops:restartMcpBridge",
                        { action: "ops.restartMcpBridge" },
                        "MCP bridge restart"
                      )
                    }
                  >
                    Restart Bridge
                  </Button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {[
                  {
                    id: "router",
                    label: "9Router",
                    probe: data.stackHealth.router,
                    detail:
                      typeof data.stackHealth.router?.uptimeSec === "number"
                        ? `${data.stackHealth.router.uptimeSec}s up`
                        : "n/a",
                  },
                  {
                    id: "bridge",
                    label: "MCP Stdio Bridge",
                    probe: data.stackHealth.bridge,
                    detail:
                      typeof data.stackHealth.bridge?.latencyMs === "number"
                        ? `${data.stackHealth.bridge.latencyMs}ms${typeof data.stackHealth.bridge.activeCount === "number" ? ` · ${data.stackHealth.bridge.activeCount} procs (${data.stackHealth.bridge.totalChildRssMb ?? 0} MB)` : ""}`
                        : "n/a",
                  },
                  {
                    id: "contextforge",
                    label: "ContextForge",
                    probe: data.stackHealth.contextforge,
                    detail:
                      typeof data.stackHealth.contextforge?.latencyMs === "number"
                        ? `${data.stackHealth.contextforge.latencyMs}ms`
                        : "n/a",
                  },
                ].map((tile) => (
                  <div
                    key={tile.id}
                    className="flex items-center justify-between gap-2 rounded-[8px] border border-border-subtle px-3 py-2"
                  >
                    <div className="min-w-0">
                      <span className="text-xs font-medium text-text-main block truncate">
                        {tile.label}
                      </span>
                      <span className="text-[11px] font-mono text-text-muted">{tile.detail}</span>
                    </div>
                    <Badge variant={tile.probe?.ok ? "success" : "error"} size="sm" dot>
                      {tile.probe?.status || "unknown"}
                    </Badge>
                  </div>
                ))}
              </div>
            </Card>
          )}

          <Card padding="none">
            <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-primary">policy</span>
                <h3 className="text-sm font-semibold text-text-main">Agent Permissions</h3>
              </div>
              <Badge variant="default" size="sm">
                {data.claude.allow.length} allow rules
              </Badge>
            </div>

            <div className="divide-y divide-border-subtle">
              <div className="p-4 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-text-main">Claude Code</span>
                      {!data.claude.exists && (
                        <Badge variant="default" size="sm">Not configured</Badge>
                      )}
                    </div>
                    <p className="text-xs text-text-muted mt-0.5">
                      Default permission mode and destructive command deny presets.
                    </p>
                  </div>

                  <div
                    role="group"
                    aria-label="Claude Code default mode"
                    className="inline-flex items-center rounded-[8px] border border-border bg-surface p-0.5 flex-wrap"
                  >
                    {CLAUDE_MODES.map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        disabled={isGlobalBusy}
                        onClick={() =>
                          sendAction(
                            `claude.mode:${mode}`,
                            { action: "claude.setMode", defaultMode: mode },
                            `Claude mode ${mode}`
                          )
                        }
                        className={cn(
                          "px-2.5 py-1 text-xs font-medium rounded-[6px] transition-colors cursor-pointer",
                          data.claude.defaultMode === mode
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

                {data.claude.denyPresets.length > 0 && (
                  <div
                    className="rounded-[8px] border border-border-subtle divide-y divide-border-subtle"
                    role="list"
                    aria-label="Safety Deny Presets"
                  >
                    {data.claude.denyPresets.map((preset) => (
                      <div
                        key={preset.id}
                        role="listitem"
                        className="flex items-center justify-between gap-4 px-3 py-2.5 hover:bg-surface-2/40 transition-colors"
                      >
                        <div className="min-w-0">
                          <span
                            id={`deny-preset-${preset.id}`}
                            className="text-xs font-medium text-text-main block"
                          >
                            {preset.label}
                          </span>
                          <code className="text-[11px] font-mono text-text-muted truncate block">
                            {preset.rule}
                          </code>
                        </div>
                        <SwitchControl
                          checked={preset.enabled}
                          disabled={isGlobalBusy}
                          busy={pendingTarget === `preset:${preset.id}`}
                          labelId={`deny-preset-${preset.id}`}
                          onToggle={() =>
                            sendAction(
                              `preset:${preset.id}`,
                              {
                                action: "claude.toggleDenyPreset",
                                presetId: preset.id,
                                enabled: !preset.enabled,
                              },
                              preset.label
                            )
                          }
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="p-4 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-text-main">Hermes</span>
                      {!data.hermes.exists && (
                        <Badge variant="default" size="sm">Not configured</Badge>
                      )}
                    </div>
                    <p className="text-xs text-text-muted mt-0.5">
                      Approval policy and runtime safety guardrails.
                    </p>
                  </div>

                  <div
                    role="group"
                    aria-label="Hermes approvals mode"
                    className="inline-flex items-center rounded-[8px] border border-border bg-surface p-0.5"
                  >
                    {HERMES_APPROVAL_MODES.map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        disabled={isGlobalBusy}
                        onClick={() =>
                          sendAction(
                            `hermes.approvals:${mode}`,
                            { action: "hermes.setPolicy", field: "approvals.mode", value: mode },
                            `Hermes approvals mode ${mode}`
                          )
                        }
                        className={cn(
                          "px-2.5 py-1 text-xs font-medium rounded-[6px] transition-colors cursor-pointer",
                          data.hermes.approvalsMode === mode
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

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {[
                    {
                      field: "approvals.destructive_slash_confirm",
                      label: "Destructive slash confirm",
                      checked: data.hermes.destructiveSlashConfirm,
                    },
                    {
                      field: "tool_loop_guardrails.hard_stop_enabled",
                      label: "Hard stop enabled",
                      checked: data.hermes.hardStopEnabled,
                    },
                    {
                      field: "security.redact_secrets",
                      label: "Redact secrets",
                      checked: data.hermes.redactSecrets,
                    },
                  ].map((item) => (
                    <div
                      key={item.field}
                      className="flex items-center justify-between gap-3 rounded-[8px] border border-border-subtle px-3 py-2"
                    >
                      <span id={`hermes-${item.field}`} className="text-xs font-medium text-text-main">
                        {item.label}
                      </span>
                      <SwitchControl
                        checked={item.checked}
                        disabled={isGlobalBusy}
                        busy={pendingTarget === `hermes:${item.field}`}
                        labelId={`hermes-${item.field}`}
                        onToggle={() =>
                          sendAction(
                            `hermes:${item.field}`,
                            { action: "hermes.setPolicy", field: item.field, value: !item.checked },
                            item.label
                          )
                        }
                      />
                    </div>
                  ))}
                </div>
              </div>

              <div className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <span className="text-sm font-semibold text-text-main block">9Router Exposure</span>
                  <div className="flex items-center gap-2 flex-wrap">
                    <Badge variant={data.router.requireLogin ? "success" : "warning"} size="sm">
                      {data.router.requireLogin ? "Login required" : "Login disabled"}
                    </Badge>
                    <Badge variant={data.router.tunnelEnabled ? "warning" : "default"} size="sm">
                      {data.router.tunnelEnabled ? "Tunnel active" : "Tunnel off"}
                    </Badge>
                    <Badge variant={data.router.tailscaleEnabled ? "default" : "default"} size="sm">
                      {data.router.tailscaleEnabled ? "Tailscale on" : "Tailscale off"}
                    </Badge>
                  </div>
                </div>

                <div className="flex items-center gap-3">
                  <span id="router-tunnel-dashboard" className="text-xs font-medium text-text-main">
                    Tunnel dashboard access
                  </span>
                  <SwitchControl
                    checked={data.router.tunnelDashboardAccess}
                    disabled={isGlobalBusy}
                    busy={pendingTarget === "router:tunnelDashboardAccess"}
                    labelId="router-tunnel-dashboard"
                    onToggle={() =>
                      sendAction(
                        "router:tunnelDashboardAccess",
                        {
                          action: "router.setTunnelDashboardAccess",
                          enabled: !data.router.tunnelDashboardAccess,
                        },
                        "tunnel dashboard access"
                      )
                    }
                  />
                </div>
              </div>
            </div>
          </Card>

          <Card padding="none">
            <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-primary">hub</span>
                <h3 className="text-sm font-semibold text-text-main">MCP Hub Client Sync</h3>
              </div>
              <Badge variant="default" size="sm">
                {data.summary.syncedClients} / {data.summary.existingClients} synced
              </Badge>
            </div>

            <div className="divide-y divide-border-subtle" role="list" aria-label="MCP Hub Clients">
              {data.mcpClients.map((client) => (
                <div
                  key={client.id}
                  role="listitem"
                  className="flex items-center justify-between gap-4 px-4 py-3 hover:bg-surface-2/40 transition-colors"
                >
                  <div className="min-w-0">
                    <span className="text-sm font-medium text-text-main block">
                      {client.label}
                    </span>
                    {client.legacyNames?.length > 0 && (
                      <p className="text-xs font-mono text-text-muted mt-0.5 truncate">
                        Legacy: {client.legacyNames.join(", ")}
                      </p>
                    )}
                  </div>

                  {!client.exists ? (
                    <Badge variant="default" size="sm">Not detected</Badge>
                  ) : client.synced ? (
                    <Badge variant="success" size="sm">Synced (9router-mcp)</Badge>
                  ) : (
                    <Badge variant="warning" size="sm">
                      {client.legacyCount} legacy {client.legacyCount === 1 ? "MCP" : "MCPs"}
                    </Badge>
                  )}
                </div>
              ))}
            </div>
          </Card>

          <Card padding="none">
            <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-primary">lock</span>
                <h3 className="text-sm font-semibold text-text-main">Host Secret File Permissions</h3>
              </div>

              {data.summary.looseFiles > 0 && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  icon="verified_user"
                  loading={pendingTarget === "files:harden"}
                  disabled={isGlobalBusy}
                  onClick={() =>
                    sendAction(
                      "files:harden",
                      { action: "files.hardenPermissions" },
                      "file permissions"
                    )
                  }
                >
                  Harden all (0600/0700)
                </Button>
              )}
            </div>

            {existingFiles.length === 0 ? (
              <div className="p-6 text-center text-xs text-text-muted">
                No tracked host secret paths exist yet.
              </div>
            ) : (
              <div className="divide-y divide-border-subtle" role="list" aria-label="Tracked Host Paths">
                {existingFiles.map((file) => (
                  <div
                    key={file.id}
                    role="listitem"
                    className="flex items-center justify-between gap-4 px-4 py-2.5 hover:bg-surface-2/40 transition-colors"
                  >
                    <div className="min-w-0 flex-1">
                      <code className="text-xs font-mono text-text-main truncate block">
                        {file.relPath}
                      </code>
                    </div>

                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-xs font-mono text-text-muted">
                        {file.actualMode || "---"} / {file.expectedMode}
                      </span>
                      {file.ok ? (
                        <Badge variant="success" size="sm">OK</Badge>
                      ) : (
                        <Badge variant="warning" size="sm">Loose</Badge>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>

          <Card padding="none">
            <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-primary">timer</span>
                <h3 className="text-sm font-semibold text-text-main">Just-in-Time Leases</h3>
              </div>
              <Badge variant="default" size="sm">
                {data.jitLeases.length} active
              </Badge>
            </div>

            <div className="p-4 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-6 gap-2">
                <input
                  type="text"
                  value={jitSessionId}
                  onChange={(e) => setJitSessionId(e.target.value)}
                  placeholder="Session ID"
                  aria-label="JIT session ID"
                  className="h-8 px-2.5 text-xs rounded-[8px] border border-border bg-surface text-text-main sm:col-span-1"
                />
                <select
                  value={jitScope}
                  onChange={(e) => setJitScope(e.target.value)}
                  aria-label="JIT lease scope"
                  className="h-8 px-2 text-xs rounded-[8px] border border-border bg-surface text-text-main sm:col-span-1"
                >
                  <option value="shell">shell</option>
                  <option value="file">file</option>
                  <option value="mcp">mcp</option>
                </select>
                <input
                  type="text"
                  value={jitTarget}
                  onChange={(e) => setJitTarget(e.target.value)}
                  placeholder="Command or path target (e.g. npm test)"
                  aria-label="JIT target"
                  className="h-8 px-2.5 text-xs rounded-[8px] border border-border bg-surface text-text-main sm:col-span-2"
                />
                <input
                  type="number"
                  min={1}
                  max={60}
                  value={jitTtlMinutes}
                  onChange={(e) => setJitTtlMinutes(Number(e.target.value) || 15)}
                  aria-label="JIT TTL minutes"
                  className="h-8 px-2 text-xs rounded-[8px] border border-border bg-surface text-text-main sm:col-span-1"
                  title="TTL (minutes)"
                />
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={isGlobalBusy || !jitSessionId.trim() || !jitTarget.trim()}
                  loading={pendingTarget === "jit:grant"}
                  onClick={() => {
                    sendAction(
                      "jit:grant",
                      {
                        action: "jit.grant",
                        sessionId: jitSessionId.trim(),
                        scope: jitScope,
                        target: jitTarget.trim(),
                        ttlMinutes: Math.min(60, Math.max(1, Math.round(jitTtlMinutes || 15))),
                        maxUses: Math.min(20, Math.max(1, Math.round(jitMaxUses || 3))),
                        reason: jitReason.trim(),
                      },
                      "JIT permission lease"
                    );
                    setJitTarget("");
                    setJitReason("");
                  }}
                >
                  Grant Lease
                </Button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-6 gap-2">
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={jitMaxUses}
                  onChange={(e) => setJitMaxUses(Number(e.target.value) || 3)}
                  aria-label="JIT max uses"
                  placeholder="Max uses"
                  className="h-8 px-2 text-xs rounded-[8px] border border-border bg-surface text-text-main sm:col-span-1"
                />
                <input
                  type="text"
                  value={jitReason}
                  onChange={(e) => setJitReason(e.target.value)}
                  placeholder="Reason (audit note)"
                  aria-label="JIT grant reason"
                  className="h-8 px-2.5 text-xs rounded-[8px] border border-border bg-surface text-text-main sm:col-span-5"
                />
              </div>

              {data.jitLeases.length === 0 ? (
                <p className="text-xs text-text-muted">
                  No active temporary leases. Leases auto-expire by TTL or max uses.
                </p>
              ) : (
                <div className="rounded-[8px] border border-border-subtle divide-y divide-border-subtle">
                  {data.jitLeases.map((lease) => (
                    <div key={lease.id} className="flex items-center justify-between gap-3 px-3 py-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <Badge variant="info" size="sm">{lease.scope}</Badge>
                          <code className="text-xs font-mono text-text-main truncate">{lease.target}</code>
                          <span className="text-[11px] text-text-muted">session: {lease.sessionId}</span>
                        </div>
                        <p className="text-[11px] text-text-muted mt-0.5">
                          Uses: {lease.usesRemaining}/{lease.maxUses} · Expires {new Date(lease.expiresAt).toLocaleTimeString()}
                          {lease.reason ? ` · ${lease.reason}` : ""}
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={isGlobalBusy}
                        loading={pendingTarget === `jit:revoke:${lease.id}`}
                        onClick={() =>
                          sendAction(
                            `jit:revoke:${lease.id}`,
                            { action: "jit.revoke", id: lease.id },
                            "revoke JIT lease"
                          )
                        }
                      >
                        Revoke
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Card>

          <Card padding="none">
            <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-primary">science</span>
                <h3 className="text-sm font-semibold text-text-main">Permission Dry-Run Simulator</h3>
              </div>
              {dryRunResult && (
                <Badge
                  variant={
                    dryRunResult.verdict === "allow" || dryRunResult.verdict === "allow_via_jit"
                      ? "success"
                      : dryRunResult.verdict === "deny"
                        ? "error"
                        : "warning"
                  }
                  size="sm"
                >
                  {dryRunResult.verdict}
                </Badge>
              )}
            </div>

            <div className="p-4 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-5 gap-2">
                <input
                  type="text"
                  value={dryRunCommand}
                  onChange={(e) => setDryRunCommand(e.target.value)}
                  placeholder="Shell command (e.g. rm -rf /tmp/test)"
                  aria-label="Dry-run command"
                  className="h-8 px-2.5 text-xs rounded-[8px] border border-border bg-surface text-text-main sm:col-span-2"
                />
                <input
                  type="text"
                  value={dryRunPath}
                  onChange={(e) => setDryRunPath(e.target.value)}
                  placeholder="Target path (e.g. ~/.env)"
                  aria-label="Dry-run target path"
                  className="h-8 px-2.5 text-xs rounded-[8px] border border-border bg-surface text-text-main sm:col-span-1"
                />
                <input
                  type="text"
                  value={dryRunSessionId}
                  onChange={(e) => setDryRunSessionId(e.target.value)}
                  placeholder="Session ID"
                  aria-label="Dry-run session ID"
                  className="h-8 px-2.5 text-xs rounded-[8px] border border-border bg-surface text-text-main sm:col-span-1"
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={isGlobalBusy || (!dryRunCommand.trim() && !dryRunPath.trim())}
                  loading={pendingTarget === "dryRun:evaluate"}
                  onClick={() =>
                    sendAction(
                      "dryRun:evaluate",
                      {
                        action: "dryRun.evaluate",
                        command: dryRunCommand.trim(),
                        targetPath: dryRunPath.trim(),
                        sessionId: dryRunSessionId.trim(),
                      },
                      "dry-run evaluation"
                    )
                  }
                >
                  Simulate
                </Button>
              </div>

              {dryRunResult && (
                <div className="rounded-[8px] border border-border-subtle p-3 text-xs space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-text-main">Verdict: {dryRunResult.verdict}</span>
                    {dryRunResult.shellClassification?.tier && (
                      <Badge variant="default" size="sm">
                        shell tier: {dryRunResult.shellClassification.tier}
                      </Badge>
                    )}
                    {dryRunResult.matchedJitLease && (
                      <Badge variant="info" size="sm">
                        JIT lease matched ({dryRunResult.matchedJitLease.id})
                      </Badge>
                    )}
                  </div>
                  <p className="text-text-muted">{dryRunResult.reason}</p>
                  {dryRunResult.matchedDenyRules?.length > 0 && (
                    <p className="font-mono text-[11px] text-text-muted">
                      Matched deny rules: {dryRunResult.matchedDenyRules.join(", ")}
                    </p>
                  )}
                </div>
              )}
            </div>
          </Card>
        </>
      )}
    </div>
  );
}
