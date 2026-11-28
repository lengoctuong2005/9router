export const DEFAULT_PRESET_NAME = "parallel-dev";

export const DEFAULT_IGNORE_PATTERNS = Object.freeze([
  "node_modules/**",
  "dist/**",
  "build/**",
  ".next/**",
  "*.lock",
  "package-lock.json",
]);

export const PRESETS = Object.freeze({
  "solo-fast": Object.freeze({
    preset: "solo-fast",
    conflict_policy: "advisory",
    lease_minutes: 60,
    stale_minutes: 30,
    protect_deletes: true,
    recent_edit_minutes: 5,
    pid_orphan_grace_seconds: 15,
    allow_stale_takeover: true,
    scope_creep_threshold_percent: 50,
    ignore_patterns: [...DEFAULT_IGNORE_PATTERNS],
    shadow_backup_retention_hours: 24,
    failsafe_on_timeout: "fail-open",
    write_local_markdown: false,
    auto_open_on_conflict: false,
    require_human_approval: false,
  }),
  "parallel-dev": Object.freeze({
    preset: "parallel-dev",
    conflict_policy: "warn",
    lease_minutes: 30,
    stale_minutes: 10,
    protect_deletes: true,
    recent_edit_minutes: 5,
    pid_orphan_grace_seconds: 15,
    allow_stale_takeover: true,
    scope_creep_threshold_percent: 30,
    ignore_patterns: [...DEFAULT_IGNORE_PATTERNS],
    shadow_backup_retention_hours: 24,
    failsafe_on_timeout: "fail-open",
    write_local_markdown: false,
    auto_open_on_conflict: false,
    require_human_approval: false,
  }),
  "strict-refactor": Object.freeze({
    preset: "strict-refactor",
    conflict_policy: "block",
    lease_minutes: 20,
    stale_minutes: 5,
    protect_deletes: true,
    recent_edit_minutes: 10,
    pid_orphan_grace_seconds: 15,
    allow_stale_takeover: false,
    scope_creep_threshold_percent: 15,
    ignore_patterns: [...DEFAULT_IGNORE_PATTERNS],
    shadow_backup_retention_hours: 48,
    failsafe_on_timeout: "fail-closed-on-delete-only",
    write_local_markdown: false,
    auto_open_on_conflict: true,
    require_human_approval: true,
  }),
  "autonomous-swarm": Object.freeze({
    preset: "autonomous-swarm",
    conflict_policy: "block",
    lease_minutes: 15,
    stale_minutes: 5,
    protect_deletes: true,
    recent_edit_minutes: 5,
    pid_orphan_grace_seconds: 15,
    allow_stale_takeover: true,
    scope_creep_threshold_percent: 30,
    ignore_patterns: [...DEFAULT_IGNORE_PATTERNS],
    shadow_backup_retention_hours: 24,
    failsafe_on_timeout: "fail-open",
    write_local_markdown: false,
    auto_open_on_conflict: true,
    require_human_approval: false,
  }),
});

export const VALID_PRESETS = new Set(Object.keys(PRESETS));
const VALID_POLICIES = new Set(["off", "advisory", "warn", "block"]);
const VALID_FAILSAFES = new Set(["fail-open", "fail-closed-on-delete-only"]);

function clampInt(raw, min, max, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function normalizeIgnorePatterns(raw, fallback) {
  if (raw === undefined || raw === null) return [...fallback];
  let list = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      list = raw.split(",").map((s) => s.trim()).filter(Boolean);
    }
  }
  if (!Array.isArray(list)) return [...fallback];
  return list.map((p) => String(p || "").trim()).filter(Boolean);
}

function pickField(input, overrides, snakeKey, camelKey) {
  if (input && typeof input === "object") {
    if (input[snakeKey] !== undefined) return input[snakeKey];
    if (camelKey && input[camelKey] !== undefined) return input[camelKey];
  }
  if (overrides && typeof overrides === "object") {
    if (overrides[snakeKey] !== undefined) return overrides[snakeKey];
    if (camelKey && overrides[camelKey] !== undefined) return overrides[camelKey];
  }
  return undefined;
}

export function listPresets() {
  return Object.values(PRESETS).map((p) => ({
    ...p,
    ignore_patterns: [...p.ignore_patterns],
  }));
}

