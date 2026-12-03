export const OFFICE_WIDTH = 960;
export const OFFICE_HEIGHT = 440;

export const HARNESS_THEME = {
  claude: { shirt: "#d97757", accent: "#b85c3e", short: "CL", screenTint: "#f4b59c" },
  "claude-3p": { shirt: "#c26243", accent: "#9d482d", short: "3P", screenTint: "#ee8d6a" },
  gemini: { shirt: "#2563eb", accent: "#1d4ed8", short: "GM", screenTint: "#93c5fd" },
  antigravity: { shirt: "#4f46e5", accent: "#4338ca", short: "AG", screenTint: "#a5b4fc" },
  hermes: { shirt: "#059669", accent: "#047857", short: "HM", screenTint: "#6ee7b7" },
  opencode: { shirt: "#0891b2", accent: "#0e7490", short: "OC", screenTint: "#67e8f9" },
  codex: { shirt: "#d97706", accent: "#b45309", short: "CX", screenTint: "#fcd34d" },
  other: { shirt: "#64748b", accent: "#475569", short: "AI", screenTint: "#cbd5e1" },
};

export const ACTIVITY_META = {
  coding: { label: "Coding", zone: "desk", badgeVariant: "info", tone: "#2563eb" },
  terminal: { label: "Terminal", zone: "desk", badgeVariant: "primary", tone: "#d97706" },
  thinking: { label: "Thinking", zone: "desk", badgeVariant: "success", tone: "#10b981" },
  meeting: { label: "In Meeting", zone: "meeting", badgeVariant: "info", tone: "#0891b2" },
  conflict: { label: "Conflict", zone: "desk", badgeVariant: "error", tone: "#ef4444" },
  waiting: { label: "Waiting", zone: "lounge", badgeVariant: "warning", tone: "#f59e0b" },
  idle: { label: "Idle", zone: "lounge", badgeVariant: "default", tone: "#64748b" },
  orphaned: { label: "Orphaned", zone: "lounge", badgeVariant: "warning", tone: "#f59e0b" },
  done: { label: "Finished", zone: "lounge", badgeVariant: "default", tone: "#64748b" },
};

const FINISHED_STATUSES = new Set(["done", "completed", "stale"]);
const FILE_EDIT_OPS = new Set(["edit", "write", "create", "move", "delete"]);
const STANDARD_DESK_COLS = [122, 328, 534];
const STANDARD_DESK_ROWS = [146, 326];
const OVERFLOW_DESK_COLS = [96, 250, 404, 558];
const MAX_VISUAL_DESKS = 8;
const MAX_VISUAL_MEETING = 4;
const MAX_VISUAL_LOUNGE = 4;

function basename(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return "";
  const parts = filePath.split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] || "";
}

function truncate(text, maxLen = 22) {
  const str = String(text || "").trim();
  if (!str) return "";
  if (str.length <= maxLen) return str;
  return `${str.slice(0, Math.max(1, maxLen - 1))}...`;
}

function memberSessionId(member) {
  if (typeof member === "string") return member;
  if (member && typeof member === "object") {
    return member.member_id || member.memberId || member.session_id || member.sessionId || member.agent_id || "";
  }
  return "";
}

function findConflictForSession(conflicts, sessionId) {
  if (!sessionId || !Array.isArray(conflicts)) return { conflict: null, conflictWith: null };
  for (const c of conflicts) {
    if (!c || typeof c !== "object") continue;
    const primary = c.session_id || c.sessionId || "";
    const other = c.otherSessionId || c.other_session_id || "";
    const holder = c.holderSessionId || c.holder_session_id || "";
    if (primary === sessionId) {
      return { conflict: c, conflictWith: other || holder || null };
    }
    if (other === sessionId || holder === sessionId) {
      return { conflict: c, conflictWith: primary || (other === sessionId ? holder : other) || null };
    }
  }
  return { conflict: null, conflictWith: null };
}

