"use client";

import { useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import { Badge, Button, Card, Input, Modal, Select, Toggle } from "@/shared/components";
import { cn } from "@/shared/utils/cn";
import { formatClockTime, formatRelativeTime, projectLabel, safeJsonParse } from "./boardUtils";

const MODE_OPTIONS = [
  { value: "brainstorm", label: "Brainstorm" },
  { value: "review", label: "Review" },
  { value: "decision", label: "Decision" },
  { value: "handoff", label: "Handoff" },
  { value: "conflict-resolution", label: "Conflict Resolution" },
  { value: "incident-triage", label: "Incident Triage" },
  { value: "debate", label: "Debate" },
  { value: "planning", label: "Planning" },
  { value: "standup", label: "Standup" },
];

const KIND_OPTIONS = [
  { value: "note", label: "Note" },
  { value: "info", label: "Info" },
  { value: "question", label: "Question" },
  { value: "proposal", label: "Proposal" },
  { value: "critique", label: "Critique" },
  { value: "review", label: "Review" },
  { value: "evidence", label: "Evidence" },
  { value: "warning", label: "Warning" },
  { value: "blocker", label: "Blocker" },
  { value: "objection", label: "Objection" },
  { value: "decision", label: "Decision" },
  { value: "handoff", label: "Handoff" },
  { value: "summary", label: "Summary" },
  { value: "claim_request", label: "Claim Request" },
  { value: "conflict_report", label: "Conflict Report" },
  { value: "test_result", label: "Test Result" },
];

const MODE_BADGE = {
  brainstorm: { label: "Brainstorm", variant: "info", icon: "lightbulb" },
  review: { label: "Review", variant: "primary", icon: "rate_review" },
  decision: { label: "Decision", variant: "warning", icon: "how_to_vote" },
  handoff: { label: "Handoff", variant: "default", icon: "swap_horiz" },
  "conflict-resolution": { label: "Conflict Resolution", variant: "error", icon: "merge_type" },
  "incident-triage": { label: "Incident Triage", variant: "error", icon: "bug_report" },
  debate: { label: "Debate", variant: "info", icon: "balance" },
  planning: { label: "Planning", variant: "primary", icon: "event_note" },
  standup: { label: "Standup", variant: "default", icon: "record_voice_over" },
};

const MSG_KIND_BADGE = {
  note: { label: "Note", variant: "default", icon: "chat_bubble" },
  info: { label: "Info", variant: "info", icon: "info" },
  proposal: { label: "Proposal", variant: "primary", icon: "lightbulb" },
  question: { label: "Question", variant: "info", icon: "help" },
  critique: { label: "Critique", variant: "warning", icon: "psychology" },
  review: { label: "Review", variant: "primary", icon: "rate_review" },
  evidence: { label: "Evidence", variant: "info", icon: "fact_check" },
  warning: { label: "Warning", variant: "warning", icon: "warning" },
  blocker: { label: "Blocker", variant: "error", icon: "block" },
  objection: { label: "Objection", variant: "error", icon: "report" },
  vote: { label: "Vote", variant: "warning", icon: "how_to_vote" },
  decision: { label: "Decision", variant: "success", icon: "gavel" },
  handoff: { label: "Handoff", variant: "info", icon: "swap_horiz" },
  summary: { label: "Summary", variant: "default", icon: "summarize" },
  claim_request: { label: "Claim Request", variant: "info", icon: "lock_open" },
  conflict_report: { label: "Conflict Report", variant: "error", icon: "report_problem" },
  test_result: { label: "Test Result", variant: "success", icon: "science" },
};

function getRoomStatusBadge(status) {
  if (status === "paused_for_human") {
    return { label: "Paused for Human", variant: "warning", icon: "pan_tool" };
  }
  if (status === "closed") {
    return { label: "Closed", variant: "default", icon: "lock" };
  }
  return { label: "Open", variant: "success", icon: "meeting_room" };
}

function summarizeReceipts(receipts) {
  if (!Array.isArray(receipts) || receipts.length === 0) return null;
  const counts = { delivered: 0, acknowledged: 0, responded: 0 };
  for (const r of receipts) {
    if (r?.status && counts[r.status] !== undefined) {
      counts[r.status] += 1;
    }
  }
  return counts;
}

export default function MeetingRoomsPanel({
  rooms,
  agents,
  selectedProject,
  onAction,
  now,
}) {
  const sortedRooms = useMemo(() => {
    return [...(rooms || [])].sort((a, b) => {
      const aClosed = a.status === "closed" ? 1 : 0;
      const bClosed = b.status === "closed" ? 1 : 0;
      if (aClosed !== bClosed) return aClosed - bClosed;
      return Number(b.created_at || 0) - Number(a.created_at || 0);
    });
  }, [rooms]);

  const [selectedRoomId, setSelectedRoomId] = useState("");
  const [postKind, setPostKind] = useState("note");
  const [postBody, setPostBody] = useState("");
  const [postRefs, setPostRefs] = useState("");
  const [voteRationale, setVoteRationale] = useState("");
  const [submittingPost, setSubmittingPost] = useState(false);
  const [actionError, setActionError] = useState("");

  const [createOpen, setCreateOpen] = useState(false);
  const [newTopic, setNewTopic] = useState("");
  const [newMode, setNewMode] = useState("brainstorm");
  const [newProjectRoot, setNewProjectRoot] = useState(selectedProject || "");
  const [newMembers, setNewMembers] = useState("");
  const [creatingRoom, setCreatingRoom] = useState(false);

  const [closeOpen, setCloseOpen] = useState(false);
  const [decisionText, setDecisionText] = useState("");
  const [artifactJsonText, setArtifactJsonText] = useState("");
  const [saveCheckpoint, setSaveCheckpoint] = useState(true);
  const [closingRoom, setClosingRoom] = useState(false);
  const [quarantineByRoom, setQuarantineByRoom] = useState({});

  const activeRoom = sortedRooms.find((r) => r.id === selectedRoomId) || sortedRooms[0] || null;
  const activeArtifact = activeRoom ? (activeRoom.artifact || safeJsonParse(activeRoom.artifact_json, null)) : null;
  const activeHandoff = activeRoom
    ? (activeRoom.handoffTicket || safeJsonParse(activeRoom.handoff_ticket_json, null))
    : null;

  const activeRoomId = activeRoom?.id || "";
  const flaggedCount = useMemo(() => {
    if (!activeRoom) return 0;
    return (activeRoom.messages || []).filter(
      (m) => m.injectionBlocked || m.securityLevel === "blocked" || m.securityLevel === "suspect"
    ).length;
  }, [activeRoom]);

  useEffect(() => {
    if (!activeRoomId || flaggedCount === 0) return undefined;
    if (Array.isArray(activeRoom?.quarantine) && activeRoom.quarantine.length > 0) return undefined;

    const controller = new AbortController();
    fetch("/api/native-agents", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        action: "room.quarantine.list",
        roomId: activeRoomId,
      }),
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (Array.isArray(data)) {
          setQuarantineByRoom((prev) => ({ ...prev, [activeRoomId]: data }));
        }
      })
      .catch(() => {});

    return () => controller.abort();
  }, [activeRoomId, flaggedCount, activeRoom?.quarantine]);

  const quarantineItems = useMemo(() => {
    if (!activeRoom) return [];
    if (Array.isArray(activeRoom.quarantine) && activeRoom.quarantine.length > 0) {
      return activeRoom.quarantine;
    }
    if (flaggedCount === 0) return [];
    const fetched = quarantineByRoom[activeRoom.id];
    if (Array.isArray(fetched) && fetched.length > 0) {
      return fetched;
    }
    return (activeRoom.messages || []).filter(
      (m) => m.injectionBlocked || m.securityLevel === "blocked" || m.securityLevel === "suspect"
    );
  }, [activeRoom, flaggedCount, quarantineByRoom]);

  const handleSendPost = async (e) => {
    e.preventDefault();
    if (!activeRoom || !postBody.trim() || submittingPost) return;
    setSubmittingPost(true);
    setActionError("");
    const refs = postRefs
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await onAction({
      action: "room.post",
      roomId: activeRoom.id,
      from: "human",
      kind: postKind,
      body: postBody.trim(),
      ...(refs.length > 0 ? { refs } : {}),
    });
    setSubmittingPost(false);
    if (res.ok) {
      setPostBody("");
      setPostRefs("");
    } else {
      setActionError(res.error || "Failed to post message");
    }
  };

  const handleVote = async (choice) => {
    if (!activeRoom || submittingPost) return;
    setSubmittingPost(true);
    setActionError("");
    const rationale = voteRationale.trim() || `Moderator vote: ${choice}`;
    const res = await onAction({
      action: "room.vote",
      roomId: activeRoom.id,
      from: "human",
      vote: choice,
      rationale,
      body: rationale,
    });
    setSubmittingPost(false);
    if (res.ok) {
      setVoteRationale("");
    } else {
      setActionError(res.error || "Failed to record vote");
    }
  };

  const handleResumeRoom = async () => {
    if (!activeRoom || submittingPost) return;
    setSubmittingPost(true);
    setActionError("");
    const res = await onAction({
      action: "room.post",
      roomId: activeRoom.id,
      from: "human",
      kind: "info",
      body: "Resumed by human moderator.",
    });
    setSubmittingPost(false);
    if (!res.ok) {
      setActionError(res.error || "Failed to resume room");
    }
  };

  const handleAcceptHandoff = async () => {
    if (!activeRoom || submittingPost) return;
    setSubmittingPost(true);
    setActionError("");
    const res = await onAction({
      action: "handoff.accept",
      roomId: activeRoom.id,
      sessionId: activeRoom.handoff_to || "human",
    });
    setSubmittingPost(false);
    if (!res.ok) {
      setActionError(res.error || "Failed to accept handoff");
    }
  };

  const handleApproveQuarantine = async (messageId) => {
    if (!activeRoom || submittingPost) return;
    setSubmittingPost(true);
    setActionError("");
    const res = await onAction({
      action: "room.quarantine.approve",
      roomId: activeRoom.id,
      messageId,
      approvedBy: "human",
    });
    setSubmittingPost(false);
    if (!res.ok) {
      setActionError(res.error || "Failed to approve quarantined message");
    }
  };

  const handleMuteAgent = async (memberId) => {
    if (!activeRoom || !memberId || submittingPost) return;
    setSubmittingPost(true);
    setActionError("");
    const res = await onAction({
      action: "room.quarantine.mute",
      roomId: activeRoom.id,
      memberId,
      muted: true,
    });
    setSubmittingPost(false);
    if (!res.ok) {
      setActionError(res.error || "Failed to mute agent");
    }
  };

  const handleCreateRoom = async (e) => {
    e.preventDefault();
    if (!newTopic.trim() || creatingRoom) return;
    setCreatingRoom(true);
    setActionError("");
    const members = newMembers
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await onAction({
      action: "room.create",
      topic: newTopic.trim(),
      mode: newMode,
      createdBy: "human",
      ...(newProjectRoot.trim() ? { projectRoot: newProjectRoot.trim() } : {}),
      ...(members.length > 0 ? { members } : {}),
    });
    setCreatingRoom(false);
    if (res.ok) {
      if (res.data?.id) setSelectedRoomId(res.data.id);
      setNewTopic("");
      setNewMembers("");
      setCreateOpen(false);
    } else {
      setActionError(res.error || "Failed to create room");
    }
  };

  const handleCloseRoom = async (e) => {
    e.preventDefault();
    if (!activeRoom || closingRoom) return;
    setActionError("");
    const trimmedArtifact = artifactJsonText.trim();
    let parsedArtifact;
    if (trimmedArtifact) {
      try {
        parsedArtifact = JSON.parse(trimmedArtifact);
      } catch {
        setActionError("Artifact must be valid JSON.");
        return;
      }
      if (!parsedArtifact || typeof parsedArtifact !== "object" || Array.isArray(parsedArtifact)) {
        setActionError("Artifact must be a JSON object.");
        return;
      }
    }
    setClosingRoom(true);
    const res = await onAction({
      action: "room.close",
      roomId: activeRoom.id,
      decision: decisionText.trim(),
      closedBy: "human",
      saveCheckpoint,
      ...(parsedArtifact !== undefined
        ? { artifact: parsedArtifact }
        : { requireArtifact: false }),
    });
    setClosingRoom(false);
    if (res.ok) {
      setDecisionText("");
      setArtifactJsonText("");
      setCloseOpen(false);
    } else {
      setActionError(res.error || "Failed to close room");
    }
  };

  const activeSessionHints = useMemo(() => {
    return (agents || [])
      .filter((a) => a.status !== "done" && a.status !== "completed" && a.status !== "stale")
      .map((a) => a.session_id || a.sessionId)
      .filter(Boolean)
      .slice(0, 6);
  }, [agents]);

  return (
    <>
      <Card
        title="Meeting Rooms"
        subtitle={`${sortedRooms.filter((r) => r.status !== "closed").length} active · ${sortedRooms.length} total`}
        icon="forum"
        padding="md"
        action={
          <Button
            type="button"
            variant="primary"
            size="sm"
            icon="add"
            onClick={() => {
              setActionError("");
              setNewProjectRoot(selectedProject || "");
              setCreateOpen(true);
            }}
          >
            New Room
          </Button>
        }
      >
        {actionError && (
          <div
            role="alert"
            className="mb-3 px-3 py-2 rounded-[10px] border border-red-500/40 bg-red-500/10 text-xs text-red-500 flex items-center gap-2"
          >
            <span className="material-symbols-outlined text-[16px]">error</span>
            <span>{actionError}</span>
          </div>
        )}

        {sortedRooms.length === 0 ? (
          <div className="py-8 text-center text-sm text-text-muted">
            No meeting rooms yet. Create a room to coordinate agents on shared files or decisions.
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="space-y-2 lg:col-span-1 max-h-[560px] overflow-y-auto custom-scrollbar pr-1">
              {sortedRooms.map((room) => {
                const modeMeta = MODE_BADGE[room.mode] || MODE_BADGE.brainstorm;
                const statusMeta = getRoomStatusBadge(room.status);
                const isSelected = room.id === activeRoom?.id;
                const countMessages = Array.isArray(room.messages)
                  ? room.messages.length
                  : Number(room.messageCount || 0);
                const countMembers = Array.isArray(room.members)
                  ? room.members.length
                  : Number(room.memberCount || 0);

                return (
                  <button
                    key={room.id}
                    type="button"
                    onClick={() => {
                      setSelectedRoomId(room.id);
                      setActionError("");
                    }}
                    aria-pressed={isSelected}
                    className={cn(
                      "w-full text-left p-3 rounded-[10px] border transition-colors cursor-pointer",
                      isSelected
                        ? "border-brand-500/50 bg-primary/10"
                        : "border-border-subtle bg-bg hover:bg-surface-2/60"
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-sm font-semibold text-text-main break-words">
                        {room.topic}
                      </span>
                      <Badge variant={statusMeta.variant} size="sm" icon={statusMeta.icon}>
                        {statusMeta.label}
                      </Badge>
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap mt-2">
                      <Badge variant={modeMeta.variant} size="sm" icon={modeMeta.icon}>
                        {modeMeta.label}
                      </Badge>
                      <span className="text-[11px] text-text-muted">
                        {countMembers} {countMembers === 1 ? "member" : "members"} · {countMessages} msgs
                      </span>
                    </div>
                    {room.project_root && (
                      <div className="text-[11px] font-mono text-text-muted truncate mt-1" title={room.project_root}>
                        {projectLabel(room.project_root)}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="lg:col-span-2 min-w-0 flex flex-col rounded-[10px] border border-border-subtle bg-bg p-4">
              {activeRoom ? (
                <>
                  <div className="flex items-start justify-between gap-3 flex-wrap pb-3 border-b border-border-subtle">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h4 className="text-base font-semibold text-text-main break-words">
                          {activeRoom.topic}
                        </h4>
                        {(() => {
                          const sMeta = getRoomStatusBadge(activeRoom.status);
                          return (
                            <Badge variant={sMeta.variant} size="sm" icon={sMeta.icon}>
                              {sMeta.label}
                            </Badge>
                          );
                        })()}
                        <Badge
                          variant={(MODE_BADGE[activeRoom.mode] || MODE_BADGE.brainstorm).variant}
                          size="sm"
                          icon={(MODE_BADGE[activeRoom.mode] || MODE_BADGE.brainstorm).icon}
                        >
                          {(MODE_BADGE[activeRoom.mode] || MODE_BADGE.brainstorm).label}
                        </Badge>
                        {activeRoom.current_scribe && (
                          <Badge variant="info" size="sm" icon="edit_note">
                            Scribe: {activeRoom.current_scribe}
                          </Badge>
                        )}
                      </div>
                      <div className="flex items-center gap-2 flex-wrap text-xs text-text-muted">
                        <span>Created by {activeRoom.created_by}</span>
                        <span>·</span>
                        <span>{formatRelativeTime(activeRoom.created_at, now)}</span>
                        {activeRoom.project_root && (
                          <>
                            <span>·</span>
                            <span className="font-mono truncate max-w-[260px]" title={activeRoom.project_root}>
                              {activeRoom.project_root}
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    {activeRoom.status !== "closed" && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        icon="gavel"
                        onClick={() => {
                          setActionError("");
                          setCloseOpen(true);
                        }}
                      >
                        Close with Decision
                      </Button>
                    )}
                  </div>

                  {(activeRoom.status === "paused_for_human" || activeRoom.paused_reason) && (
                    <div
                      role="alert"
                      className="my-2.5 px-3 py-2.5 rounded-[10px] border border-amber-500/40 bg-amber-500/10 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                    >
                      <div className="flex items-start gap-2 text-xs text-text-main">
                        <span className="material-symbols-outlined text-[18px] text-amber-500 shrink-0">
                          pan_tool
                        </span>
                        <div>
                          <span className="font-semibold">Paused for Human Intervention: </span>
                          <span>{activeRoom.paused_reason || "Turn or message limit reached."}</span>
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="primary"
                        size="xs"
                        icon="play_arrow"
                        disabled={submittingPost}
                        onClick={handleResumeRoom}
                      >
                        Resume Room
                      </Button>
                    </div>
                  )}

                  {Array.isArray(activeRoom.members) && activeRoom.members.length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap py-2 border-b border-border-subtle">
                      <span className="text-[11px] font-semibold text-text-muted mr-1">Members:</span>
                      {activeRoom.members.map((m) => (
                        <Badge
                          key={m.member_id}
                          variant={m.muted ? "error" : "default"}
                          size="sm"
                          icon={m.muted ? "volume_off" : undefined}
                        >
                          {m.member_id} ({m.role})
                        </Badge>
                      ))}
                    </div>
                  )}

                  {activeRoom.mode === "decision" && activeRoom.tally && (
                    <div className="flex items-center gap-2 flex-wrap py-2 border-b border-border-subtle text-xs">
                      <Badge variant="success" size="sm" icon="thumb_up">
                        Yes: {activeRoom.tally.yes}
                      </Badge>
                      <Badge variant="error" size="sm" icon="thumb_down">
                        No: {activeRoom.tally.no}
                      </Badge>
                      <Badge variant="default" size="sm" icon="remove_circle_outline">
                        Abstain: {activeRoom.tally.abstain}
                      </Badge>
                      {activeRoom.tally.rule && (
                        <Badge variant="info" size="sm">
                          Rule: {activeRoom.tally.rule}
                        </Badge>
                      )}
                      <span className="text-text-muted">
                        Required: {activeRoom.tally.required} / {activeRoom.tally.activeMembers} active
                      </span>
                    </div>
                  )}

                  {activeRoom.status === "closed" && activeRoom.decision && (
                    <div className="my-2 px-3 py-2 rounded-[10px] border border-green-500/30 bg-green-500/10 text-xs text-text-main flex items-start gap-2">
                      <span className="material-symbols-outlined text-[16px] text-green-600 dark:text-green-400 shrink-0">
                        gavel
                      </span>
                      <div>
                        <span className="font-semibold">Decision: </span>
                        <span>{activeRoom.decision}</span>
                      </div>
                    </div>
                  )}

                  {activeArtifact && (
                    <div className="my-2 p-3 rounded-[10px] border border-border-subtle bg-surface text-xs space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-text-main flex items-center gap-1.5">
                          <span className="material-symbols-outlined text-[16px] text-primary">assignment</span>
                          Mode Artifact ({activeRoom.mode})
                        </span>
                      </div>
                      <pre className="text-[11px] font-mono text-text-muted whitespace-pre-wrap break-words max-h-[140px] overflow-y-auto custom-scrollbar">
                        {typeof activeArtifact === "string"
                          ? activeArtifact
                          : JSON.stringify(activeArtifact, null, 2)}
                      </pre>
                    </div>
                  )}

                  {activeHandoff && (
                    <div className="my-2 p-3 rounded-[10px] border border-brand-500/30 bg-primary/5 text-xs space-y-2">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="material-symbols-outlined text-[16px] text-primary">swap_horiz</span>
                          <span className="font-semibold text-text-main">Handoff Ticket</span>
                          {activeRoom.handoff_status && (
                            <Badge
                              variant={activeRoom.handoff_status === "accepted" ? "success" : "warning"}
                              size="sm"
                            >
                              {activeRoom.handoff_status}
                            </Badge>
                          )}
                          {activeRoom.handoff_to && (
                            <span className="text-text-muted font-mono">→ {activeRoom.handoff_to}</span>
                          )}
                        </div>
                        {activeRoom.handoff_status === "pending_handoff" && (
                          <Button
                            type="button"
                            variant="primary"
                            size="xs"
                            icon="check"
                            disabled={submittingPost}
                            onClick={handleAcceptHandoff}
                          >
                            Accept Handoff
                          </Button>
                        )}
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px]">
                        <div>
                          <span className="font-semibold text-text-main">Completed: </span>
                          <span className="text-text-muted break-words">
                            {typeof activeHandoff.completed === "object"
                              ? JSON.stringify(activeHandoff.completed)
                              : String(activeHandoff.completed || "—")}
                          </span>
                        </div>
                        <div>
                          <span className="font-semibold text-text-main">Remaining: </span>
                          <span className="text-text-muted break-words">
                            {Array.isArray(activeHandoff.remaining)
                              ? activeHandoff.remaining.join(", ")
                              : String(activeHandoff.remaining || "—")}
                          </span>
                        </div>
                        <div>
                          <span className="font-semibold text-text-main">Dead ends: </span>
                          <span className="text-text-muted break-words">
                            {Array.isArray(activeHandoff.dead_ends)
                              ? activeHandoff.dead_ends.join(", ")
                              : String(activeHandoff.dead_ends || "—")}
                          </span>
                        </div>
                        <div>
                          <span className="font-semibold text-text-main">Verify cmd: </span>
                          <code className="font-mono text-text-muted break-all">
                            {activeHandoff.verify_cmd || "—"}
                          </code>
                        </div>
                        <div className="sm:col-span-2">
                          <span className="font-semibold text-text-main">Next action: </span>
                          <span className="text-text-muted break-words">{activeHandoff.next_action || "—"}</span>
                        </div>
                      </div>
                    </div>
                  )}

                  {quarantineItems.length > 0 && (
                    <div className="my-2 p-3 rounded-[10px] border border-red-500/40 bg-red-500/5 text-xs space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-red-500 flex items-center gap-1.5">
                          <span className="material-symbols-outlined text-[16px]">security</span>
                          Quarantine Queue ({quarantineItems.length})
                        </span>
                      </div>
                      <div className="space-y-2 max-h-[180px] overflow-y-auto custom-scrollbar">
                        {quarantineItems.map((q) => {
                          const sender = q.from || q.from_id || "unknown";
                          const level = q.securityLevel || q.security_level || "blocked";
                          const qStatus = q.quarantineStatus || q.quarantine_status || "pending";
                          return (
                            <div
                              key={`q-${q.id}`}
                              className="p-2 rounded-[8px] border border-red-500/30 bg-bg space-y-1.5"
                            >
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="font-semibold text-text-main">{sender}</span>
                                  <Badge variant={level === "blocked" ? "error" : "warning"} size="sm">
                                    {level}
                                  </Badge>
                                  <Badge variant="default" size="sm">
                                    {qStatus}
                                  </Badge>
                                </div>
                                <div className="flex items-center gap-1.5">
                                  {qStatus !== "approved" && (
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      size="xs"
                                      icon="check"
                                      disabled={submittingPost}
                                      onClick={() => handleApproveQuarantine(q.id)}
                                    >
                                      Approve
                                    </Button>
                                  )}
                                  <Button
                                    type="button"
                                    variant="danger"
                                    size="xs"
                                    icon="volume_off"
                                    disabled={submittingPost}
                                    onClick={() => handleMuteAgent(sender)}
                                  >
                                    Mute
                                  </Button>
                                </div>
                              </div>
                              <p className="text-[11px] font-mono text-text-muted break-words">
                                {q.rawBody || q.body}
                              </p>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="flex-1 space-y-2.5 py-3 max-h-[340px] overflow-y-auto custom-scrollbar pr-1">
                    {(!activeRoom.messages || activeRoom.messages.length === 0) ? (
                      <div className="py-6 text-center text-xs text-text-muted">
                        No messages in this room yet.
                      </div>
                    ) : (
                      activeRoom.messages.map((msg) => {
                        const kindMeta = MSG_KIND_BADGE[msg.kind] || MSG_KIND_BADGE.note;
                        const isHuman = msg.from_id === "human";
                        const receiptSummary = summarizeReceipts(msg.receipts);
                        const isSuspect = msg.securityLevel === "suspect";
                        return (
                          <div
                            key={msg.id}
                            className={cn(
                              "p-2.5 rounded-[10px] border text-xs space-y-1",
                              msg.injectionBlocked
                                ? "border-red-500/40 bg-red-500/5"
                                : isHuman
                                  ? "border-brand-500/30 bg-primary/5"
                                  : "border-border-subtle bg-surface"
                            )}
                          >
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="font-semibold text-text-main">
                                  {isHuman ? "Human Moderator" : msg.from_id}
                                </span>
                                <Badge variant={kindMeta.variant} size="sm" icon={kindMeta.icon}>
                                  {kindMeta.label}
                                </Badge>
                                {msg.vote && (
                                  <Badge
                                    variant={
                                      msg.vote === "yes"
                                        ? "success"
                                        : msg.vote === "no"
                                          ? "error"
                                          : "default"
                                    }
                                    size="sm"
                                  >
                                    {msg.vote.toUpperCase()}
                                  </Badge>
                                )}
                                {msg.injectionBlocked && (
                                  <Badge variant="error" size="sm" icon="gpp_bad">
                                    Blocked
                                  </Badge>
                                )}
                                {isSuspect && !msg.injectionBlocked && (
                                  <Badge variant="warning" size="sm" icon="shield">
                                    [UNTRUSTED_CONTENT]
                                  </Badge>
                                )}
                              </div>
                              <span className="text-[11px] text-text-muted font-mono">
                                #{msg.id} · {formatClockTime(msg.ts)}
                              </span>
                            </div>

                            {msg.tldr && (
                              <div className="text-[11px] font-medium text-text-muted">
                                TL;DR: {msg.tldr}
                              </div>
                            )}

                            <p className="text-text-main whitespace-pre-wrap break-words">
                              {msg.body}
                            </p>

                            {msg.rationale && (
                              <div className="text-[11px] text-text-muted">
                                <span className="font-semibold">Rationale: </span>
                                {msg.rationale}
                              </div>
                            )}

                            {Array.isArray(msg.mentions) && msg.mentions.length > 0 && (
                              <div className="flex items-center gap-1 flex-wrap pt-0.5">
                                {msg.mentions.map((m, idx) => (
                                  <Badge key={`${m}-${idx}`} variant="info" size="sm">
                                    @{m}
                                  </Badge>
                                ))}
                              </div>
                            )}

                            {Array.isArray(msg.refs) && msg.refs.length > 0 && (
                              <div className="flex items-center gap-1.5 flex-wrap pt-1">
                                {msg.refs.map((refPath, idx) => (
                                  <code
                                    key={`${refPath}-${idx}`}
                                    className="px-1.5 py-0.5 rounded bg-surface-2 text-[11px] font-mono text-text-muted break-all"
                                  >
                                    {refPath}
                                  </code>
                                ))}
                              </div>
                            )}

                            {receiptSummary && (
                              <div className="flex items-center gap-1.5 flex-wrap pt-1 text-[10px] text-text-muted">
                                <span>Receipts:</span>
                                <span>{receiptSummary.delivered} delivered</span>
                                <span>· {receiptSummary.acknowledged} ack</span>
                                <span>· {receiptSummary.responded} responded</span>
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>

                  {activeRoom.status !== "closed" && (
                    <form onSubmit={handleSendPost} className="pt-3 border-t border-border-subtle space-y-2.5">
                      {activeRoom.mode === "decision" && (
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs text-text-muted">Moderator vote:</span>
                          <Input
                            aria-label="Vote rationale"
                            placeholder="Rationale (optional)"
                            value={voteRationale}
                            onChange={(e) => setVoteRationale(e.target.value)}
                            className="w-48"
                          />
                          <Button
                            type="button"
                            variant="success"
                            size="xs"
                            icon="thumb_up"
                            disabled={submittingPost}
                            onClick={() => handleVote("yes")}
                          >
                            Yes
                          </Button>
                          <Button
                            type="button"
                            variant="danger"
                            size="xs"
                            icon="thumb_down"
                            disabled={submittingPost}
                            onClick={() => handleVote("no")}
                          >
                            No
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            size="xs"
                            disabled={submittingPost}
                            onClick={() => handleVote("abstain")}
                          >
                            Abstain
                          </Button>
                        </div>
                      )}

                      <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                        <Select
                          aria-label="Message kind"
                          value={postKind}
                          onChange={(e) => setPostKind(e.target.value)}
                          options={KIND_OPTIONS}
                          className="sm:col-span-1"
                        />
                        <Input
                          aria-label="File references"
                          placeholder="Refs (comma-separated paths)"
                          value={postRefs}
                          onChange={(e) => setPostRefs(e.target.value)}
                          className="sm:col-span-3"
                        />
                      </div>

                      <div className="flex flex-col sm:flex-row gap-2">
                        <textarea
                          aria-label="Moderator message"
                          rows={2}
                          value={postBody}
                          onChange={(e) => setPostBody(e.target.value)}
                          placeholder="Post a moderator note, proposal, or direction as human..."
                          className="flex-1 py-2 px-3 text-sm text-text-main bg-surface-2 rounded-[10px] border border-transparent placeholder-text-muted/70 focus:outline-none focus:ring-2 focus:ring-brand-500/30 focus:border-brand-500/40"
                        />
                        <Button
                          type="submit"
                          variant="primary"
                          size="md"
                          icon="send"
                          loading={submittingPost}
                          disabled={!postBody.trim()}
                          className="sm:self-end"
                        >
                          Send as Human
                        </Button>
                      </div>
                    </form>
                  )}
                </>
              ) : (
                <div className="py-8 text-center text-sm text-text-muted">
                  Select a room to inspect messages.
                </div>
              )}
            </div>
          </div>
        )}
      </Card>

      <Modal
        isOpen={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create Meeting Room"
        size="md"
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)} disabled={creatingRoom}>
              Cancel
            </Button>
            <Button
              type="submit"
              form="create-room-form"
              variant="primary"
              loading={creatingRoom}
              disabled={!newTopic.trim()}
            >
              Create Room
            </Button>
          </>
        }
      >
        <form id="create-room-form" onSubmit={handleCreateRoom} className="space-y-4">
          <Input
            id="room-topic-input"
            label="Topic"
            required
            placeholder="e.g. Coordinate auth refactor across agents"
            value={newTopic}
            onChange={(e) => setNewTopic(e.target.value)}
          />
          <Select
            id="room-mode-select"
            label="Mode"
            value={newMode}
            onChange={(e) => setNewMode(e.target.value)}
            options={MODE_OPTIONS}
          />
          <Input
            id="room-project-input"
            label="Project Root"
            placeholder="/path/to/project (optional)"
            value={newProjectRoot}
            onChange={(e) => setNewProjectRoot(e.target.value)}
          />
          <Input
            id="room-members-input"
            label="Invite Session IDs"
            placeholder="Comma-separated session IDs"
            value={newMembers}
            onChange={(e) => setNewMembers(e.target.value)}
            hint={
              activeSessionHints.length > 0
                ? `Active: ${activeSessionHints.join(", ")}`
                : "Leave blank to let agents join later."
            }
          />
        </form>
      </Modal>

      <Modal
        isOpen={closeOpen}
        onClose={() => setCloseOpen(false)}
        title="Close Meeting Room"
        size="md"
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setCloseOpen(false)} disabled={closingRoom}>
              Cancel
            </Button>
            <Button
              type="submit"
              form="close-room-form"
              variant="primary"
              icon="gavel"
              loading={closingRoom}
            >
              Close Room
            </Button>
          </>
        }
      >
        <form id="close-room-form" onSubmit={handleCloseRoom} className="space-y-4">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="room-decision-input" className="text-sm font-medium text-text-main">
              Final Decision Summary
            </label>
            <textarea
              id="room-decision-input"
              rows={3}
              value={decisionText}
              onChange={(e) => setDecisionText(e.target.value)}
              placeholder="Summarize the agreed plan or handoff..."
              className="w-full py-2.5 px-3 text-sm text-text-main bg-surface-2 rounded-[10px] border border-transparent placeholder-text-muted/70 focus:outline-none focus:ring-2 focus:ring-brand-500/30 focus:border-brand-500/40"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="room-artifact-input" className="text-sm font-medium text-text-main">
              Mode Artifact JSON (optional)
            </label>
            <textarea
              id="room-artifact-input"
              rows={3}
              value={artifactJsonText}
              onChange={(e) => setArtifactJsonText(e.target.value)}
              placeholder='{"summary": "..."} (leave blank to close without artifact)'
              className="w-full py-2.5 px-3 text-xs font-mono text-text-main bg-surface-2 rounded-[10px] border border-transparent placeholder-text-muted/70 focus:outline-none focus:ring-2 focus:ring-brand-500/30 focus:border-brand-500/40"
            />
          </div>
          {actionError && (
            <p role="alert" className="text-xs text-red-500">
              {actionError}
            </p>
          )}
          <Toggle
            checked={saveCheckpoint}
            onChange={setSaveCheckpoint}
            label="Save compaction checkpoint"
            description="Persist the decision so future sessions can read it."
          />
        </form>
      </Modal>
    </>
  );
}

MeetingRoomsPanel.propTypes = {
  rooms: PropTypes.array.isRequired,
  agents: PropTypes.array.isRequired,
  selectedProject: PropTypes.string,
  onAction: PropTypes.func.isRequired,
  now: PropTypes.number.isRequired,
};
