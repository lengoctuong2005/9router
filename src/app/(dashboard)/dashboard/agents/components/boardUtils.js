const HARNESS_LABELS = {
  claude: "Claude Code",
  "claude-3p": "Claude 3P",
  gemini: "Gemini CLI",
  antigravity: "Antigravity",
  hermes: "Hermes",
  opencode: "OpenCode",
  codex: "Codex",
  other: "Other",
};

export const STATUS_META = {
  active: { label: "Active", variant: "success", icon: "play_circle" },
  idle: { label: "Idle", variant: "info", icon: "pause_circle" },
  waiting: { label: "Waiting", variant: "warning", icon: "hourglass_top" },
  orphaned: { label: "Orphaned", variant: "warning", icon: "link_off" },
  stale: { label: "Stale", variant: "error", icon: "schedule" },
  done: { label: "Done", variant: "default", icon: "check_circle" },
  completed: { label: "Completed", variant: "default", icon: "task_alt" },
};

export const CLAIM_SCOPE_META = {
  file: { label: "file", variant: "default", icon: "description" },
  glob: { label: "glob", variant: "info", icon: "folder_special" },
  "repo-lock": { label: "repo-lock", variant: "warning", icon: "lock" },
};

export const CLAIM_MODE_META = {
  exclusive: { label: "exclusive", variant: "primary", icon: "lock" },
  "shared-write": { label: "shared-write", variant: "info", icon: "group_work" },
  "read-pin": { label: "read-pin", variant: "default", icon: "push_pin" },
};

export const CONFLICT_REASON_META = {
  delete_on_claimed: { label: "Delete on claimed file", variant: "error", icon: "delete_forever" },
  claimed: { label: "Claimed by another agent", variant: "error", icon: "warning" },
  recently_edited: { label: "Recently edited by another agent", variant: "warning", icon: "history" },
  worktree_destructive: { label: "Destructive worktree op", variant: "error", icon: "dangerous" },
  repo_lock: { label: "Repo lock active", variant: "error", icon: "lock" },
};

export const OP_META = {
  edit: { label: "Edit", variant: "info", icon: "edit" },
  write: { label: "Write", variant: "primary", icon: "edit_document" },
  create: { label: "Create", variant: "success", icon: "add_circle" },
  delete: { label: "Delete", variant: "error", icon: "delete" },
  move: { label: "Move", variant: "warning", icon: "drive_file_move" },
  bash_rm: { label: "Bash rm", variant: "error", icon: "terminal" },
};

export const PRESET_DEFAULTS = {
  "solo-fast": {
    preset: "solo-fast",
    conflict_policy: "advisory",
    lease_minutes: 60,
    stale_minutes: 30,
    protect_deletes: true,
    recent_edit_minutes: 5,
    pid_orphan_grace_seconds: 15,
    allow_stale_takeover: true,
    scope_creep_threshold_percent: 50,
    ignore_patterns: ["node_modules/**", "dist/**", "build/**", ".next/**", "*.lock", "package-lock.json"],
    shadow_backup_retention_hours: 24,
    failsafe_on_timeout: "fail-open",
    write_local_markdown: false,
    auto_open_on_conflict: false,
    require_human_approval: false,
  },
  "parallel-dev": {
    preset: "parallel-dev",
    conflict_policy: "warn",
    lease_minutes: 30,
    stale_minutes: 10,
    protect_deletes: true,
    recent_edit_minutes: 5,
    pid_orphan_grace_seconds: 15,
    allow_stale_takeover: true,
    scope_creep_threshold_percent: 30,
    ignore_patterns: ["node_modules/**", "dist/**", "build/**", ".next/**", "*.lock", "package-lock.json"],
    shadow_backup_retention_hours: 24,
    failsafe_on_timeout: "fail-open",
    write_local_markdown: false,
    auto_open_on_conflict: false,
    require_human_approval: false,
  },
  "strict-refactor": {
    preset: "strict-refactor",
    conflict_policy: "block",
    lease_minutes: 20,
    stale_minutes: 5,
    protect_deletes: true,
    recent_edit_minutes: 10,
    pid_orphan_grace_seconds: 15,
    allow_stale_takeover: false,
    scope_creep_threshold_percent: 15,
    ignore_patterns: ["node_modules/**", "dist/**", "build/**", ".next/**", "*.lock", "package-lock.json"],
    shadow_backup_retention_hours: 48,
    failsafe_on_timeout: "fail-closed-on-delete-only",
    write_local_markdown: false,
    auto_open_on_conflict: true,
    require_human_approval: true,
  },
  "autonomous-swarm": {
    preset: "autonomous-swarm",
    conflict_policy: "block",
    lease_minutes: 15,
    stale_minutes: 5,
    protect_deletes: true,
    recent_edit_minutes: 5,
    pid_orphan_grace_seconds: 15,
    allow_stale_takeover: true,
    scope_creep_threshold_percent: 30,
    ignore_patterns: ["node_modules/**", "dist/**", "build/**", ".next/**", "*.lock", "package-lock.json"],
    shadow_backup_retention_hours: 24,
    failsafe_on_timeout: "fail-open",
    write_local_markdown: false,
    auto_open_on_conflict: true,
    require_human_approval: false,
  },
};

