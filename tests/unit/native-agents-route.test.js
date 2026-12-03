import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleJsonRpcMessage } from "../../scripts/agent-board-mcp.mjs";

const mockAuthorizeAdminRequest = vi.fn();
const mockHasTrustedPeerHeaders = vi.fn();
const mockGetSettings = vi.fn();
const mockValidateApiKey = vi.fn();

const mockRegisterAgent = vi.fn();
const mockHeartbeat = vi.fn();
const mockEndAgent = vi.fn();
const mockListAgents = vi.fn();
const mockAddClaims = vi.fn();
const mockReleaseClaims = vi.fn();
const mockRecordFileEvent = vi.fn();
const mockCheckConflicts = vi.fn();
const mockGetBoardSettings = vi.fn();
const mockSetBoardSettings = vi.fn();
const mockListEvents = vi.fn();
const mockGetPlannedVsActual = vi.fn();
const mockGetDriftReport = vi.fn();
const mockReadAntigravityLeases = vi.fn();
const mockDetectOrphans = vi.fn();
const mockMarkStale = vi.fn();
const mockListAudit = vi.fn();
const mockExportAudit = vi.fn();
const mockRecordAudit = vi.fn();

const mockCreateRoom = vi.fn();
const mockJoinRoom = vi.fn();
const mockPostMessage = vi.fn();
const mockReadUnread = vi.fn();
const mockMarkRead = vi.fn();
const mockVote = vi.fn();
const mockCloseRoom = vi.fn();
const mockListRooms = vi.fn();
const mockGetRoom = vi.fn();
const mockRecordReceipt = vi.fn();
const mockListQuarantine = vi.fn();
const mockApproveQuarantined = vi.fn();
const mockMuteSender = vi.fn();
const mockCreateHandoff = vi.fn();
const mockAcceptHandoff = vi.fn();

const mockResolveGitContext = vi.fn();
const mockShadowBackup = vi.fn();
const mockShadowListBackups = vi.fn();
const mockShadowRestore = vi.fn();
const mockShadowSealBackup = vi.fn();
const mockClassifyShellCommand = vi.fn();
const mockListPresets = vi.fn();
const mockImportSettingsJson = vi.fn();
const mockGetSetupStatus = vi.fn();
const mockToggleSetupComponent = vi.fn();
const mockRunAutoSetupAll = vi.fn();

vi.mock("@/lib/auth/nativeAdminGuard", () => ({
  authorizeAdminRequest: (...args) => mockAuthorizeAdminRequest(...args),
  jsonResponse: (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    }),
}));

vi.mock("@/lib/auth/trustedPeer", () => ({
  hasTrustedPeerHeaders: (...args) => mockHasTrustedPeerHeaders(...args),
}));

vi.mock("@/lib/db/index.js", () => ({
  getSettings: (...args) => mockGetSettings(...args),
  validateApiKey: (...args) => mockValidateApiKey(...args),
}));

vi.mock("@/lib/agents/agentBoard", () => ({
  registerAgent: (...args) => mockRegisterAgent(...args),
  heartbeat: (...args) => mockHeartbeat(...args),
  endAgent: (...args) => mockEndAgent(...args),
  listAgents: (...args) => mockListAgents(...args),
  addClaims: (...args) => mockAddClaims(...args),
  releaseClaims: (...args) => mockReleaseClaims(...args),
  recordFileEvent: (...args) => mockRecordFileEvent(...args),
  checkConflicts: (...args) => mockCheckConflicts(...args),
  getSettings: (...args) => mockGetBoardSettings(...args),
  setSettings: (...args) => mockSetBoardSettings(...args),
  listEvents: (...args) => mockListEvents(...args),
  getPlannedVsActual: (...args) => mockGetPlannedVsActual(...args),
  getDriftReport: (...args) => mockGetDriftReport(...args),
  readAntigravityLeases: (...args) => mockReadAntigravityLeases(...args),
  detectOrphans: (...args) => mockDetectOrphans(...args),
  markStale: (...args) => mockMarkStale(...args),
  listAudit: (...args) => mockListAudit(...args),
  exportAudit: (...args) => mockExportAudit(...args),
  recordAudit: (...args) => mockRecordAudit(...args),
}));

vi.mock("@/lib/agents/meetingRoom", () => ({
  createRoom: (...args) => mockCreateRoom(...args),
  joinRoom: (...args) => mockJoinRoom(...args),
  postMessage: (...args) => mockPostMessage(...args),
  readUnread: (...args) => mockReadUnread(...args),
  markRead: (...args) => mockMarkRead(...args),
  vote: (...args) => mockVote(...args),
  closeRoom: (...args) => mockCloseRoom(...args),
  listRooms: (...args) => mockListRooms(...args),
  getRoom: (...args) => mockGetRoom(...args),
  recordReceipt: (...args) => mockRecordReceipt(...args),
  listQuarantine: (...args) => mockListQuarantine(...args),
  approveQuarantined: (...args) => mockApproveQuarantined(...args),
  muteSender: (...args) => mockMuteSender(...args),
  createHandoff: (...args) => mockCreateHandoff(...args),
  acceptHandoff: (...args) => mockAcceptHandoff(...args),
}));

