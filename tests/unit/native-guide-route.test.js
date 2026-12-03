import { beforeEach, describe, expect, it, vi } from "vitest";

const mockAuthorizeAdminRequest = vi.fn();
const mockHasTrustedPeerHeaders = vi.fn();
const mockGetSettings = vi.fn();
const mockValidateApiKey = vi.fn();
const mockGetGuideStatus = vi.fn();
const mockListKnowledgeItems = vi.fn();
const mockLoadCompactionCheckpoints = vi.fn();
const mockReadAssetContent = vi.fn();
const mockRoutePromptContext = vi.fn();
const mockSaveCompactionCheckpoint = vi.fn();
const mockGetKeyProfiles = vi.fn();
const mockGetSessionProfiles = vi.fn();
const mockSetKeyProfile = vi.fn();
const mockSetSessionMode = vi.fn();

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

vi.mock("@/lib/knowledge/knowledgeBroker", () => ({
  getGuideStatus: (...args) => mockGetGuideStatus(...args),
  listKnowledgeItems: (...args) => mockListKnowledgeItems(...args),
  loadCompactionCheckpoints: (...args) => mockLoadCompactionCheckpoints(...args),
  readAssetContent: (...args) => mockReadAssetContent(...args),
  redactSecrets: (text) => String(text || "").replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]"),
  routePromptContext: (...args) => mockRoutePromptContext(...args),
  saveCompactionCheckpoint: (...args) => mockSaveCompactionCheckpoint(...args),
}));

vi.mock("@/lib/control/controlRegistry", () => ({
  SMART_MODES: [{ id: "code" }, { id: "eco" }, { id: "research" }],
  getKeyProfiles: (...args) => mockGetKeyProfiles(...args),
  getSessionProfiles: (...args) => mockGetSessionProfiles(...args),
  setKeyProfile: (...args) => mockSetKeyProfile(...args),
  setSessionMode: (...args) => mockSetSessionMode(...args),
}));

const { POST } = await import("@/app/api/native-guide/route");