export function getHarnessLabel(harness) {
  const key = String(harness || "other").toLowerCase();
  return HARNESS_LABELS[key] || key;
}

export function formatRelativeTime(ts, now = Date.now()) {
  if (!Number.isFinite(Number(ts)) || Number(ts) <= 0) return "—";
  const diffSec = Math.max(0, Math.floor((now - Number(ts)) / 1000));
  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export function formatClockTime(ts) {
  if (!Number.isFinite(Number(ts)) || Number(ts) <= 0) return "—";
  try {
    return new Date(Number(ts)).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "—";
  }
}

export function shortPath(fullPath, projectRoot = "") {
  if (typeof fullPath !== "string" || !fullPath) return "—";
  if (projectRoot && fullPath.startsWith(projectRoot)) {
    const stripped = fullPath.slice(projectRoot.length).replace(/^[/\\]+/, "");
    return stripped || ".";
  }
  return fullPath;
}

export function projectLabel(projectRoot) {
  if (!projectRoot) return "Global / Unscoped";
  const parts = String(projectRoot).split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] || projectRoot;
}

export function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return fallback;
  }
}

export function normalizeBoardPayload(raw) {
  const data = raw && typeof raw === "object" ? raw : {};
  const agents = Array.isArray(data.agents) ? data.agents : [];
  const rawClaims = data.claims && typeof data.claims === "object" && !Array.isArray(data.claims)
    ? data.claims
    : {};
  const claims = {
    planned: Array.isArray(rawClaims.planned) ? rawClaims.planned : [],
    actual: Array.isArray(rawClaims.actual) ? rawClaims.actual : [],
    matched: Array.isArray(rawClaims.matched) ? rawClaims.matched : [],
    untouchedPlanned: Array.isArray(rawClaims.untouchedPlanned) ? rawClaims.untouchedPlanned : [],
    unplannedEdits: Array.isArray(rawClaims.unplannedEdits) ? rawClaims.unplannedEdits : [],
    claims: Array.isArray(rawClaims.claims)
      ? rawClaims.claims
      : Array.isArray(data.claims)
        ? data.claims
        : [],
    events: Array.isArray(rawClaims.events) ? rawClaims.events : [],
  };

  const rawDrift = data.drift && typeof data.drift === "object" ? data.drift : rawClaims;
  const drift = {
    unclaimed_edit: Array.isArray(rawDrift.unclaimed_edit)
      ? rawDrift.unclaimed_edit
      : claims.unplannedEdits,
    phantom_claim: Array.isArray(rawDrift.phantom_claim)
      ? rawDrift.phantom_claim
      : claims.untouchedPlanned,
    external_collision: Array.isArray(rawDrift.external_collision)
      ? rawDrift.external_collision
      : [],
    tool_generated: Array.isArray(rawDrift.tool_generated) ? rawDrift.tool_generated : [],
    matched: Array.isArray(rawDrift.matched) ? rawDrift.matched : claims.matched,
    scope_creep: Boolean(rawDrift.scope_creep),
    scopeCreepPercent: Number.isFinite(Number(rawDrift.scopeCreepPercent))
      ? Number(rawDrift.scopeCreepPercent)
      : 0,
    scopeCreepThresholdPercent: Number.isFinite(Number(rawDrift.scopeCreepThresholdPercent))
      ? Number(rawDrift.scopeCreepThresholdPercent)
      : 30,
  };

  const conflicts = Array.isArray(data.conflicts) ? data.conflicts : [];
  const rooms = Array.isArray(data.rooms) ? data.rooms : [];
  const events = Array.isArray(data.events) ? data.events : [];
  const settings = data.settings && typeof data.settings === "object" ? data.settings : null;
  const shadowBackups = Array.isArray(data.shadowBackups)
    ? data.shadowBackups
    : Array.isArray(data.backups)
      ? data.backups
      : [];
  const auditEvents = Array.isArray(data.auditEvents)
    ? data.auditEvents
    : Array.isArray(data.audit)
      ? data.audit
      : [];
  const rawLeases = data.antigravityLeases && typeof data.antigravityLeases === "object"
    ? data.antigravityLeases
    : {};
  const antigravityLeases = {
    exists: Boolean(rawLeases.exists),
    path: typeof rawLeases.path === "string" ? rawLeases.path : "",
    leases: Array.isArray(rawLeases.leases) ? rawLeases.leases : [],
  };

  const buildLocks = Array.isArray(data.buildLocks) ? data.buildLocks : [];
  const portLeases = Array.isArray(data.portLeases) ? data.portLeases : [];
  const mergeQueue = Array.isArray(data.mergeQueue) ? data.mergeQueue : [];
  const remoteAlerts = Array.isArray(data.remoteAlerts) ? data.remoteAlerts : [];

  return {
    agents,
    claims,
    drift,
    conflicts,
    rooms,
    events,
    settings,
    shadowBackups,
    auditEvents,
    antigravityLeases,
    buildLocks,
    portLeases,
    mergeQueue,
    remoteAlerts,
  };
}
