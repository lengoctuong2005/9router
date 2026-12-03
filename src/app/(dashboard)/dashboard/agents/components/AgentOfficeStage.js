"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import { Badge, Button, Card } from "@/shared/components";
import {
  STATUS_META,
  formatRelativeTime,
  getHarnessLabel,
  projectLabel,
  shortPath,
} from "./boardUtils";
import {
  ACTIVITY_META,
  OFFICE_HEIGHT,
  OFFICE_WIDTH,
  buildPreviewSceneData,
  computeOfficeScene,
} from "./officeLayout";

function clampPillX(workerX, pillWidth) {
  const half = pillWidth / 2;
  const minCenter = half + 8;
  const maxCenter = OFFICE_WIDTH - half - 8;
  if (workerX < minCenter) return minCenter - workerX;
  if (workerX > maxCenter) return maxCenter - workerX;
  return 0;
}

function shortSessionTail(sessionId) {
  const s = String(sessionId || "");
  if (s.length <= 4) return s;
  return s.slice(-4);
}

function formatNameplate(harness, sessionId, rectWidth, shortTag) {
  const tail = shortSessionTail(sessionId);
  if (rectWidth <= 70) {
    return `${shortTag || "AI"} · ${tail}`;
  }
  const maxPrefix = rectWidth >= 100 ? 9 : 6;
  const raw = getHarnessLabel(harness).split(/\s+/)[0] || shortTag || "AI";
  const prefix = raw.length <= maxPrefix ? raw : raw.slice(0, maxPrefix);
  return `${prefix} · ${tail}`;
}

