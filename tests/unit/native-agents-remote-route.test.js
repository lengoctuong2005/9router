import { beforeEach, describe, expect, it, vi } from "vitest";

const mockAuthorizeAdminRequest = vi.fn();
const mockGetSettings = vi.fn();
const mockHeartbeat = vi.fn();
const mockListAgents = vi.fn();
const mockListAudit = vi.fn();
const mockRecordAudit = vi.fn();
const mockGetBuildLockStatus = vi.fn();
const mockListPortLeases = vi.fn();
const mockListMergeQueue = vi.fn();
const mockListRemoteAlerts = vi.fn();
const mockPrioritizeConflict = vi.fn();
const mockProcessMergeQueue = vi.fn();
const mockResolveRemoteAlert = vi.fn();
const mockEnqueueSteeringDirective = vi.fn();

vi.mock("@/lib/auth/nativeAdminGuard", () => ({
  authorizeAdminRequest: (...args) => mockAuthorizeAdminRequest(...args),
  jsonResponse: (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    }),
}));

vi.mock("@/lib/db/index.js", () => ({
  getSettings: (...args) => mockGetSettings(...args),
}));

vi.mock("@/lib/agents/agentBoard", () => ({
  heartbeat: (...args) => mockHeartbeat(...args),
  listAgents: (...args) => mockListAgents(...args),
  listAudit: (...args) => mockListAudit(...args),
  recordAudit: (...args) => mockRecordAudit(...args),
}));

vi.mock("@/lib/agents/orchestrator", () => ({
  getBuildLockStatus: (...args) => mockGetBuildLockStatus(...args),
  listPortLeases: (...args) => mockListPortLeases(...args),
  listMergeQueue: (...args) => mockListMergeQueue(...args),
  listRemoteAlerts: (...args) => mockListRemoteAlerts(...args),
  prioritizeConflict: (...args) => mockPrioritizeConflict(...args),
  processMergeQueue: (...args) => mockProcessMergeQueue(...args),
  resolveRemoteAlert: (...args) => mockResolveRemoteAlert(...args),
}));

vi.mock("open-sse/services/runtimeSteering.js", () => ({
  enqueueSteeringDirective: (...args) => mockEnqueueSteeringDirective(...args),
}));

const { GET, POST } = await import("@/app/api/native-agents/remote/route.js");

describe("/api/native-agents/remote", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthorizeAdminRequest.mockResolvedValue({ ok: true });
    mockGetSettings.mockResolvedValue({ requireLogin: false, requireApiKey: false });
    mockListRemoteAlerts.mockResolvedValue([{ id: 7, kind: "conflict", title: "Conflict on x.js" }]);
    mockListAgents.mockResolvedValue([
      { session_id: "s1", harness: "claude", status: "active", context_pct: 77 },
      { session_id: "s2", harness: "gemini", status: "done", context_pct: 20 },
    ]);
    mockGetBuildLockStatus.mockResolvedValue([]);
    mockListPortLeases.mockResolvedValue([]);
    mockListMergeQueue.mockResolvedValue([]);
    mockListAudit.mockResolvedValue([{ action: "conflict_detected" }]);
  });

  it("blocks unauthenticated GET requests", async () => {
    mockAuthorizeAdminRequest.mockResolvedValue({
      ok: false,
      response: new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }),
    });
    const res = await GET(new Request("http://127.0.0.1:20128/api/native-agents/remote"));
    expect(res.status).toBe(401);
  });

  it("reports securityGate false when login/apiKey are disabled and true when both enabled", async () => {
    const res1 = await GET(new Request("http://127.0.0.1:20128/api/native-agents/remote"));
    expect(res1.status).toBe(200);
    const json1 = await res1.json();
    expect(json1.securityGate.hardenedForExternal).toBe(false);
    expect(json1.agents).toHaveLength(1);
    expect(json1.alerts).toHaveLength(1);

    mockGetSettings.mockResolvedValue({ requireLogin: true, requireApiKey: true });
    const res2 = await GET(new Request("http://127.0.0.1:20128/api/native-agents/remote"));
    const json2 = await res2.json();
    expect(json2.securityGate.hardenedForExternal).toBe(true);
  });

  it("handles pause, steer, and dismiss actions with strict payload checks", async () => {
    mockHeartbeat.mockResolvedValue({ session_id: "s1", status: "waiting" });
    mockEnqueueSteeringDirective.mockReturnValue({ queued: 1 });
    mockResolveRemoteAlert.mockResolvedValue({ id: 7, status: "resolved" });

    const rPause = await POST(
      new Request("http://127.0.0.1:20128/api/native-agents/remote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "pause", sessionId: "s1" }),
      })
    );
    expect(rPause.status).toBe(200);
    expect(mockHeartbeat).toHaveBeenCalledWith("s1", { status: "waiting" });

    const rSteer = await POST(
      new Request("http://127.0.0.1:20128/api/native-agents/remote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "steer", sessionId: "s1", directive: "Finish tests first" }),
      })
    );
    expect(rSteer.status).toBe(200);
    expect(mockEnqueueSteeringDirective).toHaveBeenCalledWith("s1", "Finish tests first", { source: "9remote" });

    const rDismiss = await POST(
      new Request("http://127.0.0.1:20128/api/native-agents/remote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "dismiss", alertId: 7 }),
      })
    );
    expect(rDismiss.status).toBe(200);
    expect(mockResolveRemoteAlert).toHaveBeenCalledWith(7, "dismissed");

    const rBad = await POST(
      new Request("http://127.0.0.1:20128/api/native-agents/remote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "unknown" }),
      })
    );
    expect(rBad.status).toBe(400);

    mockHeartbeat.mockResolvedValueOnce(null);
    const rMissing = await POST(
      new Request("http://127.0.0.1:20128/api/native-agents/remote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "pause", sessionId: "missing" }),
      })
    );
    expect(rMissing.status).toBe(404);

    const rExternalBlocked = await POST(
      new Request("https://remote.example.com/api/native-agents/remote", {
        method: "POST",
        headers: { "content-type": "application/json", host: "remote.example.com" },
        body: JSON.stringify({ action: "pause", sessionId: "s1" }),
      })
    );
    expect(rExternalBlocked.status).toBe(403);

    mockHeartbeat.mockRejectedValueOnce(new Error("SQLITE_CANTOPEN /secret/path"));
    const rLeak = await POST(
      new Request("http://127.0.0.1:20128/api/native-agents/remote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "pause", sessionId: "s1" }),
      })
    );
    expect(rLeak.status).toBe(500);
    const leakJson = await rLeak.json();
    expect(leakJson.error).toBe("Remote command failed");
  });
});
