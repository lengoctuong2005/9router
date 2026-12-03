export const DEFAULT_BUILD_TEST_PATTERNS = Object.freeze([
  /\bcargo\s+(?:build|test|check|clippy|bench|doc|run)\b/i,
  /\bvitest\b/i,
  /\bnext\s+build\b/i,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:test|build)\b/i,
  /\b(?:npm|pnpm|yarn|bun)\s+run\s+(?:test|build|lint|typecheck|check|cli:pack)(?::[\w-]+)?\b/i,
  /\b(?:pytest|jest|playwright|tsc|eslint|webpack|turbo|rollup)\b/i,
]);

const DEFAULT_MAX_CONSECUTIVE_READS = 8;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
const DEFAULT_SLOW_TOOL_THRESHOLD_MS = 30_000;
const MAX_EVENTS_CAP = 5000;

const READ_SEARCH_TOOLS = new Set([
  "read",
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "grep",
  "grep_search",
  "ripgrep",
  "rg",
  "glob",
  "find",
  "find_by_name",
  "list_dir",
  "ls",
  "search",
  "search_files",
  "web_search",
  "websearch",
  "webfetch",
  "web_fetch",
  "toolsearch",
  "listagents",
  "cat",
  "head",
  "tail",
]);

const PROGRESS_TOOLS = new Set([
  "write",
  "write_file",
  "write_to_file",
  "edit",
  "edit_file",
  "multiedit",
  "multi_edit",
  "notebookedit",
  "notebook_edit",
  "replace_file_content",
  "multi_replace_file_content",
  "create_file",
  "delete_file",
  "patch",
  "apply_patch",
  "verify",
  "test",
  "build",
  "lint",
  "commit",
]);

const SHELL_TOOLS = new Set(["bash", "shell", "exec", "run_command", "terminal", "command"]);
const TERMINAL_STATUSES = new Set(["completed", "done", "finished", "error", "failed", "cancelled", "aborted"]);
const ACTIVE_STATUSES = new Set(["started", "running", "pending", "in_progress"]);
const READ_ONLY_SHELL_RE = /^\s*(?:cat|head|tail|ls|find|rg|grep|git\s+(?:status|log|diff|show|branch))\b/i;

function extractToolName(event) {
  const raw = event?.tool ?? event?.toolName ?? event?.name ?? event?.kind ?? "";
  return typeof raw === "string" ? raw.trim() : "";
}

