"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Badge, Button, Card, Input, Modal, Select, Toggle } from "@/shared/components";
import { PRESET_DEFAULTS, projectLabel, safeJsonParse } from "./boardUtils";

const PRESET_OPTIONS = [
  { value: "solo-fast", label: "solo-fast (advisory, relaxed)" },
  { value: "parallel-dev", label: "parallel-dev (default, warn)" },
  { value: "strict-refactor", label: "strict-refactor (block, strict)" },
  { value: "autonomous-swarm", label: "autonomous-swarm (block, auto-takeover)" },
];

const POLICY_OPTIONS = [
  { value: "off", label: "Off (disabled)" },
  { value: "advisory", label: "Advisory (log only)" },
  { value: "warn", label: "Warn (inject context warning)" },
  { value: "block", label: "Block (deny conflicting PreToolUse)" },
];

const FAILSAFE_OPTIONS = [
  { value: "fail-open", label: "fail-open (default)" },
  { value: "fail-closed-on-delete-only", label: "fail-closed-on-delete-only (strict-refactor only)" },
];

function formatIgnorePatterns(raw) {
  if (Array.isArray(raw)) return raw.join(", ");
  if (typeof raw === "string") {
    const parsed = safeJsonParse(raw, null);
    if (Array.isArray(parsed)) return parsed.join(", ");
    return raw;
  }
  return PRESET_DEFAULTS["parallel-dev"].ignore_patterns.join(", ");
}