export function resolveSettings(projectSettings = {}, options = {}) {
  const input = projectSettings && typeof projectSettings === "object" ? projectSettings : {};
  const rawPreset = String(input.preset || DEFAULT_PRESET_NAME).trim().toLowerCase();
  const presetName = VALID_PRESETS.has(rawPreset) ? rawPreset : DEFAULT_PRESET_NAME;
  if (options.strict && input.preset !== undefined && !VALID_PRESETS.has(rawPreset)) {
    const err = new Error(`Invalid preset: ${input.preset}`);
    err.status = 400;
    throw err;
  }

  const base = PRESETS[presetName];
  const overrides = input.overrides && typeof input.overrides === "object" ? input.overrides : {};

  const rawPolicy = pickField(input, overrides, "conflict_policy", "conflictPolicy");
  const conflict_policy = rawPolicy !== undefined ? String(rawPolicy).trim().toLowerCase() : base.conflict_policy;
  if (options.strict && !VALID_POLICIES.has(conflict_policy)) {
    const err = new Error(`Invalid conflict_policy: ${conflict_policy}`);
    err.status = 400;
    throw err;
  }

  const rawFailsafe = pickField(input, overrides, "failsafe_on_timeout", "failsafeOnTimeout");
  let failsafe_on_timeout = rawFailsafe !== undefined ? String(rawFailsafe).trim().toLowerCase() : base.failsafe_on_timeout;
  if (!VALID_FAILSAFES.has(failsafe_on_timeout)) {
    if (options.strict) {
      const err = new Error(`Invalid failsafe_on_timeout: ${failsafe_on_timeout}`);
      err.status = 400;
      throw err;
    }
    failsafe_on_timeout = base.failsafe_on_timeout;
  }
  if (failsafe_on_timeout === "fail-closed-on-delete-only" && presetName !== "strict-refactor") {
    if (options.strict && rawFailsafe !== undefined) {
      const err = new Error("failsafe_on_timeout=fail-closed-on-delete-only is only allowed for strict-refactor preset");
      err.status = 400;
      throw err;
    }
    failsafe_on_timeout = "fail-open";
  }

  const rawProtectDeletes = pickField(input, overrides, "protect_deletes", "protectDeletes");
  const rawAllowTakeover = pickField(input, overrides, "allow_stale_takeover", "allowStaleTakeover");
  const rawWriteMarkdown = pickField(input, overrides, "write_local_markdown", "writeLocalMarkdown");
  const rawAutoOpen = pickField(input, overrides, "auto_open_on_conflict", "autoOpenOnConflict");
  const rawHumanApproval = pickField(input, overrides, "require_human_approval", "requireHumanApproval");
  const rawIgnore = pickField(input, overrides, "ignore_patterns", "ignorePatterns") ?? pickField(input, overrides, "ignore_patterns_json");

  return {
    preset: presetName,
    conflict_policy: VALID_POLICIES.has(conflict_policy) ? conflict_policy : base.conflict_policy,
    lease_minutes: clampInt(pickField(input, overrides, "lease_minutes", "leaseMinutes"), 1, 1440, base.lease_minutes),
    stale_minutes: clampInt(pickField(input, overrides, "stale_minutes", "staleMinutes"), 1, 1440, base.stale_minutes),
    protect_deletes: rawProtectDeletes !== undefined ? Boolean(rawProtectDeletes) : base.protect_deletes,
    recent_edit_minutes: clampInt(pickField(input, overrides, "recent_edit_minutes", "recentEditMinutes"), 1, 1440, base.recent_edit_minutes),
    pid_orphan_grace_seconds: clampInt(pickField(input, overrides, "pid_orphan_grace_seconds", "pidOrphanGraceSeconds"), 0, 3600, base.pid_orphan_grace_seconds),
    allow_stale_takeover: rawAllowTakeover !== undefined ? Boolean(rawAllowTakeover) : base.allow_stale_takeover,
    scope_creep_threshold_percent: clampInt(pickField(input, overrides, "scope_creep_threshold_percent", "scopeCreepThresholdPercent"), 1, 100, base.scope_creep_threshold_percent),
    ignore_patterns: normalizeIgnorePatterns(rawIgnore, base.ignore_patterns),
    shadow_backup_retention_hours: clampInt(pickField(input, overrides, "shadow_backup_retention_hours", "shadowBackupRetentionHours"), 1, 720, base.shadow_backup_retention_hours),
    failsafe_on_timeout,
    write_local_markdown: rawWriteMarkdown !== undefined ? Boolean(rawWriteMarkdown) : base.write_local_markdown,
    auto_open_on_conflict: rawAutoOpen !== undefined ? Boolean(rawAutoOpen) : base.auto_open_on_conflict,
    require_human_approval: rawHumanApproval !== undefined ? Boolean(rawHumanApproval) : base.require_human_approval,
  };
}

export function exportSettingsJson(settings) {
  const resolved = resolveSettings(settings);
  return JSON.stringify(
    {
      version: 2,
      ...resolved,
    },
    null,
    2
  );
}

export function importSettingsJson(rawJson) {
  const parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const err = new Error("Invalid settings JSON payload");
    err.status = 400;
    throw err;
  }
  return resolveSettings(parsed, { strict: true });
}