function findLatestEvent(events, claims, sessionId) {
  if (!sessionId) return null;
  const pool = [];
  if (Array.isArray(events)) pool.push(...events);
  if (Array.isArray(claims?.events)) pool.push(...claims.events);
  let latest = null;
  let latestTs = -1;
  for (const ev of pool) {
    if (!ev || typeof ev !== "object") continue;
    const sid = ev.session_id || ev.sessionId || "";
    if (sid !== sessionId) continue;
    const ts = Number(ev.ts || ev.created_at || 0);
    if (ts >= latestTs) {
      latestTs = ts;
      latest = ev;
    }
  }
  return latest;
}

function findSessionClaims(agent, claims, sessionId) {
  if (Array.isArray(agent?.claims) && agent.claims.length > 0) {
    return agent.claims;
  }
  if (!sessionId) return [];
  const rows = Array.isArray(claims?.claims) ? claims.claims : [];
  return rows.filter((row) => (row?.session_id || row?.sessionId) === sessionId);
}

function findOpenRoom(rooms, sessionId, now) {
  if (!sessionId || !Array.isArray(rooms)) return null;
  let fallbackRoom = null;
  for (const room of rooms) {
    if (!room || room.status === "closed") continue;
    const members = Array.isArray(room.members) ? room.members : [];
    const joined = members.some((m) => memberSessionId(m) === sessionId);
    if (!joined) continue;
    const msgs = Array.isArray(room.messages) ? room.messages : [];
    const latestMsgTs = msgs.length > 0
      ? Math.max(0, ...msgs.map((m) => Number(m?.ts || m?.created_at || 0)))
      : 0;
    const lastMsgTs = Math.max(
      latestMsgTs,
      Number(room.last_message_at || room.updated_at || room.created_at || 0)
    );
    if (lastMsgTs > 0 && now - lastMsgTs <= 180000) {
      return room;
    }
    if (!fallbackRoom) fallbackRoom = room;
  }
  return fallbackRoom;
}

export function deriveAgentActivity(
  agent,
  { events = [], claims = null, conflicts = [], rooms = [], now = Date.now() } = {}
) {
  const sessionId = agent?.session_id || agent?.sessionId || "";
  const status = String(agent?.status || "active").toLowerCase();
  const lastEvent = findLatestEvent(events, claims, sessionId);
  const sessionClaims = findSessionClaims(agent, claims, sessionId);
  const { conflict, conflictWith } = findConflictForSession(conflicts, sessionId);
  const openRoom = findOpenRoom(rooms, sessionId, now);

  const eventTs = Number(lastEvent?.ts || lastEvent?.created_at || 0);
  const heartbeatTs = Number(agent?.last_heartbeat || 0);
  const refTs = Math.max(eventTs, heartbeatTs);
  const recencySec = refTs > 0 ? Math.max(0, Math.floor((now - refTs) / 1000)) : null;

  const makeResult = (mode, bubble, extra = {}) => {
    const meta = ACTIVITY_META[mode] || ACTIVITY_META.thinking;
    return {
      mode,
      label: meta.label,
      zone: meta.zone,
      bubble,
      targetFile: extra.targetFile || null,
      room: extra.room || null,
      conflictWith: extra.conflictWith || null,
      lastEvent,
      claimCount: sessionClaims.length,
      recencySec,
    };
  };

  if (FINISHED_STATUSES.has(status)) {
    return makeResult("done", status === "stale" ? "Stale" : "Done");
  }

  if (status === "orphaned") {
    return makeResult("orphaned", "Disconnected");
  }

  if (conflict) {
    const targetFile = conflict.path || conflict.file || null;
    const name = basename(targetFile) || "conflict";
    return makeResult("conflict", `! ${truncate(name, 20)}`, {
      targetFile,
      conflictWith,
    });
  }

  const eventFresh = eventTs > 0 && now - eventTs <= 35000;
  const toolName = String(lastEvent?.tool || "");
  if (eventFresh && (lastEvent?.op === "bash_rm" || /bash|shell|terminal|exec/i.test(toolName))) {
    const targetFile = lastEvent?.path || null;
    const label = basename(targetFile) || toolName || "shell";
    return makeResult("terminal", `>_ ${truncate(label, 19)}`, { targetFile });
  }

  const editingClaim = sessionClaims.find((c) => c?.kind === "editing" && c?.path);
  const heartbeatFresh = heartbeatTs > 0 && now - heartbeatTs <= 120000;
  if (
    (eventFresh && FILE_EDIT_OPS.has(String(lastEvent?.op || "").toLowerCase())) ||
    (editingClaim && heartbeatFresh && status === "active")
  ) {
    const isFreshEdit = eventFresh && FILE_EDIT_OPS.has(String(lastEvent?.op || "").toLowerCase());
    const targetFile = (isFreshEdit ? lastEvent?.path : null) || editingClaim?.path || lastEvent?.path || null;
    return makeResult("coding", truncate(basename(targetFile) || "Editing", 22), {
      targetFile,
    });
  }

  if (openRoom) {
    return makeResult("meeting", truncate(openRoom.topic || "Meeting", 22), {
      room: openRoom,
    });
  }

  if (status === "waiting") {
    return makeResult("waiting", "Waiting");
  }

  if (status === "idle") {
    return makeResult("idle", "Idle");
  }

  return makeResult("thinking", truncate(agent?.task || "Working", 22));
}