function makeJsonRequest(body, extraHeaders = {}) {
  const port = process.env.PORT || "20128";
  return new Request(`http://127.0.0.1:${port}/api/native-guide`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      "x-9r-real-ip": "127.0.0.1",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

describe("POST /api/native-guide", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthorizeAdminRequest.mockResolvedValue({
      ok: false,
      response: new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    });
    mockHasTrustedPeerHeaders.mockReturnValue(true);
    mockGetSettings.mockResolvedValue({ requireLogin: false });
    mockValidateApiKey.mockResolvedValue(true);
  });

  it("passes default viewport offset and maxChars to readAssetContent", async () => {
    mockReadAssetContent.mockResolvedValue({
      id: "rule:demo",
      content: "hello",
      offset: 0,
      maxChars: 8192,
      totalChars: 5,
      truncated: false,
      nextOffset: null,
    });

    const res = await POST(makeJsonRequest({ action: "read_asset", type: "rule", id: "rule:demo" }));
    expect(res.status).toBe(200);
    expect(mockReadAssetContent).toHaveBeenCalledWith("rule", "rule:demo", { offset: 0, maxChars: 8192 });
    const json = await res.json();
    expect(json.content).toBe("hello");
  });

  it("clamps read_asset offset and maxChars and rejects unknown keys", async () => {
    mockReadAssetContent.mockResolvedValue({ id: "skill:1", content: "slice" });

    const res = await POST(
      makeJsonRequest({
        action: "read_asset",
        type: "skill",
        id: "skill:1",
        offset: 5000000,
        maxChars: 100,
      })
    );
    expect(res.status).toBe(200);
    expect(mockReadAssetContent).toHaveBeenCalledWith("skill", "skill:1", {
      offset: 1000000,
      maxChars: 512,
    });

    const badExtra = await POST(
      makeJsonRequest({
        action: "read_asset",
        type: "skill",
        id: "skill:1",
        extra: true,
      })
    );
    expect(badExtra.status).toBe(400);

    const badOffset = await POST(
      makeJsonRequest({
        action: "read_asset",
        type: "skill",
        id: "skill:1",
        offset: "not-a-number",
      })
    );
    expect(badOffset.status).toBe(400);
  });

  it("returns 404 when read_asset target is missing", async () => {
    mockReadAssetContent.mockResolvedValue(null);
    const res = await POST(makeJsonRequest({ action: "read_asset", type: "rule", id: "missing" }));
    expect(res.status).toBe(404);
  });

  it("routes btw as ephemeral read-only hook action without touching route behavior", async () => {
    mockRoutePromptContext.mockResolvedValue({
      mode: "code",
      injectedText: "[rule] demo",
      selectedItems: [{ id: "rule:demo", source: "rule", tokens: 5 }],
      usedTokens: 5,
    });

    const res = await POST(
      makeJsonRequest({
        action: "btw",
        prompt: "quick check on auth",
        sessionKey: "sess-1",
        cwd: "/tmp/proj",
        harness: "claude",
      })
    );
    expect(res.status).toBe(200);
    expect(mockRoutePromptContext).toHaveBeenCalledWith({
      prompt: "quick check on auth",
      cwd: "/tmp/proj",
      sessionKey: "sess-1",
      keyId: "",
      maxTokens: 450,
      harness: "claude",
      ephemeral: true,
    });
    const json = await res.json();
    expect(json.ephemeral).toBe(true);
    expect(json.injectedText).toBe("[rule] demo");
  });

  it("validates btw payload strictly", async () => {
    const res = await POST(
      makeJsonRequest({
        action: "btw",
        prompt: "ok",
        harness: "unknown",
      })
    );
    expect(res.status).toBe(400);
    expect(mockRoutePromptContext).not.toHaveBeenCalled();
  });

  it("builds handoff draft combining saved checkpoint with goal and files", async () => {
    mockLoadCompactionCheckpoints.mockReturnValue({
      "sess-42": {
        summary: "Finished P0 schema updates",
        nextSteps: ["Wire route handlers", "Run vitest"],
        blockers: ["None"],
        modeId: "code",
        cwd: "/tmp/work",
        harness: "claude",
      },
    });

    const res = await POST(
      makeJsonRequest({
        action: "handoff.build",
        sessionKey: "sess-42",
        goal: "Complete P1-2 with sk-secret12345678 redacted",
        files: ["src/app/api/native-guide/route.js", "tests/unit/native-guide-route.test.js"],
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.checkpoint).toMatchObject({ summary: "Finished P0 schema updates", modeId: "code" });
    expect(json.files).toEqual([
      "src/app/api/native-guide/route.js",
      "tests/unit/native-guide-route.test.js",
    ]);
    expect(json.draftPrompt).toContain("Finished P0 schema updates");
    expect(json.draftPrompt).toContain("Wire route handlers; Run vitest");
    expect(json.draftPrompt).toContain("CWD: /tmp/work");
    expect(json.draftPrompt).toContain("[REDACTED]");
    expect(json.draftPrompt).not.toContain("sk-secret12345678");
    expect(json.estTokens).toBeGreaterThan(0);
  });

  it("builds handoff draft when no checkpoint exists and rejects invalid payloads", async () => {
    mockLoadCompactionCheckpoints.mockReturnValue({});

    const res = await POST(
      makeJsonRequest({
        action: "handoff.build",
        sessionKey: "fresh-sess",
        goal: "Start fresh task",
        cwd: "/tmp/fresh",
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.checkpoint).toBeNull();
    expect(json.files).toEqual([]);
    expect(json.draftPrompt).toContain("Start fresh task");
    expect(json.draftPrompt).toContain("CWD: /tmp/fresh");

    const tooManyFiles = await POST(
      makeJsonRequest({
        action: "handoff.build",
        sessionKey: "fresh-sess",
        goal: "Too many files",
        files: Array.from({ length: 31 }, (_, i) => `file-${i}.js`),
      })
    );
    expect(tooManyFiles.status).toBe(400);

    const missingGoal = await POST(
      makeJsonRequest({
        action: "handoff.build",
        sessionKey: "fresh-sess",
        goal: "   ",
      })
    );
    expect(missingGoal.status).toBe(400);
  });

  it("enforces auth and content-type guards", async () => {
    mockHasTrustedPeerHeaders.mockReturnValue(false);
    const unauth = await POST(makeJsonRequest({ action: "btw", prompt: "hello" }));
    expect(unauth.status).toBe(401);

    const badCt = await POST(
      new Request("http://127.0.0.1:20128/api/native-guide", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{}",
      })
    );
    expect(badCt.status).toBe(415);
  });

  it("blocks unauthenticated loopback read/hook calls when requireLogin is true and allows valid bearer key", async () => {
    mockGetSettings.mockResolvedValue({ requireLogin: true });
    mockRoutePromptContext.mockResolvedValue({
      mode: "code",
      injectedText: "[rule] demo",
      selectedItems: [],
      usedTokens: 0,
    });

    const unauth = await POST(makeJsonRequest({ action: "btw", prompt: "hello" }));
    expect(unauth.status).toBe(401);

    const withKey = await POST(
      makeJsonRequest({ action: "btw", prompt: "hello" }, { authorization: "Bearer nr-valid-key" })
    );
    expect(withKey.status).toBe(200);
    expect(mockValidateApiKey).toHaveBeenCalledWith("nr-valid-key");
  });

  it("requires authenticated write authorization for checkpoint.save", async () => {
    mockSaveCompactionCheckpoint.mockReturnValue({
      sessionKey: "sess-1",
      summary: "saved",
    });

    const unauth = await POST(
      makeJsonRequest({ action: "checkpoint.save", sessionKey: "sess-1", summary: "saved" })
    );
    expect(unauth.status).toBe(401);
    expect(mockSaveCompactionCheckpoint).not.toHaveBeenCalled();

    const withKey = await POST(
      makeJsonRequest(
        { action: "checkpoint.save", sessionKey: "sess-1", summary: "saved" },
        { authorization: "Bearer nr-valid-key" }
      )
    );
    expect(withKey.status).toBe(200);
    expect(mockSaveCompactionCheckpoint).toHaveBeenCalledTimes(1);
  });
});