export default function ProjectSettingsForm({
  settings,
  knownProjects,
  selectedProject,
  onSelectProject,
  onAction,
}) {
  const initialPreset = settings?.preset && PRESET_DEFAULTS[settings.preset]
    ? settings.preset
    : "parallel-dev";
  const base = PRESET_DEFAULTS[initialPreset];

  const [targetProject, setTargetProject] = useState(selectedProject || settings?.project_root || "");
  const [preset, setPreset] = useState(initialPreset);
  const [conflictPolicy, setConflictPolicy] = useState(settings?.conflict_policy || base.conflict_policy);
  const [leaseMinutes, setLeaseMinutes] = useState(String(settings?.lease_minutes ?? base.lease_minutes));
  const [staleMinutes, setStaleMinutes] = useState(String(settings?.stale_minutes ?? base.stale_minutes));
  const [recentEditMinutes, setRecentEditMinutes] = useState(
    String(settings?.recent_edit_minutes ?? base.recent_edit_minutes)
  );
  const [pidOrphanGrace, setPidOrphanGrace] = useState(
    String(settings?.pid_orphan_grace_seconds ?? base.pid_orphan_grace_seconds)
  );
  const [scopeCreepThreshold, setScopeCreepThreshold] = useState(
    String(settings?.scope_creep_threshold_percent ?? base.scope_creep_threshold_percent)
  );
  const [retentionHours, setRetentionHours] = useState(
    String(settings?.shadow_backup_retention_hours ?? base.shadow_backup_retention_hours)
  );
  const [failsafeOnTimeout, setFailsafeOnTimeout] = useState(
    settings?.failsafe_on_timeout || base.failsafe_on_timeout
  );
  const [ignorePatternsText, setIgnorePatternsText] = useState(
    formatIgnorePatterns(settings?.ignore_patterns ?? settings?.ignore_patterns_json)
  );
  const [protectDeletes, setProtectDeletes] = useState(
    settings?.protect_deletes !== undefined ? Boolean(settings.protect_deletes) : base.protect_deletes
  );
  const [allowStaleTakeover, setAllowStaleTakeover] = useState(
    settings?.allow_stale_takeover !== undefined
      ? Boolean(settings.allow_stale_takeover)
      : base.allow_stale_takeover
  );
  const [writeLocalMarkdown, setWriteLocalMarkdown] = useState(
    settings?.write_local_markdown !== undefined
      ? Boolean(settings.write_local_markdown)
      : base.write_local_markdown
  );
  const [autoOpenOnConflict, setAutoOpenOnConflict] = useState(
    settings?.auto_open_on_conflict !== undefined
      ? Boolean(settings.auto_open_on_conflict)
      : base.auto_open_on_conflict
  );
  const [requireHumanApproval, setRequireHumanApproval] = useState(
    settings?.require_human_approval !== undefined
      ? Boolean(settings.require_human_approval)
      : base.require_human_approval
  );

  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importJsonText, setImportJsonText] = useState("");

  const projectOptions = [
    { value: "", label: "Global / Default" },
    ...knownProjects.map((root) => ({
      value: root,
      label: `${projectLabel(root)} (${root})`,
    })),
  ];

  const applyPresetValues = (nextPreset) => {
    const d = PRESET_DEFAULTS[nextPreset];
    if (!d) return;
    setPreset(nextPreset);
    setConflictPolicy(d.conflict_policy);
    setLeaseMinutes(String(d.lease_minutes));
    setStaleMinutes(String(d.stale_minutes));
    setRecentEditMinutes(String(d.recent_edit_minutes));
    setPidOrphanGrace(String(d.pid_orphan_grace_seconds));
    setScopeCreepThreshold(String(d.scope_creep_threshold_percent));
    setRetentionHours(String(d.shadow_backup_retention_hours));
    setFailsafeOnTimeout(d.failsafe_on_timeout);
    setIgnorePatternsText(d.ignore_patterns.join(", "));
    setProtectDeletes(d.protect_deletes);
    setAllowStaleTakeover(d.allow_stale_takeover);
    setWriteLocalMarkdown(d.write_local_markdown);
    setAutoOpenOnConflict(d.auto_open_on_conflict);
    setRequireHumanApproval(d.require_human_approval);
  };

  const buildPayload = () => {
    const leaseNum = Math.min(1440, Math.max(1, Number(leaseMinutes) || 30));
    const staleNum = Math.min(1440, Math.max(1, Number(staleMinutes) || 10));
    const recentNum = Math.min(1440, Math.max(1, Number(recentEditMinutes) || 5));
    const graceNum = Math.min(3600, Math.max(0, Number(pidOrphanGrace) || 15));
    const creepNum = Math.min(100, Math.max(1, Number(scopeCreepThreshold) || 30));
    const retentionNum = Math.min(720, Math.max(1, Number(retentionHours) || 24));
    const ignorePatterns = ignorePatternsText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const effectiveFailsafe =
      failsafeOnTimeout === "fail-closed-on-delete-only" && preset !== "strict-refactor"
        ? "fail-open"
        : failsafeOnTimeout;

    return {
      action: "settings.set",
      ...(targetProject.trim() ? { projectRoot: targetProject.trim() } : {}),
      preset,
      conflict_policy: conflictPolicy,
      lease_minutes: leaseNum,
      stale_minutes: staleNum,
      recent_edit_minutes: recentNum,
      pid_orphan_grace_seconds: graceNum,
      scope_creep_threshold_percent: creepNum,
      shadow_backup_retention_hours: retentionNum,
      failsafe_on_timeout: effectiveFailsafe,
      ignore_patterns: ignorePatterns,
      protect_deletes: protectDeletes,
      allow_stale_takeover: allowStaleTakeover,
      write_local_markdown: writeLocalMarkdown,
      auto_open_on_conflict: autoOpenOnConflict,
      require_human_approval: requireHumanApproval,
    };
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setFeedback(null);

    const res = await onAction(buildPayload());

    setSaving(false);
    if (res.ok) {
      setFeedback({ type: "success", text: "Settings saved." });
    } else {
      setFeedback({ type: "error", text: res.error || "Failed to save settings." });
    }
  };

  const handleExportJson = () => {
    const { action: _a, projectRoot: _p, ...rest } = buildPayload();
    const blob = new Blob([JSON.stringify({ version: 2, ...rest }, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `agent-board-settings-${preset}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleImportJson = (e) => {
    e.preventDefault();
    const parsed = safeJsonParse(importJsonText, null);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setFeedback({ type: "error", text: "Invalid JSON settings payload." });
      return;
    }
    const nextPreset = parsed.preset && PRESET_DEFAULTS[parsed.preset] ? parsed.preset : preset;
    applyPresetValues(nextPreset);
    if (parsed.conflict_policy) setConflictPolicy(String(parsed.conflict_policy));
    if (parsed.lease_minutes !== undefined) setLeaseMinutes(String(parsed.lease_minutes));
    if (parsed.stale_minutes !== undefined) setStaleMinutes(String(parsed.stale_minutes));
    if (parsed.recent_edit_minutes !== undefined) setRecentEditMinutes(String(parsed.recent_edit_minutes));
    if (parsed.pid_orphan_grace_seconds !== undefined) setPidOrphanGrace(String(parsed.pid_orphan_grace_seconds));
    if (parsed.scope_creep_threshold_percent !== undefined) {
      setScopeCreepThreshold(String(parsed.scope_creep_threshold_percent));
    }
    if (parsed.shadow_backup_retention_hours !== undefined) {
      setRetentionHours(String(parsed.shadow_backup_retention_hours));
    }
    if (parsed.failsafe_on_timeout) setFailsafeOnTimeout(String(parsed.failsafe_on_timeout));
    if (parsed.ignore_patterns) setIgnorePatternsText(formatIgnorePatterns(parsed.ignore_patterns));
    if (parsed.protect_deletes !== undefined) setProtectDeletes(Boolean(parsed.protect_deletes));
    if (parsed.allow_stale_takeover !== undefined) setAllowStaleTakeover(Boolean(parsed.allow_stale_takeover));
    if (parsed.write_local_markdown !== undefined) setWriteLocalMarkdown(Boolean(parsed.write_local_markdown));
    if (parsed.auto_open_on_conflict !== undefined) setAutoOpenOnConflict(Boolean(parsed.auto_open_on_conflict));
    if (parsed.require_human_approval !== undefined) setRequireHumanApproval(Boolean(parsed.require_human_approval));
    setImportOpen(false);
    setImportJsonText("");
    setFeedback({ type: "success", text: "Imported settings into form. Click Save Settings to apply." });
  };

  return (
    <>
      <Card
        title="Project Preset & Override Settings"
        subtitle="Select a base preset and override conflict policy, timeouts, drift thresholds, and automation per project."
        icon="tune"
        padding="md"
        action={
          <div className="flex items-center gap-2">
            <Button type="button" variant="secondary" size="sm" icon="upload" onClick={() => setImportOpen(true)}>
              Import JSON
            </Button>
            <Button type="button" variant="secondary" size="sm" icon="download" onClick={handleExportJson}>
              Export JSON
            </Button>
          </div>
        }
      >
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <Select
              id="settings-project-select"
              label="Project Scope"
              value={knownProjects.includes(targetProject) ? targetProject : ""}
              onChange={(e) => {
                const val = e.target.value;
                setTargetProject(val);
                onSelectProject(val);
              }}
              options={projectOptions}
            />

            <Input
              id="settings-project-custom"
              label="Project Root Path"
              placeholder="Leave empty for default scope"
              value={targetProject}
              onChange={(e) => setTargetProject(e.target.value)}
            />

            <Select
              id="settings-preset-select"
              label="Preset"
              value={preset}
              onChange={(e) => applyPresetValues(e.target.value)}
              options={PRESET_OPTIONS}
            />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <Select
              id="settings-policy-select"
              label="Conflict Policy"
              value={conflictPolicy}
              onChange={(e) => setConflictPolicy(e.target.value)}
              options={POLICY_OPTIONS}
            />

            <Input
              id="settings-lease-input"
              label="Lease Minutes"
              type="number"
              min={1}
              max={1440}
              value={leaseMinutes}
              onChange={(e) => setLeaseMinutes(e.target.value)}
            />

            <Input
              id="settings-stale-input"
              label="Stale Minutes"
              type="number"
              min={1}
              max={1440}
              value={staleMinutes}
              onChange={(e) => setStaleMinutes(e.target.value)}
            />

            <Input
              id="settings-recent-edit-input"
              label="Recent Edit Minutes"
              type="number"
              min={1}
              max={1440}
              value={recentEditMinutes}
              onChange={(e) => setRecentEditMinutes(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <Input
              id="settings-orphan-grace-input"
              label="PID Orphan Grace (s)"
              type="number"
              min={0}
              max={3600}
              value={pidOrphanGrace}
              onChange={(e) => setPidOrphanGrace(e.target.value)}
            />

            <Input
              id="settings-scope-creep-input"
              label="Scope Creep Threshold (%)"
              type="number"
              min={1}
              max={100}
              value={scopeCreepThreshold}
              onChange={(e) => setScopeCreepThreshold(e.target.value)}
            />

            <Input
              id="settings-retention-input"
              label="Backup Retention (h)"
              type="number"
              min={1}
              max={720}
              value={retentionHours}
              onChange={(e) => setRetentionHours(e.target.value)}
            />

            <Select
              id="settings-failsafe-select"
              label="Failsafe on Timeout"
              value={failsafeOnTimeout}
              onChange={(e) => setFailsafeOnTimeout(e.target.value)}
              options={FAILSAFE_OPTIONS}
            />
          </div>

          <Input
            id="settings-ignore-patterns"
            label="Drift Ignore Patterns (comma-separated globs)"
            value={ignorePatternsText}
            onChange={(e) => setIgnorePatternsText(e.target.value)}
          />

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 pt-2 border-t border-border-subtle">
            <Toggle
              checked={protectDeletes}
              onChange={setProtectDeletes}
              label="Protect deletes"
              description="Flag or block destructive commands on claimed files."
            />
            <Toggle
              checked={allowStaleTakeover}
              onChange={setAllowStaleTakeover}
              label="Allow stale takeover"
              description="Permit active agents to take over stale claims."
            />
            <Toggle
              checked={writeLocalMarkdown}
              onChange={setWriteLocalMarkdown}
              label="Write AGENT_BOARD.md"
              description="Write local snapshot to .9router/AGENT_BOARD.md."
            />
            <Toggle
              checked={autoOpenOnConflict}
              onChange={setAutoOpenOnConflict}
              label="Auto-open conflict room"
              description="Open a conflict-resolution room on warn/block conflicts."
            />
            <Toggle
              checked={requireHumanApproval}
              onChange={setRequireHumanApproval}
              label="Require human approval"
              description="Require human sign-off on decision room votes."
            />
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-end gap-3 pt-2 border-t border-border-subtle">
            {feedback && (
              <Badge
                variant={feedback.type === "success" ? "success" : "error"}
                size="sm"
                icon={feedback.type === "success" ? "check_circle" : "error"}
              >
                {feedback.text}
              </Badge>
            )}
            <Button type="submit" variant="primary" size="md" icon="save" loading={saving}>
              Save Settings
            </Button>
          </div>
        </form>
      </Card>

      <Modal
        isOpen={importOpen}
        onClose={() => setImportOpen(false)}
        title="Import Settings JSON"
        size="md"
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setImportOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" form="import-settings-form" variant="primary" disabled={!importJsonText.trim()}>
              Load into Form
            </Button>
          </>
        }
      >
        <form id="import-settings-form" onSubmit={handleImportJson} className="space-y-3">
          <textarea
            aria-label="Settings JSON"
            rows={8}
            value={importJsonText}
            onChange={(e) => setImportJsonText(e.target.value)}
            placeholder='{"preset": "parallel-dev", "conflict_policy": "warn"}'
            className="w-full py-2 px-3 text-xs font-mono text-text-main bg-surface-2 rounded-[10px] border border-transparent placeholder-text-muted/70 focus:outline-none focus:ring-2 focus:ring-brand-500/30 focus:border-brand-500/40"
          />
        </form>
      </Modal>
    </>
  );
}

ProjectSettingsForm.propTypes = {
  settings: PropTypes.object,
  knownProjects: PropTypes.array.isRequired,
  selectedProject: PropTypes.string,
  onSelectProject: PropTypes.func.isRequired,
  onAction: PropTypes.func.isRequired,
};