function buildDeskSlots(deskCount) {
  const cols = deskCount <= 6 ? STANDARD_DESK_COLS : OVERFLOW_DESK_COLS;
  const slots = [];
  for (const y of STANDARD_DESK_ROWS) {
    for (const x of cols) {
      slots.push({ x, y });
    }
  }
  return slots;
}

function buildMeetingPositions(count) {
  const capped = Math.min(count, MAX_VISUAL_MEETING);
  if (capped <= 0) return [];
  if (capped === 1) return [{ x: 712, y: 140 }];
  if (capped === 2) return [{ x: 712, y: 140 }, { x: 880, y: 140 }];
  return [
    { x: 710, y: 100 },
    { x: 882, y: 100 },
    { x: 710, y: 180 },
    { x: 882, y: 180 },
  ].slice(0, capped);
}

function buildLoungePositions(count) {
  const capped = Math.min(count, MAX_VISUAL_LOUNGE);
  if (capped <= 0) return [];
  if (capped <= 2) {
    return [{ x: 738, y: 368 }, { x: 854, y: 368 }].slice(0, capped);
  }
  if (capped === 3) {
    return [
      { x: 702, y: 368 },
      { x: 796, y: 368 },
      { x: 890, y: 368 },
    ];
  }
  return [
    { x: 688, y: 368 },
    { x: 760, y: 368 },
    { x: 832, y: 368 },
    { x: 904, y: 368 },
  ];
}

export function deriveContextTelemetry(agent) {
  const rawPct = Number(agent?.context_pct ?? agent?.contextPct);
  const tokens = Number(agent?.context_tokens ?? agent?.contextTokens ?? 0);
  const limit = Number(agent?.context_limit ?? agent?.contextLimit ?? 0);
  const computedPct =
    Number.isFinite(rawPct) && rawPct >= 0
      ? rawPct
      : limit > 0 && tokens >= 0
        ? (tokens / limit) * 100
        : 0;
  const contextPct = Math.min(100, Math.max(0, Math.round(computedPct)));
  const contextTone =
    contextPct >= 75 ? "#ef4444" : contextPct >= 55 ? "#f59e0b" : "#10b981";
  const spendUsd = Number.isFinite(Number(agent?.spend_usd ?? agent?.spendUsd))
    ? Math.max(0, Number(agent?.spend_usd ?? agent?.spendUsd))
    : 0;
  const cacheHitPct = Number.isFinite(Number(agent?.cache_hit_pct ?? agent?.cacheHitPct))
    ? Math.min(100, Math.max(0, Number(agent?.cache_hit_pct ?? agent?.cacheHitPct)))
    : 0;
  return { contextPct, contextTone, spendUsd, cacheHitPct };
}

