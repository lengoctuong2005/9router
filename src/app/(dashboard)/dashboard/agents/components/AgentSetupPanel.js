"use client";

import { useState } from "react";
import Link from "next/link";
import PropTypes from "prop-types";
import { Badge, Button, Card, Toggle } from "@/shared/components";

const ENGINE_VARIANT = {
  rust: "success",
  python: "info",
  node: "info",
  mixed: "warning",
  custom: "warning",
  file: "warning",
  none: "default",
  off: "default",
};

const ENGINE_LABEL = {
  rust: "Rust",
  python: "Python",
  node: "Node",
  mixed: "Mixed",
  custom: "Custom",
  file: "Custom",
  none: "Off",
  off: "Off",
};

const ENGINE_PILLS = [
  { key: "hookEngine", short: "HOOK" },
  { key: "mcpEngine", short: "MCP" },
  { key: "hubEngine", short: "HUB" },
  { key: "activityEngine", short: "ACT" },
  { key: "guideEngine", short: "GUIDE" },
  { key: "autoModeEngine", short: "MODE" },
  { key: "postVerifierEngine", short: "VERIFY" },
  { key: "pretoolGuardEngine", short: "GUARD" },
  { key: "agentsCliEngine", short: "CLI" },
];

const COMPONENT_STATUS_VARIANT = {
  ready: "success",
  active: "success",
  partial: "warning",
  off: "default",
  disabled: "default",
  unavailable: "warning",
  missing: "warning",
};

function getPushBadge(pushState, pushLatencyMs) {
  if (pushState === "connected") {
    const suffix = Number.isFinite(pushLatencyMs) && pushLatencyMs > 0 ? ` · ${pushLatencyMs}ms` : "";
    return { label: `Connected${suffix}`, variant: "success" };
  }
  if (pushState === "reconnecting" || pushState === "connecting") {
    return { label: "Reconnecting", variant: "warning" };
  }
  if (pushState === "fallback") {
    return { label: "Polling fallback", variant: "warning" };
  }
  return { label: "Disabled", variant: "default" };
}