vi.mock("@/lib/agents/gitContext", () => ({
  resolveGitContext: (...args) => mockResolveGitContext(...args),
}));

vi.mock("@/lib/agents/shadowBackup", () => ({
  backup: (...args) => mockShadowBackup(...args),
  listBackups: (...args) => mockShadowListBackups(...args),
  restore: (...args) => mockShadowRestore(...args),
  sealBackup: (...args) => mockShadowSealBackup(...args),
}));

vi.mock("@/lib/agents/shellGuard", () => ({
  classifyShellCommand: (...args) => mockClassifyShellCommand(...args),
}));

vi.mock("@/lib/agents/presets", () => ({
  VALID_PRESETS: new Set(["solo-fast", "parallel-dev", "strict-refactor", "autonomous-swarm"]),
  listPresets: (...args) => mockListPresets(...args),
  importSettingsJson: (...args) => mockImportSettingsJson(...args),
}));

vi.mock("@/lib/agents/setupManager", () => ({
  TOGGLEABLE_COMPONENTS: new Set([
    "claude_hooks",
    "gemini_hooks",
    "rust_hook",
    "mcp_server",
    "rust_mcp",
    "rust_hub_client",
    "cli_symlink",
  ]),
  getSetupStatus: (...args) => mockGetSetupStatus(...args),
  toggleSetupComponent: (...args) => mockToggleSetupComponent(...args),
  runAutoSetupAll: (...args) => mockRunAutoSetupAll(...args),
}));

const { GET, POST } = await import("@/app/api/native-agents/route");