export function buildBeamGeometry(w, partner) {
  const mx = Math.round((w.x + partner.x) / 2);
  const my = Math.round((w.y + partner.y) / 2);
  const sameRow = Math.abs(w.y - partner.y) < 30;
  let controlX = mx;
  let controlY = my;
  if (sameRow && w.y < 230) {
    controlY = 302;
  } else if (sameRow && w.y >= 230) {
    controlY = 154;
  } else {
    controlX = mx + (mx < 328 ? -46 : 46);
    controlY = 236;
  }
  const labelX = Math.round(0.25 * w.x + 0.5 * controlX + 0.25 * partner.x);
  const labelY = Math.round(0.25 * w.y + 0.5 * controlY + 0.25 * partner.y);
  return { controlX, controlY, labelX, labelY };
}

export function computeOfficeScene({
  agents = [],
  claims = null,
  events = [],
  conflicts = [],
  rooms = [],
  now = Date.now(),
  showFinished = false,
} = {}) {
  const safeAgents = Array.isArray(agents) ? agents : [];
  const visibleAgents = [];
  let hiddenFinishedCount = 0;

  for (const agent of safeAgents) {
    const status = String(agent?.status || "active").toLowerCase();
    if (!showFinished && FINISHED_STATUSES.has(status)) {
      hiddenFinishedCount++;
      continue;
    }
    visibleAgents.push(agent);
  }

  const enriched = visibleAgents.map((agent, index) => {
    const sessionId = agent?.session_id || agent?.sessionId || `agent-${index}`;
    const harnessKey = String(agent?.harness || "other").toLowerCase();
    const theme = HARNESS_THEME[harnessKey] || HARNESS_THEME.other;
    const activity = deriveAgentActivity(agent, { events, claims, conflicts, rooms, now });
    const telemetry = deriveContextTelemetry(agent);
    return {
      sessionId,
      agent,
      harness: harnessKey,
      theme,
      activity,
      telemetry,
    };
  });

  const deskGroup = enriched.filter((w) => w.activity.zone === "desk");
  const meetingGroup = enriched.filter((w) => w.activity.zone === "meeting");
  const loungeGroup = enriched.filter((w) => w.activity.zone === "lounge");

  const visibleDeskGroup = deskGroup.slice(0, MAX_VISUAL_DESKS);
  const visibleMeetingGroup = meetingGroup.slice(0, MAX_VISUAL_MEETING);
  const visibleLoungeGroup = loungeGroup.slice(0, MAX_VISUAL_LOUNGE);

  const overflowCounts = {
    desk: Math.max(0, deskGroup.length - MAX_VISUAL_DESKS),
    meeting: Math.max(0, meetingGroup.length - MAX_VISUAL_MEETING),
    lounge: Math.max(0, loungeGroup.length - MAX_VISUAL_LOUNGE),
  };

  const deskSlots = buildDeskSlots(visibleDeskGroup.length);
  const meetingPositions = buildMeetingPositions(visibleMeetingGroup.length);
  const loungePositions = buildLoungePositions(visibleLoungeGroup.length);

  const workers = [];
  const desks = deskSlots.map((slot, idx) => {
    const worker = visibleDeskGroup[idx] || null;
    if (worker) {
      workers.push({
        ...worker,
        x: slot.x - 16,
        y: slot.y,
        deskX: slot.x,
        deskY: slot.y,
        compact: false,
        dense: false,
        slotIndex: idx,
      });
    }
    return {
      id: `desk-${idx}`,
      x: slot.x,
      y: slot.y,
      occupied: Boolean(worker),
      workerSessionId: worker?.sessionId || null,
      mode: worker?.activity?.mode || null,
      screenTint: worker?.theme?.screenTint || null,
    };
  });

  visibleMeetingGroup.forEach((worker, idx) => {
    const pos = meetingPositions[idx];
    workers.push({
      ...worker,
      x: pos.x,
      y: pos.y,
      compact: true,
      dense: false,
      slotIndex: idx,
    });
  });

  visibleLoungeGroup.forEach((worker, idx) => {
    const pos = loungePositions[idx];
    workers.push({
      ...worker,
      x: pos.x,
      y: pos.y,
      compact: true,
      dense: visibleLoungeGroup.length >= 4,
      slotIndex: idx,
    });
  });

  const workerById = new Map(workers.map((w) => [w.sessionId, w]));
  const beamSeen = new Set();
  const conflictBeams = [];

  for (const w of workers) {
    if (w.activity.mode !== "conflict") continue;
    let partner = w.activity.conflictWith ? workerById.get(w.activity.conflictWith) : null;
    if (!partner && w.activity.targetFile) {
      partner = workers.find(
        (other) =>
          other.sessionId !== w.sessionId &&
          other.activity.mode === "conflict" &&
          other.activity.targetFile === w.activity.targetFile
      );
    }
    if (!partner || partner.sessionId === w.sessionId) continue;
    const key = [w.sessionId, partner.sessionId].sort().join("|");
    if (beamSeen.has(key)) continue;
    beamSeen.add(key);
    const geom = buildBeamGeometry(w, partner);
    conflictBeams.push({
      id: key,
      sessionA: w.sessionId,
      sessionB: partner.sessionId,
      x1: w.x,
      y1: w.y,
      x2: partner.x,
      y2: partner.y,
      ...geom,
      file: w.activity.targetFile || partner.activity.targetFile || "conflict",
    });
  }

  const activeRooms = (Array.isArray(rooms) ? rooms : []).filter(
    (r) => r && r.status !== "closed"
  );

  const conflictFiles = new Set(conflictBeams.map((b) => b.file).filter(Boolean)).size;
  const counts = {
    total: workers.length,
    working: deskGroup.length,
    meeting: meetingGroup.length,
    lounge: loungeGroup.length,
    conflict: workers.filter((w) => w.activity.mode === "conflict").length,
    conflictPairs: conflictBeams.length,
    conflictFiles,
  };

  return {
    width: OFFICE_WIDTH,
    height: OFFICE_HEIGHT,
    desks,
    workers,
    conflictBeams,
    activeRooms,
    counts,
    overflowCounts,
    hiddenFinishedCount,
  };
}