function extractCommand(event) {
  const raw =
    event?.command ??
    event?.cmd ??
    event?.input?.command ??
    event?.input?.cmd ??
    event?.args?.command ??
    event?.args?.cmd ??
    "";
  return typeof raw === "string" ? raw.trim() : "";
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function classifyEventRole(event, patterns) {
  const category = typeof event?.category === "string" ? event.category.trim().toLowerCase() : "";
  const action = typeof event?.action === "string" ? event.action.trim().toLowerCase() : "";
  if (category === "write" || category === "edit" || category === "verify" || category === "test" || category === "build") {
    return "progress";
  }
  if (action === "write" || action === "edit" || action === "verify" || action === "test" || action === "build") {
    return "progress";
  }
  if (category === "read" || category === "search" || action === "read" || action === "search") {
    return "read";
  }

  const toolLower = extractToolName(event).toLowerCase();
  if (PROGRESS_TOOLS.has(toolLower)) return "progress";
  if (READ_SEARCH_TOOLS.has(toolLower)) return "read";

  if (SHELL_TOOLS.has(toolLower)) {
    const cmd = extractCommand(event);
    if (isLegitimateLongCommand(cmd, patterns)) return "progress";
    if (cmd && READ_ONLY_SHELL_RE.test(cmd)) return "read";
    return "progress";
  }

  return "neutral";
}

function isEventActive(event, index, totalEvents) {
  const status = typeof event?.status === "string" ? event.status.trim().toLowerCase() : "";
  if (TERMINAL_STATUSES.has(status)) return false;
  if (event?.endedAt !== undefined || event?.completedAt !== undefined || event?.finishedAt !== undefined) {
    return false;
  }
  if (ACTIVE_STATUSES.has(status)) return true;
  if (typeof event?.durationMs === "number" && Number.isFinite(event.durationMs)) return true;
  return index === totalEvents - 1;
}

export function isLegitimateLongCommand(cmd, patterns = DEFAULT_BUILD_TEST_PATTERNS) {
  if (typeof cmd !== "string") return false;
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  const list = Array.isArray(patterns) ? patterns : DEFAULT_BUILD_TEST_PATTERNS;
  for (const pat of list) {
    if (pat instanceof RegExp) {
      pat.lastIndex = 0;
      if (pat.test(trimmed)) return true;
    } else if (typeof pat === "string" && pat) {
      if (trimmed.toLowerCase().includes(pat.toLowerCase())) return true;
    }
  }
  return false;
}

function isFailureEvent(event) {
  if (!event || typeof event !== "object") return false;
  const status = typeof event.status === "string" ? event.status.trim().toLowerCase() : "";
  return status === "error" || status === "failed" || event.isError === true || event.is_error === true || Boolean(event.error);
}

export function evaluateAgentActivity(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const {
    events = [],
    maxConsecutiveReads = DEFAULT_MAX_CONSECUTIVE_READS,
    maxConsecutiveFailures = DEFAULT_MAX_CONSECUTIVE_FAILURES,
    slowToolThresholdMs = DEFAULT_SLOW_TOOL_THRESHOLD_MS,
    now = Date.now(),
    buildTestPatterns = DEFAULT_BUILD_TEST_PATTERNS,
  } = opts;
  const list = Array.isArray(events) ? events : [];
  const readCap = Math.max(1, Math.floor(Number(maxConsecutiveReads) || DEFAULT_MAX_CONSECUTIVE_READS));
  const failureCap = Math.max(1, Math.floor(Number(maxConsecutiveFailures) || DEFAULT_MAX_CONSECUTIVE_FAILURES));
  const slowCapMs = Math.max(1, Math.floor(Number(slowToolThresholdMs) || DEFAULT_SLOW_TOOL_THRESHOLD_MS));
  const nowMs = typeof now === "number" && Number.isFinite(now) ? now : Date.now();

  let consecutiveReads = 0;
  let consecutiveFailures = 0;
  const stalledTools = [];

  for (let i = 0; i < list.length; i += 1) {
    const event = list[i] || {};
    const failed = isFailureEvent(event);
    const role = classifyEventRole(event, buildTestPatterns);
    if (failed) {
      consecutiveFailures += 1;
    } else if (role === "progress") {
      consecutiveFailures = 0;
      consecutiveReads = 0;
    } else if (role === "read") {
      consecutiveReads += 1;
    }

    if (!isEventActive(event, i, list.length)) continue;

    const cmd = extractCommand(event);
    if (cmd && isLegitimateLongCommand(cmd, buildTestPatterns)) continue;

    let elapsedMs = null;
    if (typeof event.durationMs === "number" && Number.isFinite(event.durationMs)) {
      elapsedMs = event.durationMs;
    } else {
      const startMs =
        parseTimestampMs(event.startedAt) ??
        parseTimestampMs(event.startTime) ??
        parseTimestampMs(event.ts) ??
        parseTimestampMs(event.timestamp);
      if (startMs !== null) {
        elapsedMs = Math.max(0, nowMs - startMs);
      }
    }

    if (elapsedMs !== null && elapsedMs >= slowCapMs) {
      stalledTools.push({
        index: i,
        tool: extractToolName(event) || "unknown",
        command: cmd || null,
        elapsedMs,
      });
    }
  }

  const alerts = [];
  if (consecutiveReads >= readCap) {
    alerts.push({
      code: "SILENT_SPIN",
      consecutiveReads,
      maxConsecutiveReads: readCap,
      hint: `Stop reading after ${consecutiveReads} consecutive reads; apply an edit or run a verification check.`,
    });
  }

  if (consecutiveFailures >= failureCap) {
    alerts.push({
      code: "REPEATED_TOOL_FAILURE",
      consecutiveFailures,
      maxConsecutiveFailures: failureCap,
      hint: `Stop retrying after ${consecutiveFailures} consecutive tool failures; inspect root cause or change approach.`,
    });
  }

  if (stalledTools.length > 0) {
    const first = stalledTools[0];
    alerts.push({
      code: "SLOW_TOOL_STALL",
      tool: first.tool,
      command: first.command,
      elapsedMs: first.elapsedMs,
      slowToolThresholdMs: slowCapMs,
      stalledCount: stalledTools.length,
      hint: `Tool ${first.tool} stalled for ${first.elapsedMs}ms; inspect, interrupt, or narrow scope.`,
    });
  }

  const codes = alerts.map((a) => a.code);
  const status = codes[0] || "OK";
  const hint = alerts.map((a) => a.hint).join(" ") || null;

  return {
    status,
    codes,
    alerts,
    consecutiveReads,
    maxConsecutiveReads: readCap,
    consecutiveFailures,
    maxConsecutiveFailures: failureCap,
    stalledTools,
    isSilentSpin: codes.includes("SILENT_SPIN"),
    isRepeatedFailure: codes.includes("REPEATED_TOOL_FAILURE"),
    isSlowToolStall: codes.includes("SLOW_TOOL_STALL"),
    hint,
  };
}

export function createSilentSpinWatchdog(config = {}) {
  const cfg = config && typeof config === "object" ? config : {};
  const maxEvents = Math.max(10, Math.min(MAX_EVENTS_CAP, Math.floor(Number(cfg.maxEvents) || 500)));
  const events = [];

  const evaluate = (now = Date.now()) =>
    evaluateAgentActivity({
      events,
      maxConsecutiveReads: cfg.maxConsecutiveReads,
      maxConsecutiveFailures: cfg.maxConsecutiveFailures,
      slowToolThresholdMs: cfg.slowToolThresholdMs,
      buildTestPatterns: cfg.buildTestPatterns,
      now,
    });

  const record = (event) => {
    if (event && typeof event === "object") {
      events.push(event);
      if (events.length > maxEvents) {
        events.splice(0, events.length - maxEvents);
      }
    }
    const evalNow =
      parseTimestampMs(event?.now) ??
      parseTimestampMs(event?.ts) ??
      parseTimestampMs(event?.timestamp) ??
      Date.now();
    return evaluate(evalNow);
  };

  return {
    record,
    recordEvent: record,
    evaluate,
    reset: () => {
      events.length = 0;
    },
    getEvents: () => events.slice(),
  };
}