function makePostRequest(body, extraHeaders = {}) {
  const port = process.env.PORT || "20128";
  return new Request(`http://127.0.0.1:${port}/api/native-agents`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      "x-9r-real-ip": "127.0.0.1",
      ...extraHeaders,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function makeGetRequest(query = "", extraHeaders = {}) {
  const port = process.env.PORT || "20128";
  return new Request(`http://127.0.0.1:${port}/api/native-agents${query}`, {
    method: "GET",
    headers: {
      host: `127.0.0.1:${port}`,
      "x-9r-real-ip": "127.0.0.1",
      ...extraHeaders,
    },
  });
}

describe("/api/native-agents", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    if (global._agentBoardOverrideTokens) global._agentBoardOverrideTokens.clear();
    mockAuthorizeAdminRequest.mockResolvedValue({
      ok: false,
      response: new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    });
    mockHasTrustedPeerHeaders.mockReturnValue(true);
    mockGetSettings.mockResolvedValue({});
    mockGetBoardSettings.mockResolvedValue({ conflict_policy: "warn", auto_open_on_conflict: false });
    mockValidateApiKey.mockResolvedValue(true);
    mockDetectOrphans.mockResolvedValue({ checked: 0, orphaned: [] });
    mockMarkStale.mockResolvedValue({ checked: 0, markedStale: [] });
    mockListAudit.mockResolvedValue([]);
    mockGetDriftReport.mockResolvedValue(null);
    mockListQuarantine.mockResolvedValue([]);
    mockListPresets.mockReturnValue([{ preset: "parallel-dev" }]);
    mockShadowListBackups.mockReturnValue([]);
    mockGetSetupStatus.mockReturnValue({ readyCount: 5, totalCount: 8, hookEngine: "rust", components: [] });
    mockResolveGitContext.mockReturnValue(null);
    mockClassifyShellCommand.mockReturnValue([]);
  });

  describe("GET /api/native-agents", () => {
    it("rejects non-admin GET requests", async () => {
      const res = await GET(makeGetRequest());
      expect(res.status).toBe(401);
      expect(mockListAgents).not.toHaveBeenCalled();
    });

    it("returns full board state for admin", async () => {
      mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
      mockListAgents.mockResolvedValue([{ sessionId: "s1", status: "active" }]);
      mockGetPlannedVsActual.mockResolvedValue({ planned: [], actual: [], drift: [] });
      mockCheckConflicts.mockResolvedValue({ conflicts: [] });
      mockListRooms.mockResolvedValue([{ id: "r1", topic: "Sync" }]);
      mockListEvents.mockResolvedValue([{ id: 1, op: "edit" }]);
      mockGetBoardSettings.mockResolvedValue({ conflictPolicy: "warn" });
      mockReadAntigravityLeases.mockResolvedValue([]);

      const res = await GET(makeGetRequest("?projectRoot=/tmp/repo"));
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json).toMatchObject({
        agents: [{ sessionId: "s1", status: "active" }],
        claims: { planned: [], actual: [], drift: [] },
        drift: { planned: [], actual: [], drift: [] },
        conflicts: { conflicts: [] },
        rooms: [{ id: "r1", topic: "Sync" }],
        events: [{ id: 1, op: "edit" }],
        audit: [],
        quarantineCount: 0,
        lifecycle: {
          orphans: { checked: 0, orphaned: [] },
          stale: { checked: 0, markedStale: [] },
          counts: { active: 1 },
        },
        settings: { conflictPolicy: "warn" },
        presets: [{ preset: "parallel-dev" }],
        antigravityLeases: [],
        shadowBackups: [],
        setup: { readyCount: 5, totalCount: 8, hookEngine: "rust", components: [] },
      });
      expect(typeof json.rev).toBe("number");
      expect(mockListAgents).toHaveBeenCalledWith({ projectRoot: "/tmp/repo" });
    });

    it("rejects invalid projectRoot query param", async () => {
      mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
      const res = await GET(makeGetRequest(`?projectRoot=${"a".repeat(513)}`));
      expect(res.status).toBe(400);
    });

    it("aggregates conflicts across active agents and enriches rooms via getRoom", async () => {
      mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
      mockListAgents.mockResolvedValue([
        { session_id: "s1", status: "active" },
        { session_id: "s2", status: "done" },
      ]);
      mockGetPlannedVsActual.mockResolvedValue({
        planned: ["/tmp/a.js"],
        actual: [],
        claims: [
          { session_id: "s1", path: "/tmp/a.js", kind: "editing" },
          { session_id: "s2", path: "/tmp/b.js", kind: "planned" },
        ],
      });
      const err400 = new Error("sessionId is required");
      err400.status = 400;
      mockCheckConflicts
        .mockRejectedValueOnce(err400)
        .mockResolvedValueOnce([
          {
            path: "/tmp/a.js",
            otherSessionId: "s3",
            otherHarness: "codex",
            otherTask: "Edit",
            reason: "claimed",
            severity: "high",
          },
        ]);
      mockListRooms.mockResolvedValue([{ id: "r1", topic: "Sync", memberCount: 2 }]);
      mockGetRoom.mockResolvedValue({
        id: "r1",
        members: [{ member_id: "s1", role: "owner" }],
        messages: [{ id: 1, body: "hi" }],
        tally: null,
      });
      mockListEvents.mockResolvedValue([]);
      mockGetBoardSettings.mockResolvedValue({ conflict_policy: "warn" });
      mockReadAntigravityLeases.mockResolvedValue({ exists: false, leases: [] });

      const res = await GET(makeGetRequest("?projectRoot=/tmp/repo"));
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.conflicts).toEqual([
        {
          sessionId: "s1",
          path: "/tmp/a.js",
          otherSessionId: "s3",
          otherHarness: "codex",
          otherTask: "Edit",
          reason: "claimed",
          severity: "high",
        },
      ]);
      expect(mockCheckConflicts).toHaveBeenCalledWith({
        projectRoot: "/tmp/repo",
        sessionId: "s1",
        paths: ["/tmp/a.js"],
      });
      expect(json.rooms).toEqual([
        {
          id: "r1",
          topic: "Sync",
          memberCount: 2,
          members: [{ member_id: "s1", role: "owner" }],
          messages: [{ id: 1, body: "hi" }],
          tally: null,
        },
      ]);
    });
  });

  describe("POST content-type and payload validation", () => {
    it("returns 415 for non-json content-type and 400 for malformed json", async () => {
      const badCt = await POST(
        new Request("http://127.0.0.1:20128/api/native-agents", {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "{}",
        })
      );
      expect(badCt.status).toBe(415);

      const badJson = await POST(makePostRequest("{not-json"));
      expect(badJson.status).toBe(400);
    });

    it("rejects unknown actions and extra keys", async () => {
      const unknown = await POST(makePostRequest({ action: "agent.nuke", sessionId: "s1" }));
      expect(unknown.status).toBe(400);

      const extraKey = await POST(
        makePostRequest({ action: "agent.register", sessionId: "s1", extra: 1 })
      );
      expect(extraKey.status).toBe(400);
    });

    it("enforces length limits, null-byte checks, and enum checks", async () => {
      const longTask = await POST(
        makePostRequest({ action: "agent.register", sessionId: "s1", task: "x".repeat(501) })
      );
      expect(longTask.status).toBe(400);

      const nullPath = await POST(
        makePostRequest({ action: "claim.add", sessionId: "s1", path: "/tmp/a\0b.js" })
      );
      expect(nullPath.status).toBe(400);

      const badOp = await POST(
        makePostRequest({ action: "event.record", sessionId: "s1", path: "/tmp/a.js", op: "drop" })
      );
      expect(badOp.status).toBe(400);

      const longTopic = await POST(
        makePostRequest({ action: "room.create", topic: "t".repeat(201), sessionId: "s1" })
      );
      expect(longTopic.status).toBe(400);

      const longBody = await POST(
        makePostRequest({
          action: "room.post",
          roomId: "r1",
          sessionId: "s1",
          body: "b".repeat(8001),
        })
      );
      expect(longBody.status).toBe(400);

      const badVote = await POST(
        makePostRequest({ action: "room.vote", roomId: "r1", sessionId: "s1", vote: "maybe" })
      );
      expect(badVote.status).toBe(400);
    });
  });

  describe("POST auth branches", () => {
    it("blocks hook actions when not direct loopback and not admin", async () => {
      mockHasTrustedPeerHeaders.mockReturnValue(false);
      const res = await POST(makePostRequest({ action: "agent.register", sessionId: "s1" }));
      expect(res.status).toBe(401);
      expect(mockRegisterAgent).not.toHaveBeenCalled();
    });

    it("validates Bearer API key when provided on loopback hook request", async () => {
      mockValidateApiKey.mockResolvedValue(false);
      const badKey = await POST(
        makePostRequest(
          { action: "agent.heartbeat", sessionId: "s1" },
          { authorization: "Bearer invalid-key" }
        )
      );
      expect(badKey.status).toBe(401);

      const badHeader = await POST(
        makePostRequest(
          { action: "agent.heartbeat", sessionId: "s1" },
          { authorization: "Basic abc" }
        )
      );
      expect(badHeader.status).toBe(401);

      mockValidateApiKey.mockResolvedValue(true);
      mockHeartbeat.mockResolvedValue({ ok: true });
      const goodKey = await POST(
        makePostRequest(
          { action: "agent.heartbeat", sessionId: "s1" },
          { authorization: "Bearer valid-key" }
        )
      );
      expect(goodKey.status).toBe(200);
    });

    it("enforces admin-only auth for settings.set, room.close, and room.post as human", async () => {
      const s = await POST(makePostRequest({ action: "settings.set", conflictPolicy: "block" }));
      expect(s.status).toBe(401);
      expect(mockSetBoardSettings).not.toHaveBeenCalled();

      const c = await POST(makePostRequest({ action: "room.close", roomId: "r1" }));
      expect(c.status).toBe(401);
      expect(mockCloseRoom).not.toHaveBeenCalled();

      const h = await POST(
        makePostRequest({ action: "room.post", roomId: "r1", from: "human", body: "Stop" })
      );
      expect(h.status).toBe(401);
      expect(mockPostMessage).not.toHaveBeenCalled();
    });

    it("allows admin-only actions when authorizeAdminRequest succeeds", async () => {
      mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
      mockSetBoardSettings.mockResolvedValue({ conflictPolicy: "block" });
      mockCloseRoom.mockResolvedValue({ id: "r1", status: "closed" });
      mockPostMessage.mockResolvedValue({ id: 10, from: "human" });

      const s = await POST(makePostRequest({ action: "settings.set", conflictPolicy: "block" }));
      expect(s.status).toBe(200);
      expect(mockSetBoardSettings).toHaveBeenCalledWith(process.cwd(), {
        conflictPolicy: "block",
        conflict_policy: "block",
      });

      const sSnake = await POST(
        makePostRequest({
          action: "settings.set",
          projectRoot: "/tmp/repo",
          conflict_policy: "warn",
          recentEditMinutes: 15,
          protect_deletes: false,
        })
      );
      expect(sSnake.status).toBe(200);
      expect(mockSetBoardSettings).toHaveBeenCalledWith("/tmp/repo", {
        conflictPolicy: "warn",
        conflict_policy: "warn",
        recentEditMinutes: 15,
        recent_edit_minutes: 15,
        protectDeletes: false,
        protect_deletes: false,
      });

      const c = await POST(
        makePostRequest({ action: "room.close", roomId: "r1", decision: "Approved" })
      );
      expect(c.status).toBe(200);
      expect(mockCloseRoom).toHaveBeenCalledWith({
        action: "room.close",
        roomId: "r1",
        decision: "Approved",
        closedBy: "human",
      });

      const h = await POST(
        makePostRequest({ action: "room.post", roomId: "r1", from: "human", body: "Proceed" })
      );
      expect(h.status).toBe(200);
      expect(mockPostMessage).toHaveBeenCalledWith({
        action: "room.post",
        roomId: "r1",
        from: "human",
        kind: "note",
        body: "Proceed",
        refs: [],
      });
    });
  });

  describe("POST happy paths and error sanitization", () => {
    it("dispatches agent and claim actions to agentBoard", async () => {
      mockRegisterAgent.mockResolvedValue({ sessionId: "s1", status: "active" });
      mockEndAgent.mockResolvedValue({ sessionId: "s1", status: "done" });
      mockAddClaims.mockResolvedValue({ claims: [{ path: "/tmp/a.js" }] });
      mockReleaseClaims.mockResolvedValue({ released: 1 });
      mockRecordFileEvent.mockResolvedValue({ id: 1 });
      mockCheckConflicts.mockResolvedValue({ conflicts: [] });

      const r1 = await POST(
        makePostRequest({
          action: "agent.register",
          sessionId: "s1",
          harness: "claude",
          task: "Fix auth",
          pid: 1234,
        })
      );
      expect(r1.status).toBe(200);
      expect(mockRegisterAgent).toHaveBeenCalledWith({
        action: "agent.register",
        sessionId: "s1",
        harness: "claude",
        model: "",
        cwd: "",
        projectRoot: "",
        task: "Fix auth",
        status: "active",
        pid: 1234,
      });

      const r2 = await POST(
        makePostRequest({ action: "claim.add", sessionId: "s1", path: "/tmp/a.js", leaseMinutes: 9999 })
      );
      expect(r2.status).toBe(200);
      expect(mockAddClaims).toHaveBeenCalledWith("s1", ["/tmp/a.js"], {
        kind: "planned",
        intent: "",
        cwd: "",
        projectRoot: "",
        leaseMinutes: 1440,
      });

      const r3 = await POST(makePostRequest({ action: "claim.release", sessionId: "s1" }));
      expect(r3.status).toBe(200);
      expect(mockReleaseClaims).toHaveBeenCalledWith("s1", null, { kind: "released" });

      const r4 = await POST(
        makePostRequest({ action: "event.record", sessionId: "s1", path: "/tmp/a.js", op: "edit" })
      );
      expect(r4.status).toBe(200);

      const r5 = await POST(
        makePostRequest({ action: "conflict.check", sessionId: "s1", paths: ["/tmp/a.js"], op: "delete" })
      );
      expect(r5.status).toBe(200);

      const r6 = await POST(makePostRequest({ action: "agent.end", sessionId: "s1" }));
      expect(r6.status).toBe(200);
    });

    it("dispatches meeting room actions and marks read when lastMessageId is returned", async () => {
      mockCreateRoom.mockResolvedValue({ id: "r1" });
      mockJoinRoom.mockResolvedValue({ joined: true });
      mockPostMessage.mockResolvedValue({ id: 5 });
      mockReadUnread.mockResolvedValue({ messages: [{ id: 5 }], lastMessageId: 5 });
      mockMarkRead.mockResolvedValue({ ok: true });
      mockVote.mockResolvedValue({ recorded: true });

      const c = await POST(
        makePostRequest({ action: "room.create", topic: "Refactor", sessionId: "s1", mode: "decision" })
      );
      expect(c.status).toBe(200);

      const j = await POST(
        makePostRequest({ action: "room.join", roomId: "r1", sessionId: "s2" })
      );
      expect(j.status).toBe(200);
      expect(mockJoinRoom).toHaveBeenCalledWith("r1", "s2", { role: "member" });

      const p = await POST(
        makePostRequest({
          action: "room.post",
          roomId: "r1",
          sessionId: "s1",
          kind: "proposal",
          body: "Split route",
        })
      );
      expect(p.status).toBe(200);

      const rd = await POST(
        makePostRequest({ action: "room.read", roomId: "r1", sessionId: "s2", maxTokens: 5000 })
      );
      expect(rd.status).toBe(200);
      expect(mockReadUnread).toHaveBeenCalledWith({
        action: "room.read",
        roomId: "r1",
        sessionId: "s2",
        projectRoot: "",
        cwd: "",
        maxTokens: 2000,
        markAsRead: true,
      });
      expect(mockMarkRead).toHaveBeenCalledWith("r1", "s2", 5);

      const v = await POST(
        makePostRequest({ action: "room.vote", roomId: "r1", sessionId: "s2", vote: "yes" })
      );
      expect(v.status).toBe(200);
      expect(mockVote).toHaveBeenCalledWith({
        action: "room.vote",
        roomId: "r1",
        from: "s2",
        sessionId: "s2",
        vote: "yes",
      });
    });

    it("handles room.vote with from/choice and admin check, conflict.check default sessionId, room.close saveCheckpoint, room.post handoff, and room.create decisionThreshold", async () => {
      mockVote.mockResolvedValue({ recorded: true });
      mockCheckConflicts.mockResolvedValue([]);
      mockCloseRoom.mockResolvedValue({ id: "r1", status: "closed" });
      mockPostMessage.mockResolvedValue({ id: 9 });
      mockCreateRoom.mockResolvedValue({ id: "r2" });

      const humanVoteDenied = await POST(
        makePostRequest({ action: "room.vote", roomId: "r1", from: "human", choice: "no" })
      );
      expect(humanVoteDenied.status).toBe(401);

      const anonConflict = await POST(
        makePostRequest({ action: "conflict.check", paths: ["/tmp/a.js"] })
      );
      expect(anonConflict.status).toBe(200);
      expect(mockCheckConflicts).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: "__anonymous__", paths: ["/tmp/a.js"] })
      );

      const handoffPost = await POST(
        makePostRequest({
          action: "room.post",
          roomId: "r1",
          sessionId: "s1",
          kind: "handoff",
          title: "Handing off auth",
          body: "",
          handoff: { workingOn: "auth", unfinishedFiles: ["/tmp/a.js"], nextSteps: ["test"] },
        })
      );
      expect(handoffPost.status).toBe(200);
      expect(mockPostMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "handoff",
          title: "Handing off auth",
          body: "",
          handoff: { workingOn: "auth", unfinishedFiles: ["/tmp/a.js"], nextSteps: ["test"] },
        })
      );

      const badThreshold = await POST(
        makePostRequest({
          action: "room.create",
          topic: "Vote",
          sessionId: "s1",
          decisionThreshold: 1.5,
        })
      );
      expect(badThreshold.status).toBe(400);

      const okThreshold = await POST(
        makePostRequest({
          action: "room.create",
          topic: "Vote",
          sessionId: "s1",
          mode: "decision",
          decisionThreshold: 0.75,
        })
      );
      expect(okThreshold.status).toBe(200);
      expect(mockCreateRoom).toHaveBeenCalledWith(
        expect.objectContaining({ decisionThreshold: 0.75 })
      );

      mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
      const humanVoteOk = await POST(
        makePostRequest({ action: "room.vote", roomId: "r1", from: "human", choice: "yes" })
      );
      expect(humanVoteOk.status).toBe(200);
      expect(mockVote).toHaveBeenCalledWith({
        action: "room.vote",
        roomId: "r1",
        from: "human",
        sessionId: "human",
        vote: "yes",
      });

      const closeWithCp = await POST(
        makePostRequest({
          action: "room.close",
          roomId: "r1",
          decision: "Done",
          saveCheckpoint: true,
        })
      );
      expect(closeWithCp.status).toBe(200);
      expect(mockCloseRoom).toHaveBeenCalledWith({
        action: "room.close",
        roomId: "r1",
        decision: "Done",
        closedBy: "human",
        saveCheckpoint: true,
      });
    });

    it("returns generic error messages without leaking internal details", async () => {
      mockRegisterAgent.mockRejectedValue(new Error("SQLITE_CANTOPEN: /home/tuong/.9router/secret.db"));
      const res = await POST(makePostRequest({ action: "agent.register", sessionId: "s1" }));
      expect(res.status).toBe(500);
      const json = await res.json();
      expect(json.error).toBe("Failed to process native agents request");
      expect(JSON.stringify(json)).not.toContain("SQLITE_CANTOPEN");
    });
  });

  describe("v2 API actions, validation, auth, and event linkage", () => {
    it("derives git context from cwd on agent.register and accepts scope/mode on claim.add", async () => {
      mockResolveGitContext.mockReturnValue({
        repo_root: "/tmp/repo/.git",
        worktree_root: "/tmp/repo-wt",
        branch: "feat/v2",
      });
      mockRegisterAgent.mockResolvedValue({ session_id: "s1", branch: "feat/v2" });
      mockAddClaims.mockResolvedValue([{ id: 1, scope: "repo-lock", mode: "read-pin" }]);

      const reg = await POST(
        makePostRequest({
          action: "agent.register",
          sessionId: "s1",
          harness: "claude",
          cwd: "/tmp/repo-wt",
          pid: 4321,
        })
      );
      expect(reg.status).toBe(200);
      expect(mockResolveGitContext).toHaveBeenCalledWith("/tmp/repo-wt");
      expect(mockRegisterAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "s1",
          pid: 4321,
          repoRoot: "/tmp/repo/.git",
          worktreeRoot: "/tmp/repo-wt",
          branch: "feat/v2",
        })
      );

      const claim = await POST(
        makePostRequest({
          action: "claim.add",
          sessionId: "s1",
          scope: "repo-lock",
          mode: "read-pin",
        })
      );
      expect(claim.status).toBe(200);
      expect(mockAddClaims).toHaveBeenCalledWith(
        "s1",
        [],
        expect.objectContaining({ scope: "repo-lock", mode: "read-pin" })
      );

      const badScope = await POST(
        makePostRequest({ action: "claim.add", sessionId: "s1", path: "/tmp/a.js", scope: "ast" })
      );
      expect(badScope.status).toBe(400);
    });

    it("classifies shell commands in conflict.check and auto-opens conflict-resolution room on warn/block", async () => {
      mockClassifyShellCommand.mockReturnValue([
        { op: "git_reset_hard", paths: [], worktreeLevel: true, reason: "git reset --hard" },
      ]);
      mockCheckConflicts.mockResolvedValue([
        {
          path: "/tmp/repo-wt",
          otherSessionId: "s2",
          otherHarness: "codex",
          otherTask: "Edit auth",
          reason: "worktree_destructive",
          severity: "high",
        },
      ]);
      mockGetBoardSettings.mockResolvedValue({
        conflict_policy: "warn",
        auto_open_on_conflict: true,
      });
      mockCreateRoom.mockResolvedValue({ id: "room_conflict_1", mode: "conflict-resolution" });
      mockPostMessage.mockResolvedValue({ id: 10 });

      const res = await POST(
        makePostRequest({
          action: "conflict.check",
          sessionId: "s1",
          command: "git reset --hard HEAD~1",
          cwd: "/tmp/repo-wt",
        })
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.worktreeLevel).toBe(true);
      expect(json.shellGuard).toHaveLength(1);
      expect(json.conflictRoom).toEqual({ id: "room_conflict_1", mode: "conflict-resolution" });
      expect(mockCreateRoom).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: "conflict-resolution",
          createdBy: "s1",
          members: ["s1", "s2"],
        })
      );
    });

    it("opens review room when claim.release has readyForReview=true", async () => {
      mockReleaseClaims.mockResolvedValue({ releasedCount: 2 });
      mockListEvents.mockResolvedValue([
        { path: "/tmp/a.js", sha_after: "abc123" },
      ]);
      mockCreateRoom.mockResolvedValue({ id: "room_rev_1", mode: "review" });
      mockPostMessage.mockResolvedValue({ id: 20 });

      const res = await POST(
        makePostRequest({
          action: "claim.release",
          sessionId: "s1",
          paths: ["/tmp/a.js"],
          kind: "done",
          readyForReview: true,
          reviewers: ["s2"],
        })
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.releasedCount).toBe(2);
      expect(json.reviewRoom).toEqual({ id: "room_rev_1", mode: "review" });
      expect(mockCreateRoom).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: "review",
          createdBy: "s1",
          members: ["s2"],
        })
      );
      expect(mockPostMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          roomId: "room_rev_1",
          kind: "review",
          body: expect.stringContaining("abc123"),
        })
      );
    });

    it("enforces admin auth on shadow.restore, audit, settings.preset, quarantine, and override.approveOnce", async () => {
      for (const payload of [
        { action: "shadow.restore", id: "abc123" },
        { action: "audit.list" },
        { action: "audit.export" },
        { action: "settings.preset", preset: "strict-refactor" },
        { action: "room.quarantine.list", roomId: "r1" },
        { action: "room.quarantine.approve", roomId: "r1", messageId: 1 },
        { action: "room.quarantine.mute", roomId: "r1", memberId: "s2" },
        { action: "override.approveOnce", sessionId: "s1" },
      ]) {
        const res = await POST(makePostRequest(payload));
        expect(res.status).toBe(401);
      }
    });

    it("executes shadow, audit, preset, room ack/respond, quarantine, handoff, and one-time override actions", async () => {
      mockShadowBackup.mockReturnValue({ id: "bk_1", files: [{ originalPath: "/tmp/a.js" }] });
      mockShadowListBackups.mockReturnValue([{ id: "bk_1" }]);
      mockShadowRestore.mockReturnValue({ id: "bk_1", restored: ["/tmp/a.js"] });
      mockListAudit.mockResolvedValue([{ id: 1, action: "override_approve_once" }]);
      mockExportAudit.mockResolvedValue({ count: 1, events: [] });
      mockSetBoardSettings.mockResolvedValue({ preset: "strict-refactor", conflict_policy: "block" });
      mockRecordReceipt.mockResolvedValue({ status: "acknowledged", updated: true });
      mockPostMessage.mockResolvedValue({ id: 55 });
      mockListQuarantine.mockResolvedValue([{ id: 9, securityLevel: "blocked" }]);
      mockApproveQuarantined.mockResolvedValue({ approved: true, messageId: 9 });
      mockMuteSender.mockResolvedValue({ roomId: "r1", memberId: "s2", muted: true });
      mockCreateHandoff.mockResolvedValue({ roomId: "r1", status: "pending_handoff" });
      mockAcceptHandoff.mockResolvedValue({ roomId: "r1", status: "accepted" });

      const sb = await POST(makePostRequest({ action: "shadow.backup", path: "/tmp/a.js" }));
      expect(sb.status).toBe(200);
      const sl = await POST(makePostRequest({ action: "shadow.list" }));
      expect(sl.status).toBe(200);

      const ack = await POST(
        makePostRequest({ action: "room.ack", roomId: "r1", messageId: 5, sessionId: "s1" })
      );
      expect(ack.status).toBe(200);
      expect(mockRecordReceipt).toHaveBeenCalledWith("r1", 5, "s1", "acknowledged");

      const resp = await POST(
        makePostRequest({
          action: "room.respond",
          roomId: "r1",
          messageId: 5,
          sessionId: "s1",
          body: "Done",
        })
      );
      expect(resp.status).toBe(200);
      expect(mockRecordReceipt).toHaveBeenCalledWith("r1", 5, "s1", "responded");

      const hc = await POST(
        makePostRequest({
          action: "handoff.create",
          roomId: "r1",
          from: "s1",
          to: "s2",
          ticket: {
            completed: "part1",
            remaining: "part2",
            dead_ends: [],
            verify_cmd: "npm test",
            next_action: "run tests",
          },
        })
      );
      expect(hc.status).toBe(200);

      const ha = await POST(
        makePostRequest({ action: "handoff.accept", roomId: "r1", sessionId: "s2" })
      );
      expect(ha.status).toBe(200);

      mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
      expect((await POST(makePostRequest({ action: "shadow.restore", id: "bk_1" }))).status).toBe(200);
      expect((await POST(makePostRequest({ action: "audit.list", limit: 10 }))).status).toBe(200);
      expect((await POST(makePostRequest({ action: "audit.export" }))).status).toBe(200);
      expect(
        (await POST(makePostRequest({ action: "settings.preset", preset: "strict-refactor" }))).status
      ).toBe(200);
      expect(
        (await POST(makePostRequest({ action: "room.quarantine.list", roomId: "r1" }))).status
      ).toBe(200);
      expect(
        (
          await POST(
            makePostRequest({ action: "room.quarantine.approve", roomId: "r1", messageId: 9 })
          )
        ).status
      ).toBe(200);
      expect(
        (
          await POST(
            makePostRequest({ action: "room.quarantine.mute", roomId: "r1", memberId: "s2" })
          )
        ).status
      ).toBe(200);

      const ov = await POST(
        makePostRequest({ action: "override.approveOnce", sessionId: "s1", reason: "Hotfix" })
      );
      expect(ov.status).toBe(200);
      const ovJson = await ov.json();
      expect(ovJson.ttlSeconds).toBe(300);

      mockCheckConflicts.mockResolvedValue([{ path: "/tmp/a.js", otherSessionId: "s2", reason: "claimed" }]);
      const cc1 = await POST(
        makePostRequest({ action: "conflict.check", sessionId: "s1", path: "/tmp/a.js" })
      );
      expect(cc1.status).toBe(200);
      const cc1Json = await cc1.json();
      expect(cc1Json.overrideApplied).toBe(true);
      expect(cc1Json.conflicts).toEqual([]);

      const cc2 = await POST(
        makePostRequest({ action: "conflict.check", sessionId: "s1", path: "/tmp/a.js" })
      );
      expect(cc2.status).toBe(200);
      const cc2Json = await cc2.json();
      expect(cc2Json).toHaveLength(1);
    });

    it("executes fs_undo end-to-end with shadowBackup.js across backup, edit, seal, restore('last'), and post-agent human-edit drift skip", async () => {
      const actualShadow = await vi.importActual("@/lib/agents/shadowBackup");
      mockShadowBackup.mockImplementation(actualShadow.backup);
      mockShadowListBackups.mockImplementation(actualShadow.listBackups);
      mockShadowRestore.mockImplementation(actualShadow.restore);
      mockShadowSealBackup.mockImplementation(actualShadow.sealBackup);
      mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-fs-undo-e2e-"));
      const prevDataDir = process.env.DATA_DIR;
      process.env.DATA_DIR = path.join(tmpDir, "data");
      const workDir = path.join(tmpDir, "repo");
      fs.mkdirSync(workDir, { recursive: true });
      const targetFile = path.join(workDir, "app.js");
      fs.writeFileSync(targetFile, "export const v = 1;\n");

      const routeRestCaller = async (method, urlPath, body) => {
        const res =
          method === "GET"
            ? await GET(makeGetRequest(urlPath.replace("/api/native-agents", "")))
            : await POST(makePostRequest(body));
        const json = await res.json();
        if (!res.ok) {
          const err = new Error(json?.error || `HTTP ${res.status}`);
          err.status = res.status;
          err.payload = json;
          throw err;
        }
        return json;
      };

      try {
        const write1 = await handleJsonRpcMessage(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "file_write",
              arguments: {
                path: targetFile,
                cwd: workDir,
                content: "export const v = 2;\n",
                sessionId: "s-undo",
              },
            },
          },
          { restCaller: routeRestCaller, env: { ...process.env, NATIVE_ACTIVITY_PATH: path.join(tmpDir, "act.jsonl") } }
        );
        expect(write1.result.isError).toBe(false);
        const write1Data = JSON.parse(write1.result.content[0].text);
        expect(write1Data.checkpointId).toBeTruthy();
        expect(fs.readFileSync(targetFile, "utf8")).toBe("export const v = 2;\n");

        const undoOk = await handleJsonRpcMessage(
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "fs_undo",
              arguments: { checkpointId: "last", cwd: workDir, sessionId: "s-undo" },
            },
          },
          { restCaller: routeRestCaller, env: { ...process.env, NATIVE_ACTIVITY_PATH: path.join(tmpDir, "act.jsonl") } }
        );
        expect(undoOk.result.isError).toBe(false);
        const undoOkData = JSON.parse(undoOk.result.content[0].text);
        expect(undoOkData.restored).toEqual([fs.realpathSync(targetFile)]);
        expect(undoOkData.skipped).toEqual([]);
        expect(fs.readFileSync(targetFile, "utf8")).toBe("export const v = 1;\n");

        const cp2 = await routeRestCaller("POST", "/api/native-agents", {
          action: "shadow.backup",
          sessionId: "s-undo-2",
          paths: [targetFile],
          cwd: workDir,
          projectRoot: workDir,
        });
        const agentEdit = "export const v = 3;\n";
        fs.writeFileSync(targetFile, agentEdit);
        const agentSha = crypto.createHash("sha256").update(agentEdit).digest("hex");
        await routeRestCaller("POST", "/api/native-agents", {
          action: "shadow.seal",
          id: cp2.id,
          hashes: { [targetFile]: agentSha },
          cwd: workDir,
          projectRoot: workDir,
        });

        fs.writeFileSync(targetFile, "export const v = 999;\n");

        const undoDrift = await handleJsonRpcMessage(
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "fs_undo",
              arguments: { checkpointId: "last", cwd: workDir, sessionId: "s-undo-2" },
            },
          },
          { restCaller: routeRestCaller, env: { ...process.env, NATIVE_ACTIVITY_PATH: path.join(tmpDir, "act.jsonl") } }
        );
        expect(undoDrift.result.isError).toBe(false);
        const driftData = JSON.parse(undoDrift.result.content[0].text);
        expect(driftData.restored).toEqual([]);
        expect(driftData.skipped).toEqual([
          { path: fs.realpathSync(targetFile), reason: "modified_after_agent_edit" },
        ]);
        expect(fs.readFileSync(targetFile, "utf8")).toBe("export const v = 999;\n");
      } finally {
        if (prevDataDir === undefined) delete process.env.DATA_DIR;
        else process.env.DATA_DIR = prevDataDir;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