export function buildPreviewSceneData(now = Date.now()) {
  const projectRoot = "/workspace/9router";
  const agents = [
    {
      session_id: "demo-claude",
      harness: "claude",
      model: "claude-sonnet-4",
      status: "active",
      task: "Refactor agent-board-hook.py",
      project_root: projectRoot,
      branch: "feat/agent-office",
      last_heartbeat: now - 3000,
      context_pct: 42,
      spend_usd: 0.012,
      cache_hit_pct: 78,
      claims: [{ kind: "editing", path: "scripts/agent-board-hook.py" }],
    },
    {
      session_id: "demo-gemini",
      harness: "gemini",
      model: "gemini-2.5-pro",
      status: "active",
      task: "Update native-agents route",
      project_root: projectRoot,
      branch: "feat/agent-office",
      last_heartbeat: now - 5000,
      context_pct: 68,
      spend_usd: 0.024,
      cache_hit_pct: 54,
      claims: [{ kind: "editing", path: "src/app/api/native-agents/route.js" }],
    },
    {
      session_id: "demo-hermes",
      harness: "hermes",
      model: "hermes-4",
      status: "active",
      task: "Review token budget plan",
      project_root: projectRoot,
      branch: "feat/agent-office",
      last_heartbeat: now - 12000,
      context_pct: 82,
      spend_usd: 0.031,
      cache_hit_pct: 61,
      claims: [],
    },
    {
      session_id: "demo-codex",
      harness: "codex",
      model: "codex-mini",
      status: "idle",
      task: "Standby for test run",
      project_root: projectRoot,
      branch: "feat/agent-office",
      last_heartbeat: now - 45000,
      claims: [],
    },
  ];

  const events = [
    {
      session_id: "demo-claude",
      op: "edit",
      tool: "Edit",
      path: "scripts/agent-board-hook.py",
      ts: now - 4000,
    },
  ];

  const conflicts = [
    {
      session_id: "demo-gemini",
      otherSessionId: "demo-claude",
      path: "src/app/api/native-agents/route.js",
      reason: "claimed",
    },
  ];

  const rooms = [
    {
      id: "room-demo-1",
      topic: "Auth & Guard Spec",
      status: "open",
      members: ["demo-hermes"],
      last_message_at: now - 20000,
    },
  ];

  return {
    agents,
    claims: { claims: [], events },
    events,
    conflicts,
    rooms,
  };
}