export default function AgentSetupPanel({
  setup,
  transportMode,
  pushState,
  pushLatencyMs,
  onTogglePush,
  onAction,
  onSweep,
  sweeping = false,
}) {
  const [expanded, setExpanded] = useState(true);
  const [autoSettingUp, setAutoSettingUp] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [feedback, setFeedback] = useState(null);

  const components = Array.isArray(setup?.components) ? setup.components : [];
  const totalCount = Number.isFinite(Number(setup?.totalCount))
    ? Number(setup.totalCount)
    : components.length;
  const readyCount = Number.isFinite(Number(setup?.readyCount))
    ? Number(setup.readyCount)
    : components.filter((c) => Boolean(c.enabled) || c.status === "ready" || c.status === "active").length;

  const rustEngineTotal = Number.isFinite(Number(setup?.rustEngineTotal))
    ? Number(setup.rustEngineTotal)
    : 0;
  const rustEngineCount = Number.isFinite(Number(setup?.rustEngineCount))
    ? Number(setup.rustEngineCount)
    : 0;
  const pushEnabled = transportMode !== "polling" && pushState !== "disabled";
  const pushBadge = getPushBadge(pushState, pushLatencyMs);
  const headerPushLabel =
    pushState === "connected"
      ? `SSE Push${Number.isFinite(pushLatencyMs) && pushLatencyMs > 0 ? ` · ${pushLatencyMs}ms` : ""}`
      : "Polling";
  const isMutating = autoSettingUp || Boolean(busyId);

  const handleAutoSetup = async () => {
    if (isMutating || !onAction) return;
    setAutoSettingUp(true);
    setFeedback(null);
    const res = await onAction({ action: "setup.autoAll", preferRust: true });
    setAutoSettingUp(false);
    if (res?.ok) {
      setFeedback({ type: "success", text: "Auto-setup completed." });
    } else {
      setFeedback({ type: "error", text: res?.error || "Auto-setup failed." });
    }
  };

  const handleToggleComponent = async (component) => {
    if (!onAction || isMutating) return;
    setBusyId(component.id);
    setFeedback(null);
    const nextEnabled = !component.enabled;
    const res = await onAction({
      action: "setup.toggle",
      component: component.id,
      enabled: nextEnabled,
    });
    setBusyId(null);
    if (res?.ok) {
      setFeedback({
        type: "success",
        text: `${component.label || component.id} ${nextEnabled ? "enabled" : "disabled"}.`,
      });
    } else {
      setFeedback({
        type: "error",
        text: res?.error || `Failed to update ${component.label || component.id}.`,
      });
    }
  };

  return (
    <Card padding="md">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <div className="size-8 rounded-[10px] bg-primary/10 text-primary flex items-center justify-center shrink-0">
            <span className="material-symbols-outlined text-[18px]">settings_suggest</span>
          </div>
          <h3 className="text-sm font-semibold text-text-main">Auto-Setup &amp; Runtime Controls</h3>
          <Badge
            variant={totalCount > 0 && readyCount >= totalCount ? "success" : "warning"}
            size="sm"
          >
            {readyCount}/{totalCount} Ready
          </Badge>
          {rustEngineTotal > 0 && (
            <Badge
              variant={rustEngineCount >= rustEngineTotal ? "success" : rustEngineCount > 0 ? "info" : "default"}
              size="sm"
            >
              Rust {rustEngineCount}/{rustEngineTotal}
            </Badge>
          )}
          <Badge variant={pushState === "connected" ? "success" : "default"} size="sm">
            {headerPushLabel}
          </Badge>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <Button
            type="button"
            variant="primary"
            size="sm"
            icon="auto_fix_high"
            loading={autoSettingUp}
            disabled={isMutating}
            onClick={handleAutoSetup}
          >
            Auto-Setup All
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            icon="cleaning_services"
            loading={sweeping}
            onClick={onSweep}
          >
            Sweep Stale
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            icon={expanded ? "expand_less" : "expand_more"}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? "Collapse" : "Expand"}
          </Button>
        </div>
      </div>

      {expanded && (
        <div className="mt-4 space-y-3">
          <div className="flex items-center gap-1.5 flex-wrap">
            {ENGINE_PILLS.map((pill) => {
              const rawEngine = String(setup?.[pill.key] || "off").toLowerCase();
              const variant = ENGINE_VARIANT[rawEngine] || "default";
              const label = ENGINE_LABEL[rawEngine] || "Off";
              return (
                <Badge key={pill.key} variant={variant} size="sm">
                  {pill.short}: {label}
                </Badge>
              );
            })}
          </div>

          {feedback && (
            <div
              role="status"
              className={`flex items-center justify-between gap-2 px-3 py-2 rounded-[10px] border text-xs ${
                feedback.type === "success"
                  ? "bg-green-500/5 border-green-500/30 text-green-600 dark:text-green-400"
                  : "bg-red-500/5 border-red-500/30 text-red-600 dark:text-red-400"
              }`}
            >
              <span className="truncate">{feedback.text}</span>
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => setFeedback(null)}
                className="shrink-0 opacity-70 hover:opacity-100 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="flex items-start justify-between gap-3 p-3 rounded-[10px] bg-surface-2 border border-border-subtle">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-medium text-text-main">Realtime SSE Push (&lt;500ms)</span>
                  <Badge variant={pushBadge.variant} size="sm">
                    {pushBadge.label}
                  </Badge>
                </div>
                <p className="text-xs text-text-muted">
                  Instant event stream from 9Router; drops idle polling to zero
                </p>
              </div>
              <div className="shrink-0 pt-0.5">
                <Toggle
                  size="sm"
                  checked={pushEnabled}
                  onChange={(next) => onTogglePush?.(next)}
                />
              </div>
            </div>

            {components.map((component) => {
              const statusKey = String(component.status || "missing").toLowerCase();
              const badgeVariant = COMPONENT_STATUS_VARIANT[statusKey] || "default";
              const detailLine = component.detail || component.targetPath || component.path || "";
              const isBusy = busyId === component.id;

              return (
                <div
                  key={component.id}
                  className="flex items-start justify-between gap-3 p-3 rounded-[10px] bg-surface-2 border border-border-subtle min-w-0"
                >
                  <div className="min-w-0 space-y-1 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-medium text-text-main">
                        {component.label || component.id}
                      </span>
                      <Badge variant={badgeVariant} size="sm">
                        {component.status || "unknown"}
                      </Badge>
                    </div>
                    {component.description && (
                      <p className="text-xs text-text-muted">{component.description}</p>
                    )}
                    {detailLine && (
                      <p
                        className="text-[11px] font-mono text-text-muted truncate"
                        title={detailLine}
                      >
                        {detailLine}
                      </p>
                    )}
                  </div>

                  <div className="shrink-0 pt-0.5 flex items-center gap-2">
                    {component.id === "prompt_vault" && (
                      <Link
                        href="/dashboard/prompts"
                        className="text-xs font-medium text-primary hover:underline"
                      >
                        Open
                      </Link>
                    )}
                    {component.toggleable ? (
                      <Toggle
                        size="sm"
                        checked={Boolean(component.enabled)}
                        disabled={isMutating || isBusy}
                        onChange={() => handleToggleComponent(component)}
                      />
                    ) : (
                      <Badge variant={badgeVariant} size="sm">
                        {component.enabled || component.status === "ready" || component.status === "active"
                          ? "Auto"
                          : component.status || "Read-only"}
                      </Badge>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </Card>
  );
}

AgentSetupPanel.propTypes = {
  setup: PropTypes.object,
  transportMode: PropTypes.string,
  pushState: PropTypes.string,
  pushLatencyMs: PropTypes.number,
  onTogglePush: PropTypes.func.isRequired,
  onAction: PropTypes.func.isRequired,
  onSweep: PropTypes.func.isRequired,
  sweeping: PropTypes.bool,
};