function clampBubbleText(text, maxChars) {
  const s = String(text || "").trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(1, maxChars - 1))}…`;
}

function shortFileBase(filePath) {
  if (!filePath) return "";
  const parts = String(filePath).split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] || String(filePath);
}

function DeskStation({ desk }) {
  const isCoding = desk.mode === "coding" || desk.mode === "conflict";
  const isTerminal = desk.mode === "terminal";
  const tint = desk.screenTint || "#93c5fd";

  return (
    <g transform={`translate(${desk.x}, ${desk.y})`}>
      <rect
        x={-28}
        y={-24}
        width={24}
        height={22}
        rx={5}
        fill="var(--color-surface-3)"
        stroke="var(--color-border)"
        strokeWidth={1}
        opacity={0.75}
      />

      <rect
        x={-62}
        y={-4}
        width={124}
        height={22}
        rx={6}
        fill="var(--color-surface)"
        stroke="var(--color-border)"
        strokeWidth={1.25}
      />
      <rect
        x={-58}
        y={12}
        width={116}
        height={4}
        rx={2}
        fill="var(--color-surface-3)"
        opacity={0.65}
      />

      <rect
        x={14}
        y={-36}
        width={44}
        height={28}
        rx={4}
        fill="var(--color-surface-3)"
        stroke="var(--color-border)"
        strokeWidth={1.2}
      />
      <rect
        x={17}
        y={-33}
        width={38}
        height={22}
        rx={2}
        fill={desk.occupied ? "#18181b" : "var(--color-surface-2)"}
      />
      <rect x={32} y={-8} width={8} height={5} fill="var(--color-border)" />

      {desk.occupied ? (
        isTerminal ? (
          <g>
            <rect x={20} y={-29} width={16} height={2.5} rx={1} fill="#22c55e" />
            <rect x={20} y={-24} width={10} height={2.5} rx={1} fill="#94a3b8" />
            <rect
              x={32}
              y={-24}
              width={4}
              height={3}
              fill="#22c55e"
              className="agent-office-cursor"
            />
          </g>
        ) : isCoding ? (
          <g>
            <rect
              x={20}
              y={-30}
              width={26}
              height={2.5}
              rx={1}
              fill={tint}
              className="agent-office-code-bar"
            />
            <rect
              x={20}
              y={-25}
              width={20}
              height={2.5}
              rx={1}
              fill="#94a3b8"
              className="agent-office-code-bar"
            />
            <rect
              x={20}
              y={-20}
              width={28}
              height={2.5}
              rx={1}
              fill={tint}
              opacity={0.75}
              className="agent-office-code-bar"
            />
          </g>
        ) : (
          <rect x={22} y={-25} width={24} height={3} rx={1.5} fill={tint} opacity={0.45} />
        )
      ) : (
        <rect
          x={24}
          y={-25}
          width={20}
          height={2.5}
          rx={1.25}
          fill="var(--color-border)"
          opacity={0.75}
        />
      )}

      <rect
        x={-26}
        y={1}
        width={30}
        height={8}
        rx={2}
        fill="var(--color-surface-2)"
        stroke="var(--color-border)"
        strokeWidth={0.9}
      />

      <g transform="translate(-52, -3)">
        <rect x={-4} y={0} width={8} height={7} rx={2} fill="var(--color-surface-3)" stroke="var(--color-border)" strokeWidth={0.9} />
        <circle cx={-2} cy={-2} r={2.8} fill="#10b981" opacity={0.75} />
        <circle cx={2.2} cy={-2.5} r={2.4} fill="#059669" opacity={0.8} />
      </g>

      <g transform="translate(-41, 4)">
        <circle cx={0} cy={0} r={3.6} fill="var(--color-surface-2)" stroke="var(--color-border)" strokeWidth={0.9} />
        <circle cx={0} cy={0} r={1.9} fill="#78350f" opacity={0.75} />
      </g>
    </g>
  );
}

DeskStation.propTypes = {
  desk: PropTypes.shape({
    id: PropTypes.string.isRequired,
    x: PropTypes.number.isRequired,
    y: PropTypes.number.isRequired,
    occupied: PropTypes.bool.isRequired,
    mode: PropTypes.string,
    screenTint: PropTypes.string,
  }).isRequired,
};

function WorkerAvatar({ worker, isSelected, onSelect }) {
  const { sessionId, harness, theme, activity, telemetry, x, y, compact, dense } = worker;
  const mode = activity.mode;
  const meta = ACTIVITY_META[mode] || ACTIVITY_META.thinking;
  const isWorking = mode === "coding" || mode === "terminal";
  const isSleepy = mode === "idle" || mode === "done";
  const isConflict = mode === "conflict";
  const isMeeting = mode === "meeting";
  const isWaiting = mode === "waiting";
  const isOrphaned = mode === "orphaned";
  const isDesk = !compact;
  const contextPct = Number(telemetry?.contextPct || 0);
  const contextTone = telemetry?.contextTone || "#10b981";
  const ringR = isDesk ? 23.5 : 21;
  const ringCy = isDesk ? -14 : -2;
  const ringCirc = 2 * Math.PI * ringR;
  const ringFill = (Math.min(100, Math.max(0, contextPct)) / 100) * ringCirc;

  const maxPillWidth = isDesk ? 138 : dense ? 66 : 82;
  const maxBubbleChars = isDesk ? 20 : dense ? 8 : 11;
  const bubbleText = clampBubbleText(activity.bubble, maxBubbleChars);
  const pillWidth = Math.min(maxPillWidth, Math.max(46, bubbleText.length * 5.6 + 20));
  const pillBaseX = isDesk ? 16 : 0;
  const pillOffsetX = clampPillX(x + pillBaseX, pillWidth);
  const bodyMotionClass = isWorking
    ? "agent-office-bob-work"
    : "agent-office-bob-idle";

  const nameplateWidth = isDesk ? 104 : dense ? 68 : 80;
  const nameplateText = formatNameplate(harness, sessionId, nameplateWidth, theme?.short);

  const handleKeyDown = (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelect(sessionId);
    }
  };

  if (isDesk) {
    return (
      <g
        className="agent-office-worker"
        style={{ transform: `translate(${x}px, ${y}px)` }}
        role="button"
        tabIndex={0}
        aria-label={`${getHarnessLabel(harness)} ${sessionId}: ${meta.label}`}
        aria-pressed={isSelected}
        onClick={() => onSelect(sessionId)}
        onKeyDown={handleKeyDown}
      >
        {contextPct > 0 && (
          <g>
            <circle
              cx={0}
              cy={ringCy}
              r={ringR}
              fill="none"
              stroke="var(--color-border)"
              strokeOpacity={0.35}
              strokeWidth={2}
            />
            <circle
              cx={0}
              cy={ringCy}
              r={ringR}
              fill="none"
              stroke={contextTone}
              strokeWidth={2.2}
              strokeLinecap="round"
              strokeDasharray={`${ringFill} ${ringCirc}`}
              transform={`rotate(-90 0 ${ringCy})`}
            />
          </g>
        )}

        {isSelected && (
          <circle
            cx={0}
            cy={-14}
            r={22}
            fill="none"
            stroke="var(--color-primary)"
            strokeWidth={2}
            strokeDasharray="4 3"
          />
        )}

        {isConflict && (
          <circle
            cx={0}
            cy={-14}
            r={20}
            fill="#ef4444"
            fillOpacity={0.14}
            stroke="#ef4444"
            strokeWidth={1.6}
          />
        )}

        <g className={bodyMotionClass} opacity={isOrphaned ? 0.65 : 1}>
          <rect
            x={-11}
            y={-11}
            width={22}
            height={15}
            rx={4}
            fill={theme.shirt}
            stroke={theme.accent}
            strokeWidth={1.2}
          />

          <text
            x={0}
            y={-1}
            textAnchor="middle"
            fontSize="7"
            fontWeight="700"
            fill="#ffffff"
            letterSpacing="0.4"
          >
            {theme.short}
          </text>

          <circle
            cx={0}
            cy={-22}
            r={10}
            fill="#fde6d2"
            stroke="var(--color-border)"
            strokeWidth={1.1}
          />

          <path
            d="M -10 -24 C -9 -33, 9 -33, 10 -24 C 5 -28, -5 -28, -10 -24 Z"
            fill={theme.accent}
          />

          {(harness === "claude" || harness === "claude-3p" || harness === "antigravity") && (
            <g>
              <path
                d="M -11 -22 C -11 -31, 11 -31, 11 -22"
                fill="none"
                stroke="var(--color-text-muted)"
                strokeWidth={1.5}
              />
              <rect x={-12.5} y={-24} width={2.8} height={4.5} rx={1.4} fill="var(--color-text-main)" />
              <rect x={9.7} y={-24} width={2.8} height={4.5} rx={1.4} fill="var(--color-text-main)" />
            </g>
          )}

          {isSleepy ? (
            <g stroke="#1e293b" strokeWidth={1.3} fill="none" strokeLinecap="round">
              <path d="M -4.5 -22 Q -3 -20.5 -1.5 -22" />
              <path d="M 1.5 -22 Q 3 -20.5 4.5 -22" />
            </g>
          ) : (
            <g className="agent-office-blink">
              <circle cx={-3.5} cy={-22} r={isConflict ? 1.7 : 1.3} fill="#1e293b" />
              <circle cx={3.5} cy={-22} r={isConflict ? 1.7 : 1.3} fill="#1e293b" />
            </g>
          )}

          {isConflict ? (
            <path d="M -2.8 -17.5 Q 0 -19 2.8 -17.5" stroke="#991b1b" strokeWidth={1.2} fill="none" />
          ) : (
            <path d="M -2.2 -18 Q 0 -16.5 2.2 -18" stroke="#7c2d12" strokeWidth={1} fill="none" />
          )}

          <circle
            cx={-8}
            cy={4}
            r={2.8}
            fill="#fde6d2"
            stroke={theme.accent}
            strokeWidth={0.9}
            className={isWorking ? "agent-office-hand-left" : undefined}
          />
          <circle
            cx={8}
            cy={4}
            r={2.8}
            fill="#fde6d2"
            stroke={theme.accent}
            strokeWidth={0.9}
            className={isWorking ? "agent-office-hand-right" : undefined}
          />
        </g>

        {mode === "thinking" && (
          <g transform="translate(-24, -36)">
            <circle cx={0} cy={0} r={1.8} fill={meta.tone} className="agent-office-dot-1" />
            <circle cx={5.5} cy={0} r={1.8} fill={meta.tone} className="agent-office-dot-2" />
            <circle cx={11} cy={0} r={1.8} fill={meta.tone} className="agent-office-dot-3" />
          </g>
        )}

        {isConflict && (
          <g transform="translate(-16, -28)">
            <circle cx={0} cy={0} r={6.5} fill="#ef4444" />
            <text x={0} y={3} textAnchor="middle" fontSize="9" fontWeight="800" fill="#ffffff">
              !
            </text>
          </g>
        )}

        {isOrphaned && (
          <g transform="translate(-16, -28)">
            <circle cx={0} cy={0} r={6} fill="#f59e0b" />
            <line x1={-2.5} y1={2.5} x2={2.5} y2={-2.5} stroke="#ffffff" strokeWidth={1.6} strokeLinecap="round" />
          </g>
        )}

        <g transform={`translate(${16 + pillOffsetX}, -50)`}>
          <rect
            x={-pillWidth / 2}
            y={-8.5}
            width={pillWidth}
            height={17}
            rx={8.5}
            fill="var(--color-surface)"
            stroke={isConflict ? "#ef4444" : "var(--color-border)"}
            strokeWidth={1.1}
          />
          <circle cx={-pillWidth / 2 + 8.5} cy={0} r={2.8} fill={meta.tone} />
          <text
            x={-pillWidth / 2 + 15}
            y={3.2}
            fontSize="9"
            fontWeight="600"
            fill="var(--color-text-main)"
          >
            {bubbleText}
          </text>
        </g>

        <g transform="translate(16, 30)">
          <rect
            x={-nameplateWidth / 2}
            y={-7}
            width={nameplateWidth}
            height={14}
            rx={4}
            fill="var(--color-surface)"
            fillOpacity={0.94}
            stroke="var(--color-border-subtle)"
            strokeWidth={0.9}
          />
          <text
            x={0}
            y={2.5}
            textAnchor="middle"
            fontSize="8.5"
            fontWeight="600"
            fill="var(--color-text-main)"
          >
            {nameplateText}
          </text>
        </g>
      </g>
    );
  }

  return (
    <g
      className="agent-office-worker"
      style={{ transform: `translate(${x}px, ${y}px)` }}
      role="button"
      tabIndex={0}
      aria-label={`${getHarnessLabel(harness)} ${sessionId}: ${meta.label}`}
      aria-pressed={isSelected}
      onClick={() => onSelect(sessionId)}
      onKeyDown={handleKeyDown}
    >
      {contextPct > 0 && (
        <g>
          <circle
            cx={0}
            cy={ringCy}
            r={ringR}
            fill="none"
            stroke="var(--color-border)"
            strokeOpacity={0.35}
            strokeWidth={2}
          />
          <circle
            cx={0}
            cy={ringCy}
            r={ringR}
            fill="none"
            stroke={contextTone}
            strokeWidth={2.2}
            strokeLinecap="round"
            strokeDasharray={`${ringFill} ${ringCirc}`}
            transform={`rotate(-90 0 ${ringCy})`}
          />
        </g>
      )}

      {isSelected && (
        <circle
          cx={0}
          cy={-2}
          r={20}
          fill="none"
          stroke="var(--color-primary)"
          strokeWidth={2}
          strokeDasharray="4 3"
        />
      )}

      {isConflict && (
        <circle
          cx={0}
          cy={-2}
          r={19}
          fill="#ef4444"
          fillOpacity={0.14}
          stroke="#ef4444"
          strokeWidth={1.5}
        />
      )}

      <ellipse cx={0} cy={13} rx={12} ry={3.5} fill="#000000" opacity={0.12} />

      <g className={bodyMotionClass} opacity={isOrphaned ? 0.65 : 1}>
        <path
          d="M -10 12 C -10 0, -7 -2, 0 -2 C 7 -2, 10 0, 10 12 Z"
          fill={theme.shirt}
          stroke={theme.accent}
          strokeWidth={1.1}
        />

        <text
          x={0}
          y={8}
          textAnchor="middle"
          fontSize="6.5"
          fontWeight="700"
          fill="#ffffff"
          letterSpacing="0.3"
        >
          {theme.short}
        </text>

        <circle
          cx={0}
          cy={-11}
          r={8.5}
          fill="#fde6d2"
          stroke="var(--color-border)"
          strokeWidth={1}
        />

        <path
          d="M -8.5 -12.5 C -7.5 -20.5, 7.5 -20.5, 8.5 -12.5 C 4 -16, -4 -16, -8.5 -12.5 Z"
          fill={theme.accent}
        />

        {(harness === "claude" || harness === "claude-3p" || harness === "antigravity") && (
          <g>
            <path
              d="M -9.5 -11 C -9.5 -19.5, 9.5 -19.5, 9.5 -11"
              fill="none"
              stroke="var(--color-text-muted)"
              strokeWidth={1.3}
            />
            <rect x={-11} y={-13} width={2.4} height={4} rx={1.2} fill="var(--color-text-main)" />
            <rect x={8.6} y={-13} width={2.4} height={4} rx={1.2} fill="var(--color-text-main)" />
          </g>
        )}

        {isSleepy ? (
          <g stroke="#1e293b" strokeWidth={1.2} fill="none" strokeLinecap="round">
            <path d="M -4 -11 Q -2.8 -9.8 -1.6 -11" />
            <path d="M 1.6 -11 Q 2.8 -9.8 4 -11" />
          </g>
        ) : (
          <g className="agent-office-blink">
            <circle cx={-3} cy={-11} r={isConflict ? 1.5 : 1.2} fill="#1e293b" />
            <circle cx={3} cy={-11} r={isConflict ? 1.5 : 1.2} fill="#1e293b" />
          </g>
        )}

        <path d="M -2 -7.5 Q 0 -6.3 2 -7.5" stroke="#7c2d12" strokeWidth={1} fill="none" />

        <circle
          cx={-9}
          cy={5}
          r={2.5}
          fill="#fde6d2"
          stroke={theme.accent}
          strokeWidth={0.8}
        />
        <circle
          cx={9}
          cy={isMeeting ? 2 : 5}
          r={2.5}
          fill="#fde6d2"
          stroke={theme.accent}
          strokeWidth={0.8}
        />

        {isWaiting && (
          <rect
            x={8}
            y={4}
            width={5}
            height={6}
            rx={1.2}
            fill="var(--color-surface)"
            stroke="var(--color-border)"
            strokeWidth={0.9}
          />
        )}
      </g>

      {mode === "idle" && (
        <g className="agent-office-zzz" fill="var(--color-text-muted)" fontWeight="700">
          <text x={10} y={-15} fontSize="7.5">z</text>
          <text x={15} y={-20} fontSize="9">Z</text>
        </g>
      )}

      {isOrphaned && (
        <g transform="translate(12, -16)">
          <circle cx={0} cy={0} r={5.5} fill="#f59e0b" />
          <line x1={-2.2} y1={2.2} x2={2.2} y2={-2.2} stroke="#ffffff" strokeWidth={1.5} strokeLinecap="round" />
        </g>
      )}

      <g transform={`translate(${pillOffsetX}, -29)`}>
        <rect
          x={-pillWidth / 2}
          y={-7}
          width={pillWidth}
          height={15}
          rx={7.5}
          fill="var(--color-surface)"
          stroke={isConflict ? "#ef4444" : "var(--color-border)"}
          strokeWidth={1}
        />
        <circle cx={-pillWidth / 2 + 7.5} cy={0.5} r={2.5} fill={meta.tone} />
        <text
          x={-pillWidth / 2 + 13.5}
          y={3}
          fontSize="8.2"
          fontWeight="600"
          fill="var(--color-text-main)"
        >
          {bubbleText}
        </text>
      </g>

      <g transform="translate(0, 22)">
        <rect
          x={-nameplateWidth / 2}
          y={-6}
          width={nameplateWidth}
          height={13}
          rx={3.5}
          fill="var(--color-surface)"
          fillOpacity={0.94}
          stroke="var(--color-border-subtle)"
          strokeWidth={0.9}
        />
        <text
          x={0}
          y={2.5}
          textAnchor="middle"
          fontSize="7.8"
          fontWeight="600"
          fill="var(--color-text-main)"
        >
          {nameplateText}
        </text>
      </g>
    </g>
  );
}

WorkerAvatar.propTypes = {
  worker: PropTypes.shape({
    sessionId: PropTypes.string.isRequired,
    harness: PropTypes.string.isRequired,
    theme: PropTypes.object.isRequired,
    activity: PropTypes.object.isRequired,
    x: PropTypes.number.isRequired,
    y: PropTypes.number.isRequired,
    compact: PropTypes.bool,
    dense: PropTypes.bool,
  }).isRequired,
  isSelected: PropTypes.bool.isRequired,
  onSelect: PropTypes.func.isRequired,
};

export default function AgentOfficeStage({
  agents,
  claims,
  events,
  conflicts,
  rooms,
  now,
  onAction = null,
  shadowBackups = [],
  selectedProject = "",
}) {
  const [selectedId, setSelectedId] = useState(null);
  const [selectedBeamId, setSelectedBeamId] = useState(null);
  const [showFinished, setShowFinished] = useState(false);
  const [demoMode, setDemoMode] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [tickNow, setTickNow] = useState(() => now || Date.now());
  const [steeringText, setSteeringText] = useState("");
  const [modelInput, setModelInput] = useState("");
  const [actionBusy, setActionBusy] = useState(false);
  const [actionFeedback, setActionFeedback] = useState("");
  const [queueOpen, setQueueOpen] = useState(false);
  const [queueTasks, setQueueTasks] = useState([]);
  const [queueTitle, setQueueTitle] = useState("");
  const [queueAllowedDirs, setQueueAllowedDirs] = useState("");
  const [queueBusy, setQueueBusy] = useState(false);
  const [queueStatusMsg, setQueueStatusMsg] = useState("");

  const loadQueue = useCallback(async () => {
    try {
      const qs = selectedProject ? `?projectRoot=${encodeURIComponent(selectedProject)}` : "";
      const res = await fetch(`/api/native-agents/queue${qs}`, {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!res.ok) return;
      const body = await res.json().catch(() => null);
      if (Array.isArray(body?.tasks)) {
        setQueueTasks(body.tasks);
      }
    } catch {
    }
  }, [selectedProject]);

  useEffect(() => {
    const id = setTimeout(() => {
      loadQueue();
    }, 0);
    return () => clearTimeout(id);
  }, [loadQueue]);

  const runQueueAction = async (payload, okMsg) => {
    if (queueBusy) return;
    setQueueBusy(true);
    setQueueStatusMsg("");
    try {
      const res = await fetch("/api/native-agents/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setQueueStatusMsg(body?.error || `HTTP ${res.status}`);
        return;
      }
      if (payload.action === "claim") {
        if (body?.paused) {
          setQueueStatusMsg(`Queue paused (${body.reason || "verify_fast_failed"}).`);
        } else if (body?.claimed && body?.task) {
          setQueueStatusMsg(`Claimed: ${body.task.title}`);
        } else {
          setQueueStatusMsg("Queue empty.");
        }
      } else {
        setQueueStatusMsg(okMsg);
      }
      await loadQueue();
    } catch {
      setQueueStatusMsg("Queue request failed.");
    } finally {
      setQueueBusy(false);
    }
  };

  useEffect(() => {
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      setTickNow(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const effectiveNow = Math.max(Number(now) || 0, tickNow);

  const previewData = useMemo(
    () => (demoMode ? buildPreviewSceneData(effectiveNow) : null),
    [demoMode, effectiveNow]
  );

  const activeSource = useMemo(
    () =>
      demoMode
        ? previewData
        : { agents, claims, events, conflicts, rooms },
    [demoMode, previewData, agents, claims, events, conflicts, rooms]
  );

  const scene = useMemo(
    () =>
      computeOfficeScene({
        agents: activeSource.agents,
        claims: activeSource.claims,
        events: activeSource.events,
        conflicts: activeSource.conflicts,
        rooms: activeSource.rooms,
        now: effectiveNow,
        showFinished,
      }),
    [activeSource, effectiveNow, showFinished]
  );

  const selectedWorker = useMemo(
    () => scene.workers.find((w) => w.sessionId === selectedId) || null,
    [scene.workers, selectedId]
  );

  const selectedBeam = useMemo(
    () => scene.conflictBeams.find((b) => b.id === selectedBeamId) || null,
    [scene.conflictBeams, selectedBeamId]
  );

  const conflictPairCount = scene.counts.conflictPairs || scene.counts.conflict;

  const handleSelectWorker = (sessionId) => {
    setSelectedBeamId(null);
    setActionFeedback("");
    setSteeringText("");
    setModelInput("");
    setSelectedId((prev) => (prev === sessionId ? null : sessionId));
  };

  const handleSelectBeam = (beamId) => {
    setSelectedId(null);
    setActionFeedback("");
    setSelectedBeamId((prev) => (prev === beamId ? null : beamId));
  };

  const runCockpitAction = async (payload, successMsg) => {
    if (demoMode) {
      setActionFeedback("Simulated preview mode. Exit Preview to control live agents.");
      return false;
    }
    if (typeof onAction !== "function" || actionBusy) return false;
    setActionBusy(true);
    setActionFeedback("");
    try {
      const res = await onAction(payload);
      if (res?.ok) {
        setActionFeedback(successMsg);
        return true;
      }
      setActionFeedback(res?.error || "Action failed.");
      return false;
    } finally {
      setActionBusy(false);
    }
  };

  const selectedWorkerBackups = useMemo(() => {
    if (!selectedWorker || !Array.isArray(shadowBackups)) return [];
    return shadowBackups.filter(
      (b) =>
        b?.sessionId === selectedWorker.sessionId ||
        b?.session_id === selectedWorker.sessionId ||
        b?.causalEnvelope?.session_id === selectedWorker.sessionId
    );
  }, [shadowBackups, selectedWorker]);

  const selectedBeamProjectRoot = useMemo(() => {
    if (!selectedBeam) return "";
    const list = Array.isArray(activeSource.agents) ? activeSource.agents : [];
    const match = list.find(
      (a) =>
        (a?.session_id || a?.sessionId) === selectedBeam.sessionA ||
        (a?.session_id || a?.sessionId) === selectedBeam.sessionB
    );
    return match?.project_root || match?.projectRoot || match?.cwd || "";
  }, [selectedBeam, activeSource.agents]);

  const selectedClaimList = useMemo(() => {
    if (!selectedWorker) return [];
    const sid = selectedWorker.sessionId;
    if (Array.isArray(selectedWorker.agent?.claims) && selectedWorker.agent.claims.length > 0) {
      return selectedWorker.agent.claims;
    }
    const rows = Array.isArray(activeSource.claims?.claims) ? activeSource.claims.claims : [];
    return rows.filter((r) => (r?.session_id || r?.sessionId) === sid);
  }, [selectedWorker, activeSource.claims]);

  return (
    <Card padding="md">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="relative inline-flex items-center justify-center size-2.5">
            <span className="agent-office-live-ping absolute inline-flex h-full w-full rounded-full bg-green-500 opacity-75" />
            <span className="relative inline-flex rounded-full size-2 bg-green-500" />
          </span>
          <h3 className="text-sm font-semibold text-text-main">Live Agent Office</h3>
          <Badge variant="info" size="sm">
            {scene.counts.working} Working
          </Badge>
          <Badge variant="default" size="sm">
            {scene.counts.meeting} Meeting
          </Badge>
          <Badge variant="default" size="sm">
            {scene.counts.lounge} Lounge
          </Badge>
          {scene.counts.conflict > 0 && (
            <Badge variant="error" size="sm">
              {conflictPairCount} {conflictPairCount === 1 ? "Conflict" : "Conflicts"}
              {scene.counts.conflict > conflictPairCount ? ` · ${scene.counts.conflict} agents` : ""}
            </Badge>
          )}
          {demoMode && (
            <Badge variant="warning" size="sm">
              Simulated preview
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {(scene.hiddenFinishedCount > 0 || showFinished) && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setShowFinished((prev) => !prev)}
            >
              {showFinished
                ? "Hide finished"
                : `Show finished (${scene.hiddenFinishedCount})`}
            </Button>
          )}
          <Button
            type="button"
            variant={demoMode ? "primary" : "secondary"}
            size="xs"
            onClick={() => {
              setSelectedId(null);
              setSelectedBeamId(null);
              setActionFeedback("");
              setSteeringText("");
              setModelInput("");
              setDemoMode((prev) => !prev);
            }}
          >
            {demoMode ? "Exit Preview" : "Preview Team"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => setCollapsed((prev) => !prev)}
          >
            {collapsed ? "Expand" : "Collapse"}
          </Button>
        </div>
      </div>

      {!collapsed && (
        <div className="bg-surface-2/60 border border-border rounded-[12px] overflow-hidden">
          <svg
            viewBox={`0 0 ${OFFICE_WIDTH} ${OFFICE_HEIGHT}`}
            className="w-full h-auto block select-none"
            role="img"
            aria-label="Live Agent Office Floorplan"
          >
            <defs>
              <pattern
                id="office-floor-grid"
                width="24"
                height="24"
                patternUnits="userSpaceOnUse"
              >
                <circle cx="12" cy="12" r="0.9" fill="var(--color-border)" opacity="0.55" />
              </pattern>
            </defs>

            <rect
              x={0}
              y={0}
              width={OFFICE_WIDTH}
              height={OFFICE_HEIGHT}
              fill="var(--color-surface-2)"
            />
            <rect
              x={0}
              y={0}
              width={OFFICE_WIDTH}
              height={OFFICE_HEIGHT}
              fill="url(#office-floor-grid)"
            />

            <rect
              x={20}
              y={20}
              width={616}
              height={400}
              rx={12}
              fill="var(--color-surface)"
              fillOpacity={0.55}
              stroke="var(--color-border)"
              strokeWidth={1.2}
            />
            <text
              x={36}
              y={38}
              fontSize="10"
              fontWeight="700"
              letterSpacing="1.2"
              fill="var(--color-text-muted)"
            >
              ENGINEERING FLOOR
            </text>
            {scene.overflowCounts?.desk > 0 && (
              <g transform="translate(598, 34)">
                <rect x={-26} y={-8} width={52} height={16} rx={8} fill="var(--color-surface-2)" stroke="var(--color-border)" strokeWidth={0.9} />
                <text x={0} y={3} textAnchor="middle" fontSize="8.5" fontWeight="600" fill="var(--color-text-muted)">
                  +{scene.overflowCounts.desk} more
                </text>
              </g>
            )}

            {scene.desks.map((desk) => (
              <DeskStation key={desk.id} desk={desk} />
            ))}

            <rect
              x={652}
              y={20}
              width={288}
              height={228}
              rx={12}
              fill="var(--color-surface)"
              fillOpacity={0.68}
              stroke="var(--color-border)"
              strokeWidth={1.2}
            />
            <text
              x={666}
              y={36}
              fontSize="10"
              fontWeight="700"
              letterSpacing="1.2"
              fill="var(--color-text-muted)"
            >
              MEETING ROOM
            </text>
            {scene.overflowCounts?.meeting > 0 && (
              <g transform="translate(904, 34)">
                <rect x={-26} y={-8} width={52} height={16} rx={8} fill="var(--color-surface-2)" stroke="var(--color-border)" strokeWidth={0.9} />
                <text x={0} y={3} textAnchor="middle" fontSize="8.5" fontWeight="600" fill="var(--color-text-muted)">
                  +{scene.overflowCounts.meeting} more
                </text>
              </g>
            )}

            <rect
              x={772}
              y={26}
              width={82}
              height={12}
              rx={2.5}
              fill="var(--color-surface-2)"
              stroke="var(--color-border)"
              strokeWidth={1}
            />
            <line x1={782} y1={30.5} x2={836} y2={30.5} stroke="var(--color-primary)" strokeWidth={1.4} opacity={0.7} />
            <line x1={782} y1={34} x2={822} y2={34} stroke="var(--color-text-muted)" strokeWidth={1.1} opacity={0.55} />

            <ellipse
              cx={796}
              cy={140}
              rx={38}
              ry={20}
              fill="var(--color-surface-2)"
              stroke="var(--color-border)"
              strokeWidth={1.4}
            />

            {scene.activeRooms.length > 0 && (
              <g transform="translate(796, 235.5)">
                <rect
                  x={-94}
                  y={-7.5}
                  width={188}
                  height={15}
                  rx={7.5}
                  fill="var(--color-surface-2)"
                  stroke="var(--color-border)"
                  strokeWidth={1}
                />
                <text
                  x={0}
                  y={2.5}
                  textAnchor="middle"
                  fontSize="8.5"
                  fontWeight="600"
                  fill="var(--color-text-main)"
                >
                  {String(scene.activeRooms[0].topic || "Open Room").slice(0, 28)}
                </text>
              </g>
            )}

            <rect
              x={652}
              y={262}
              width={288}
              height={158}
              rx={12}
              fill="var(--color-surface)"
              fillOpacity={0.55}
              stroke="var(--color-border)"
              strokeWidth={1.2}
            />
            <text
              x={666}
              y={278}
              fontSize="10"
              fontWeight="700"
              letterSpacing="1.2"
              fill="var(--color-text-muted)"
            >
              LOUNGE
            </text>
            {scene.overflowCounts?.lounge > 0 && (
              <g transform="translate(904, 276)">
                <rect x={-26} y={-8} width={52} height={16} rx={8} fill="var(--color-surface-2)" stroke="var(--color-border)" strokeWidth={0.9} />
                <text x={0} y={3} textAnchor="middle" fontSize="8.5" fontWeight="600" fill="var(--color-text-muted)">
                  +{scene.overflowCounts.lounge} more
                </text>
              </g>
            )}

            <g transform="translate(734, 283)">
              <rect
                x={0}
                y={2}
                width={36}
                height={14}
                rx={3.5}
                fill="var(--color-surface-3)"
                stroke="var(--color-border)"
                strokeWidth={1}
              />
              <rect x={6} y={-5} width={11} height={8} rx={2} fill="var(--color-text-muted)" opacity={0.75} />
              <path
                d="M 10 -8 Q 8 -12 11 -15"
                fill="none"
                stroke="var(--color-text-muted)"
                strokeWidth={1.1}
                strokeLinecap="round"
                className="agent-office-steam"
              />
              <path
                d="M 14 -7 Q 16 -11 13 -15"
                fill="none"
                stroke="var(--color-text-muted)"
                strokeWidth={1.1}
                strokeLinecap="round"
                className="agent-office-steam"
              />
            </g>

            <g transform="translate(788, 274)">
              <rect
                x={0}
                y={6}
                width={88}
                height={16}
                rx={5}
                fill="var(--color-surface-2)"
                stroke="var(--color-border)"
                strokeWidth={1.1}
              />
              <rect
                x={4}
                y={0}
                width={80}
                height={8}
                rx={3.5}
                fill="var(--color-surface-3)"
                stroke="var(--color-border)"
                strokeWidth={1}
              />
            </g>

            <g transform="translate(907, 285)">
              <rect x={-6} y={3} width={12} height={9} rx={2} fill="var(--color-surface-3)" stroke="var(--color-border)" strokeWidth={1} />
              <circle cx={-3} cy={0} r={4.8} fill="#10b981" opacity={0.8} />
              <circle cx={3.5} cy={-1} r={4.5} fill="#059669" opacity={0.85} />
              <circle cx={0} cy={-4.5} r={4} fill="#34d399" opacity={0.75} />
            </g>

            {scene.conflictBeams.map((beam) => {
              const cx = Number.isFinite(beam.controlX) ? beam.controlX : Math.round((beam.x1 + beam.x2) / 2);
              const cy = Number.isFinite(beam.controlY) ? beam.controlY : Math.round((beam.y1 + beam.y2) / 2);
              return (
                <path
                  key={`${beam.id}-arc`}
                  d={`M ${beam.x1} ${beam.y1} Q ${cx} ${cy} ${beam.x2} ${beam.y2}`}
                  fill="none"
                  stroke="#ef4444"
                  strokeWidth={selectedBeamId === beam.id ? 3 : 2.2}
                  strokeDasharray="6 6"
                  className="agent-office-beam cursor-pointer"
                  onClick={() => handleSelectBeam(beam.id)}
                />
              );
            })}

            {scene.workers.map((worker) => (
              <WorkerAvatar
                key={worker.sessionId}
                worker={worker}
                isSelected={selectedId === worker.sessionId}
                onSelect={handleSelectWorker}
              />
            ))}

            {scene.conflictBeams.map((beam) => {
              const lx = Number.isFinite(beam.labelX) ? beam.labelX : Math.round((beam.x1 + beam.x2) / 2);
              const ly = Number.isFinite(beam.labelY) ? beam.labelY : Math.round((beam.y1 + beam.y2) / 2);
              const fileLabel = shortFileBase(beam.file);
              const boxWidth = Math.min(148, Math.max(66, fileLabel.length * 6 + 20));
              const isBeamSelected = selectedBeamId === beam.id;
              return (
                <g
                  key={`${beam.id}-pill`}
                  transform={`translate(${lx}, ${ly})`}
                  role="button"
                  tabIndex={0}
                  aria-label={`Inspect conflict on ${fileLabel}`}
                  className="cursor-pointer"
                  onClick={() => handleSelectBeam(beam.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleSelectBeam(beam.id);
                    }
                  }}
                >
                  <rect
                    x={-boxWidth / 2}
                    y={-10}
                    width={boxWidth}
                    height={19}
                    rx={9.5}
                    fill="#ef4444"
                    stroke={isBeamSelected ? "#ffffff" : "none"}
                    strokeWidth={isBeamSelected ? 1.5 : 0}
                  />
                  <text
                    x={0}
                    y={2.8}
                    textAnchor="middle"
                    fontSize="9"
                    fontWeight="700"
                    fill="#ffffff"
                  >
                    {fileLabel.slice(0, 22)}
                  </text>
                </g>
              );
            })}

            {scene.workers.length === 0 && !demoMode && (
              <g transform="translate(335, 220)">
                <rect
                  x={-230}
                  y={-22}
                  width={460}
                  height={44}
                  rx={10}
                  fill="var(--color-surface)"
                  fillOpacity={0.94}
                  stroke="var(--color-border)"
                  strokeWidth={1.1}
                />
                <text
                  x={0}
                  y={4}
                  textAnchor="middle"
                  fontSize="11.5"
                  fontWeight="500"
                  fill="var(--color-text-muted)"
                >
                  No active agents yet - start a Claude or Gemini session, or click Preview Team to see the live office.
                </text>
              </g>
            )}
          </svg>
        </div>
      )}

      {!collapsed && selectedBeam && (
        <div className="mt-3 p-3 rounded-[10px] bg-red-500/5 border border-red-500/35">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-2">
            <div className="flex items-center gap-2 flex-wrap text-xs">
              <Badge variant="error" size="sm">File Conflict</Badge>
              <span className="font-mono text-text-main">{selectedBeam.file}</span>
              <span className="text-text-muted">
                {selectedBeam.sessionA} vs {selectedBeam.sessionB}
              </span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setSelectedBeamId(null)}
            >
              Close
            </Button>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={actionBusy}
              onClick={() =>
                runCockpitAction(
                  {
                    action: "conflict.prioritize",
                    winnerSessionId: selectedBeam.sessionA,
                    loserSessionId: selectedBeam.sessionB,
                    filePath: selectedBeam.file,
                  },
                  `Prioritized ${shortSessionTail(selectedBeam.sessionA)} and paused ${shortSessionTail(selectedBeam.sessionB)}.`
                )
              }
            >
              Prioritize {shortSessionTail(selectedBeam.sessionA)}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={actionBusy}
              onClick={() =>
                runCockpitAction(
                  {
                    action: "conflict.prioritize",
                    winnerSessionId: selectedBeam.sessionB,
                    loserSessionId: selectedBeam.sessionA,
                    filePath: selectedBeam.file,
                  },
                  `Prioritized ${shortSessionTail(selectedBeam.sessionB)} and paused ${shortSessionTail(selectedBeam.sessionA)}.`
                )
              }
            >
              Prioritize {shortSessionTail(selectedBeam.sessionB)}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={actionBusy}
              onClick={() =>
                runCockpitAction(
                  {
                    action: "room.create",
                    topic: `Conflict: ${shortFileBase(selectedBeam.file)}`,
                    mode: "conflict-resolution",
                    createdBy: "human",
                    ...(selectedBeamProjectRoot ? { projectRoot: selectedBeamProjectRoot } : {}),
                    members: [selectedBeam.sessionA, selectedBeam.sessionB],
                  },
                  "Opened conflict-resolution meeting room."
                )
              }
            >
              Open Meeting Room
            </Button>
          </div>
          {actionFeedback && (
            <div className="mt-2 text-[11px] text-text-muted">{actionFeedback}</div>
          )}
        </div>
      )}

      {!collapsed && selectedWorker && (
        <div className="mt-3 p-3 rounded-[10px] bg-bg border border-border-subtle">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-2">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-semibold text-text-main">
                {getHarnessLabel(selectedWorker.harness)}
              </span>
              <span className="text-[11px] font-mono text-text-muted">
                {selectedWorker.sessionId}
              </span>
              <Badge
                variant={(STATUS_META[selectedWorker.agent?.status] || STATUS_META.active).variant}
                size="sm"
              >
                {(STATUS_META[selectedWorker.agent?.status] || STATUS_META.active).label}
              </Badge>
              <Badge
                variant={(ACTIVITY_META[selectedWorker.activity.mode] || ACTIVITY_META.thinking).badgeVariant}
                size="sm"
              >
                {selectedWorker.activity.label}
              </Badge>
              <Badge
                variant={
                  selectedWorker.telemetry?.contextPct >= 75
                    ? "error"
                    : selectedWorker.telemetry?.contextPct >= 55
                      ? "warning"
                      : "success"
                }
                size="sm"
              >
                Context {selectedWorker.telemetry?.contextPct || 0}%
              </Badge>
              {selectedWorker.telemetry?.spendUsd > 0 && (
                <Badge variant="default" size="sm">
                  ${selectedWorker.telemetry.spendUsd.toFixed(4)}
                </Badge>
              )}
              {selectedWorker.telemetry?.cacheHitPct > 0 && (
                <Badge variant="info" size="sm">
                  Cache {Math.round(selectedWorker.telemetry.cacheHitPct)}%
                </Badge>
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setSelectedId(null)}
            >
              Close
            </Button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            <div>
              <div className="text-text-muted text-[11px]">Task</div>
              <div className="text-text-main break-words">
                {selectedWorker.agent?.task || "No task reported"}
              </div>
              <div className="text-text-muted text-[11px] mt-1">
                {projectLabel(selectedWorker.agent?.project_root || selectedWorker.agent?.cwd)}
                {selectedWorker.agent?.branch ? ` · ${selectedWorker.agent.branch}` : ""}
              </div>
            </div>

            <div>
              <div className="text-text-muted text-[11px]">
                Claimed Files ({selectedClaimList.length})
              </div>
              {selectedClaimList.length === 0 ? (
                <div className="text-text-muted">None</div>
              ) : (
                <ul className="space-y-0.5 font-mono text-[11px] text-text-main">
                  {selectedClaimList.slice(0, 4).map((claim, idx) => {
                    const pathVal = typeof claim === "string" ? claim : claim?.path || "";
                    return (
                      <li key={`${pathVal}-${idx}`} className="truncate" title={pathVal}>
                        {shortPath(pathVal, selectedWorker.agent?.project_root || "")}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div>
              <div className="text-text-muted text-[11px]">Last File Operation</div>
              {selectedWorker.activity.lastEvent ? (
                <div className="text-text-main">
                  <span className="font-mono text-[11px]">
                    {selectedWorker.activity.lastEvent.op || selectedWorker.activity.lastEvent.tool || "op"}
                  </span>{" "}
                  <span className="text-text-muted">
                    {formatRelativeTime(
                      selectedWorker.activity.lastEvent.ts || selectedWorker.activity.lastEvent.created_at,
                      effectiveNow
                    )}
                  </span>
                  {selectedWorker.activity.lastEvent.path && (
                    <div
                      className="font-mono text-[11px] text-text-muted truncate"
                      title={selectedWorker.activity.lastEvent.path}
                    >
                      {shortPath(
                        selectedWorker.activity.lastEvent.path,
                        selectedWorker.agent?.project_root || ""
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-text-muted">
                  Heartbeat {formatRelativeTime(selectedWorker.agent?.last_heartbeat, effectiveNow)}
                </div>
              )}
            </div>
          </div>

          <div className="mt-3 pt-2.5 border-t border-border-subtle flex flex-col gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={actionBusy}
                onClick={() => {
                  const isPaused = selectedWorker.agent?.status === "waiting" || selectedWorker.agent?.status === "idle";
                  runCockpitAction(
                    {
                      action: "agent.heartbeat",
                      sessionId: selectedWorker.sessionId,
                      status: isPaused ? "active" : "waiting",
                    },
                    isPaused ? "Resumed agent." : "Paused agent."
                  );
                }}
              >
                {selectedWorker.agent?.status === "waiting" || selectedWorker.agent?.status === "idle"
                  ? "Resume"
                  : "Pause"}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={actionBusy || selectedWorkerBackups.length === 0}
                onClick={() => {
                  const latestBackup = selectedWorkerBackups[0] || null;
                  const backupId = latestBackup?.id || latestBackup?.backupId || "";
                  if (!backupId) return;
                  runCockpitAction(
                    { action: "shadow.restore", id: backupId, sessionId: selectedWorker.sessionId },
                    `Restored shadow snapshot ${backupId}.`
                  );
                }}
              >
                Undo Snapshot
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={actionBusy}
                onClick={() => {
                  const claimPaths = selectedClaimList
                    .map((c) => (typeof c === "string" ? c : c?.path))
                    .filter(Boolean);
                  runCockpitAction(
                    {
                      action: "handoff.create",
                      from: selectedWorker.sessionId,
                      projectRoot: selectedWorker.agent?.project_root || "",
                      summary: selectedWorker.agent?.task || "Shift handoff requested from Live Agent Office",
                      nextAction: "Inspect claimed files, review context, and continue work.",
                      filesChanged: claimPaths,
                      contextPct: selectedWorker.telemetry?.contextPct || 0,
                    },
                    "Created structured shift handoff packet."
                  );
                }}
              >
                1-Click Handoff
              </Button>
              <div className="flex items-center gap-1">
                <input
                  type="text"
                  value={modelInput}
                  onChange={(e) => setModelInput(e.target.value)}
                  placeholder={selectedWorker.agent?.model || "model id"}
                  className="h-7 px-2 rounded-[6px] border border-border bg-surface text-xs text-text-main w-36"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={actionBusy || !modelInput.trim()}
                  onClick={() =>
                    runCockpitAction(
                      {
                        action: "agent.heartbeat",
                        sessionId: selectedWorker.sessionId,
                        model: modelInput.trim(),
                      },
                      `Updated model hint to ${modelInput.trim()}.`
                    )
                  }
                >
                  Set Model
                </Button>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <input
                type="text"
                value={steeringText}
                onChange={(e) => setSteeringText(e.target.value)}
                placeholder="Inject <operator_steering> directive..."
                className="flex-1 h-7 px-2.5 rounded-[6px] border border-border bg-surface text-xs text-text-main"
              />
              <Button
                type="button"
                variant="primary"
                size="xs"
                className="min-w-[92px]"
                disabled={actionBusy || !steeringText.trim()}
                onClick={async () => {
                  const msg = steeringText.trim();
                  if (!msg) return;
                  const ok = await runCockpitAction(
                    {
                      action: "steering.push",
                      sessionId: selectedWorker.sessionId,
                      directive: msg,
                      source: "agent-office-cockpit",
                    },
                    "Injected steering directive."
                  );
                  if (ok) setSteeringText("");
                }}
              >
                Send Steer
              </Button>
            </div>
            {actionFeedback && (
              <div className="text-[11px] text-text-muted">{actionFeedback}</div>
            )}
          </div>
        </div>
      )}

      {!collapsed && (
        <div className="mt-3 p-3 rounded-[10px] bg-bg border border-border-subtle">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-text-main">LOUNGE Task Queue</span>
              <Badge variant="default" size="sm">
                {queueTasks.filter((t) => t.status === "pending").length} pending
              </Badge>
              <Badge variant="info" size="sm">
                {queueTasks.filter((t) => t.status === "claimed").length} claimed
              </Badge>
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={queueBusy}
                onClick={() =>
                  runQueueAction(
                    {
                      action: "claim",
                      agentId: selectedWorker?.sessionId || "lounge-operator",
                      ...(selectedProject ? { projectRoot: selectedProject } : {}),
                      verifyFastPassed: true,
                    },
                    "Pulled next task."
                  )
                }
              >
                Pull Next
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setQueueOpen((prev) => !prev)}
              >
                {queueOpen ? "Hide Queue" : "Manage Queue"}
              </Button>
            </div>
          </div>

          {queueStatusMsg && (
            <div className="mt-1.5 text-[11px] text-text-muted">{queueStatusMsg}</div>
          )}

          {queueOpen && (
            <div className="mt-2.5 space-y-2">
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const title = queueTitle.trim();
                  if (!title || queueBusy) return;
                  const allowedDirs = queueAllowedDirs
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean);
                  runQueueAction(
                    {
                      action: "enqueue",
                      title,
                      ...(selectedProject ? { projectRoot: selectedProject } : {}),
                      ...(allowedDirs.length > 0 ? { allowedDirs } : {}),
                    },
                    `Enqueued "${title}".`
                  ).then(() => {
                    setQueueTitle("");
                    setQueueAllowedDirs("");
                  });
                }}
              >
                <input
                  type="text"
                  value={queueTitle}
                  onChange={(e) => setQueueTitle(e.target.value)}
                  placeholder="Enqueue next task title..."
                  className="flex-1 min-w-[180px] h-7 px-2.5 rounded-[6px] border border-border bg-surface text-xs text-text-main"
                />
                <input
                  type="text"
                  value={queueAllowedDirs}
                  onChange={(e) => setQueueAllowedDirs(e.target.value)}
                  placeholder="allowed_dirs (optional csv)"
                  className="w-48 h-7 px-2.5 rounded-[6px] border border-border bg-surface text-xs text-text-main"
                />
                <Button type="submit" variant="primary" size="xs" disabled={queueBusy || !queueTitle.trim()}>
                  Enqueue
                </Button>
              </form>

              {queueTasks.length === 0 ? (
                <div className="text-[11px] text-text-muted">No queued tasks in LOUNGE.</div>
              ) : (
                <ul className="space-y-1.5 max-h-44 overflow-y-auto">
                  {queueTasks.slice(0, 12).map((task) => (
                    <li
                      key={task.id}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[6px] border border-border-subtle bg-surface text-xs"
                    >
                      <div className="min-w-0 flex items-center gap-2">
                        <Badge
                          variant={
                            task.status === "completed"
                              ? "success"
                              : task.status === "failed"
                                ? "error"
                                : task.status === "claimed"
                                  ? "info"
                                  : "default"
                          }
                          size="sm"
                        >
                          {task.status}
                        </Badge>
                        <span className="truncate font-medium text-text-main">{task.title}</span>
                        {task.assignedAgent && (
                          <span className="text-[11px] font-mono text-text-muted truncate max-w-[110px]">
                            {task.assignedAgent}
                          </span>
                        )}
                      </div>
                      {(task.status === "pending" || task.status === "claimed") && (
                        <div className="flex items-center gap-1 shrink-0">
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            disabled={queueBusy}
                            onClick={() =>
                              runQueueAction(
                                { action: "complete", id: task.id, result: { source: "dashboard" } },
                                `Completed "${task.title}".`
                              )
                            }
                          >
                            Done
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            disabled={queueBusy}
                            onClick={() =>
                              runQueueAction(
                                { action: "fail", id: task.id, error: "Marked failed from dashboard" },
                                `Failed "${task.title}".`
                              )
                            }
                          >
                            Fail
                          </Button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

AgentOfficeStage.propTypes = {
  agents: PropTypes.array.isRequired,
  claims: PropTypes.object,
  events: PropTypes.array,
  conflicts: PropTypes.array,
  rooms: PropTypes.array,
  now: PropTypes.number.isRequired,
  onAction: PropTypes.func,
  shadowBackups: PropTypes.array,
  selectedProject: PropTypes.string,
};
