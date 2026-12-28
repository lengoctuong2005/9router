import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";

let stateSeq = 0;

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body, init) => ({ status: init?.status || 200, body, json: async () => body }),
  },
}));

vi.mock("@/lib/oauth/providers", () => ({
  getProvider: vi.fn(),
  generateAuthData: vi.fn(async (provider, redirectUri) => {
    stateSeq += 1;
    return {
      authUrl: `https://auth.example/${provider}?state=state-${stateSeq}`,
      state: `state-${stateSeq}`,
      codeVerifier: `verifier-${stateSeq}`,
      redirectUri,
      flowType: "authorization_code_pkce",
    };
  }),
  exchangeTokens: vi.fn(async () => ({
    accessToken: "new-access",
    refreshToken: "new-refresh",
    expiresIn: 3600,
    scope: "user:inference",
  })),
  requestDeviceCode: vi.fn(),
  pollForToken: vi.fn(async () => ({
    success: true,
    tokens: { accessToken: "gh-new-access", refreshToken: "gh-new-refresh", expiresIn: 3600, name: "octocat" },
  })),
}));

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let GET;
let POST;
let oauthProviders;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-reconnect-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  oauthProviders = await import("@/lib/oauth/providers");
  ({ GET, POST } = await import("../../src/app/api/oauth/[provider]/[action]/route.js"));
});

beforeEach(() => {
  vi.clearAllMocks();
});

afterAll(async () => {
  if (db) {
    const { getAdapter } = await import("@/lib/db/driver.js");
    (await getAdapter()).close();
  }
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const getAuthorize = (provider, params = {}) => {
  const url = new URL(`http://localhost/api/oauth/${provider}/authorize`);
  url.searchParams.set("redirect_uri", params.redirectUri || "http://localhost/callback");
  if (params.reconnectConnectionId) {
    url.searchParams.set("reconnect_connection_id", params.reconnectConnectionId);
  }
  return GET(new Request(url.toString(), { method: "GET" }), {
    params: Promise.resolve({ provider, action: "authorize" }),
  });
};

const post = (provider, action, body) =>
  POST(
    new Request(`http://localhost/api/oauth/${provider}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ provider, action }) },
  );

const exchangeBody = { code: "c", redirectUri: "http://localhost/callback", codeVerifier: "v", state: "s" };

async function seedExpired(provider, name, priority, extra = {}) {
  const conn = await db.createProviderConnection({
    provider,
    authType: "oauth",
    name,
    priority,
    accessToken: "old-access",
    refreshToken: "old-refresh",
    expiresAt: "2026-11-30T00:00:00.000Z",
    testStatus: "unavailable",
    lastError: "OAuth access token has expired",
    providerSpecificData: { proxyPoolId: "pool-1" },
    ...extra,
  });
  await db.updateProviderConnection(conn.id, { isActive: false });
  return conn;
}

describe("OAuth reconnect keeps the existing connection", () => {
  it("/authorize -> /exchange with reconnectConnectionId refreshes tokens in place", async () => {
    const old = await seedExpired("claude", "QUI21 - work", 3);
    const before = (await db.getProviderConnections({ provider: "claude" })).length;

    const authRes = await getAuthorize("claude", { reconnectConnectionId: old.id });
    expect(authRes.status).toBe(200);
    expect(authRes.body.state).toBeTruthy();

    const res = await post("claude", "exchange", {
      code: "c",
      redirectUri: authRes.body.redirectUri,
      codeVerifier: authRes.body.codeVerifier,
      state: authRes.body.state,
      reconnectConnectionId: old.id,
    });
    expect(res.status).toBe(200);
    expect(res.body.connection.id).toBe(old.id);

    const list = await db.getProviderConnections({ provider: "claude" });
    expect(list).toHaveLength(before);
    const after = await db.getProviderConnectionById(old.id);
    expect(after).toMatchObject({
      name: "QUI21 - work",
      priority: 3,
      isActive: false,
      accessToken: "new-access",
      refreshToken: "new-refresh",
      testStatus: "active",
      lastError: null,
      providerSpecificData: { proxyPoolId: "pool-1" },
    });
    expect(new Date(after.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("enforces single-use server-bound state on /exchange", async () => {
    const old = await seedExpired("claude", "single-use", 4);
    const authRes = await getAuthorize("claude", { reconnectConnectionId: old.id });
    expect(authRes.status).toBe(200);

    const body = {
      code: "c",
      redirectUri: authRes.body.redirectUri,
      codeVerifier: authRes.body.codeVerifier,
      state: authRes.body.state,
      reconnectConnectionId: old.id,
    };

    const first = await post("claude", "exchange", body);
    expect(first.status).toBe(200);
    expect(oauthProviders.exchangeTokens).toHaveBeenCalledTimes(1);

    const replay = await post("claude", "exchange", body);
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe("Invalid or expired OAuth state");
    expect(oauthProviders.exchangeTokens).toHaveBeenCalledTimes(1);

    const missingState = await post("claude", "exchange", {
      code: "c",
      redirectUri: "http://localhost/callback",
      codeVerifier: "v",
      reconnectConnectionId: old.id,
    });
    expect(missingState.status).toBe(400);
    expect(missingState.body.error).toBe("Invalid or expired OAuth state");
    expect(oauthProviders.exchangeTokens).toHaveBeenCalledTimes(1);
  });

  it("rejects mismatched reconnectConnectionId, provider mismatch, and expired state", async () => {
    const connA = await seedExpired("claude", "acct-a", 5);
    const connB = await seedExpired("claude", "acct-b", 6);

    const nonReconnectAuth = await getAuthorize("claude");
    const csrfAttempt = await post("claude", "exchange", {
      code: "c",
      redirectUri: nonReconnectAuth.body.redirectUri,
      codeVerifier: nonReconnectAuth.body.codeVerifier,
      state: nonReconnectAuth.body.state,
      reconnectConnectionId: connA.id,
    });
    expect(csrfAttempt.status).toBe(400);
    expect(csrfAttempt.body.error).toBe("Invalid or expired OAuth state");

    const reconnectAuth = await getAuthorize("claude", { reconnectConnectionId: connA.id });
    const swapAttempt = await post("claude", "exchange", {
      code: "c",
      redirectUri: reconnectAuth.body.redirectUri,
      codeVerifier: reconnectAuth.body.codeVerifier,
      state: reconnectAuth.body.state,
      reconnectConnectionId: connB.id,
    });
    expect(swapAttempt.status).toBe(400);
    expect(swapAttempt.body.error).toBe("Invalid or expired OAuth state");

    const providerAuth = await getAuthorize("claude");
    const wrongProvider = await post("gemini-cli", "exchange", {
      code: "c",
      redirectUri: providerAuth.body.redirectUri,
      codeVerifier: providerAuth.body.codeVerifier,
      state: providerAuth.body.state,
    });
    expect(wrongProvider.status).toBe(400);
    expect(wrongProvider.body.error).toBe("Invalid or expired OAuth state");

    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(1_700_000_000_000);
    const expiringAuth = await getAuthorize("claude", { reconnectConnectionId: connA.id });
    nowSpy.mockReturnValue(1_700_000_000_000 + 600_001);
    const expiredRes = await post("claude", "exchange", {
      code: "c",
      redirectUri: expiringAuth.body.redirectUri,
      codeVerifier: expiringAuth.body.codeVerifier,
      state: expiringAuth.body.state,
      reconnectConnectionId: connA.id,
    });
    nowSpy.mockRestore();
    expect(expiredRes.status).toBe(400);
    expect(expiredRes.body.error).toBe("Invalid or expired OAuth state");
    expect(oauthProviders.exchangeTokens).not.toHaveBeenCalled();
  });

  it("rejects apikey targets with 400 RECONNECT_INVALID_AUTH_TYPE before upstream calls", async () => {
    const apiKeyConn = await db.createProviderConnection({
      provider: "claude",
      authType: "apikey",
      name: "api-key-1",
      apiKey: "sk-ant-secret",
    });

    const authRes = await getAuthorize("claude", { reconnectConnectionId: apiKeyConn.id });
    expect(authRes.status).toBe(400);
    expect(oauthProviders.generateAuthData).not.toHaveBeenCalled();

    const ghApiKey = await db.createProviderConnection({
      provider: "github",
      authType: "apikey",
      name: "gh-key-1",
      apiKey: "ghp_secret",
    });
    const pollRes = await post("github", "poll", { deviceCode: "d", reconnectConnectionId: ghApiKey.id });
    expect(pollRes.status).toBe(400);
    expect(oauthProviders.pollForToken).not.toHaveBeenCalled();
    expect((await db.getProviderConnectionById(ghApiKey.id)).apiKey).toBe("ghp_secret");
  });

  it("clears stale credential fields and account-bound providerSpecificData while preserving allowlisted keys", async () => {
    const old = await seedExpired("claude", "account-switch", 7, {
      refreshToken: "stale-refresh",
      idToken: "stale-id-token",
      apiKey: "stale-api-key",
      projectId: "stale-project",
      email: "old@example.com",
      displayName: "Old User",
      scope: "old:scope",
      expiresIn: 7200,
      providerSpecificData: {
        proxyPoolId: "pool-keep",
        connectionProxyEnabled: true,
        connectionProxyUrl: "http://127.0.0.1:7890",
        connectionNoProxy: "localhost",
        note: "keep-note",
        region: "us-east-1",
        opendesignWorkspaceId: "workspace-keep",
        opendesignControlKey: "control-keep",
        zaiRefreshToken: "stale-zai-refresh",
        orgId: "old-org",
        agentKeyId: "stale-agent-key",
        copilotToken: "stale-copilot-token",
      },
    });

    oauthProviders.exchangeTokens.mockResolvedValueOnce({
      accessToken: "fresh-access-only",
      providerSpecificData: {
        orgId: "new-org",
      },
    });

    const authRes = await getAuthorize("claude", { reconnectConnectionId: old.id });
    const res = await post("claude", "exchange", {
      code: "c",
      redirectUri: authRes.body.redirectUri,
      codeVerifier: authRes.body.codeVerifier,
      state: authRes.body.state,
      reconnectConnectionId: old.id,
    });
    expect(res.status).toBe(200);

    const after = await db.getProviderConnectionById(old.id);
    expect(after.accessToken).toBe("fresh-access-only");
    expect(after.refreshToken).toBeNull();
    expect(after.idToken).toBeNull();
    expect(after.apiKey).toBeNull();
    expect(after.projectId).toBeNull();
    expect(after.email).toBeNull();
    expect(after.displayName).toBeNull();
    expect(after.scope).toBeNull();
    expect(after.expiresIn).toBeNull();
    expect(after.expiresAt).toBeNull();
    expect(after.providerSpecificData).toEqual({
      proxyPoolId: "pool-keep",
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:7890",
      connectionNoProxy: "localhost",
      note: "keep-note",
      region: "us-east-1",
      opendesignWorkspaceId: "workspace-keep",
      opendesignControlKey: "control-keep",
      orgId: "new-org",
    });
    expect(after.providerSpecificData.zaiRefreshToken).toBeUndefined();
    expect(after.providerSpecificData.agentKeyId).toBeUndefined();
    expect(after.providerSpecificData.copilotToken).toBeUndefined();
  });

  it("/poll (device code) with reconnectConnectionId refreshes tokens in place", async () => {
    const old = await seedExpired("github", "my-copilot", 2);

    const res = await post("github", "poll", { deviceCode: "d", reconnectConnectionId: old.id });
    expect(res.status).toBe(200);
    expect(res.body.connection.id).toBe(old.id);

    const after = await db.getProviderConnectionById(old.id);
    expect(after).toMatchObject({ name: "my-copilot", priority: 2, accessToken: "gh-new-access" });
    expect(await db.getProviderConnections({ provider: "github" })).toHaveLength(2);
  });

  it("rejects a reconnect id that belongs to another provider", async () => {
    const other = await seedExpired("gemini-cli", "g", 1);
    const authRes = await getAuthorize("claude", { reconnectConnectionId: other.id });
    expect(authRes.status).toBe(404);
    expect(oauthProviders.generateAuthData).not.toHaveBeenCalled();

    const pollRes = await post("github", "poll", { deviceCode: "d", reconnectConnectionId: other.id });
    expect(pollRes.status).toBe(404);
    expect(oauthProviders.pollForToken).not.toHaveBeenCalled();
    expect((await db.getProviderConnectionById(other.id)).accessToken).toBe("old-access");
  });

  it("without reconnectConnectionId still adds a new connection", async () => {
    const before = (await db.getProviderConnections({ provider: "claude" })).length;
    const authRes = await getAuthorize("claude");
    expect(authRes.status).toBe(200);

    const res = await post("claude", "exchange", {
      code: "c",
      redirectUri: authRes.body.redirectUri,
      codeVerifier: authRes.body.codeVerifier,
      state: authRes.body.state,
    });
    expect(res.status).toBe(200);
    expect(await db.getProviderConnections({ provider: "claude" })).toHaveLength(before + 1);
  });

  it("rejects a Google AI Ultra code without a registered attempt", async () => {
    const res = await post("google-ai-plan", "exchange", exchangeBody);
    expect(res.status).toBe(400);
  });

  it("shares the Google AI Ultra exchange between manual and loopback callbacks", async () => {
    const { startGoogleAiPlanProxy, registerGoogleAiPlanSession, clearGoogleAiPlanSession, stopGoogleAiPlanProxy } =
      await import("@/lib/oauth/utils/server");
    const { exchangeTokens } = await import("@/lib/oauth/providers");
    const old = await seedExpired("google-ai-plan", "Ultra", 3);
    const state = "google-ai-plan-test-state";
    const proxy = await startGoogleAiPlanProxy();
    try {
      expect(proxy.success).toBe(true);
      expect(registerGoogleAiPlanSession({
        state, codeVerifier: "registered-verifier", redirectUri: proxy.callbackUrl, reconnectConnectionId: old.id,
      })).toBe(true);
      exchangeTokens.mockClear();
      let releaseExchange;
      const exchangeGate = new Promise((resolve) => { releaseExchange = resolve; });
      exchangeTokens.mockImplementationOnce(async () => {
        await exchangeGate;
        return { accessToken: "new-access", refreshToken: "new-refresh", expiresIn: 3600 };
      });
      const loopbackRequest = fetch(`${proxy.callbackUrl}?code=c&state=${state}`);
      await vi.waitFor(() => expect(exchangeTokens).toHaveBeenCalledTimes(1));
      const manualRequest = post("google-ai-plan", "exchange", { code: "c", state, redirectUri: "untrusted", codeVerifier: "untrusted" });
      releaseExchange();
      const [manual, loopback] = await Promise.all([manualRequest, loopbackRequest]);
      expect(manual.status).toBe(200);
      expect(manual.body.connection.id).toBe(old.id);
      expect(await loopback.text()).toContain("You can close this window");
      expect(exchangeTokens).toHaveBeenCalledTimes(1);
      expect(exchangeTokens).toHaveBeenCalledWith("google-ai-plan", "c", proxy.callbackUrl, "registered-verifier", state);
      expect(await db.getProviderConnectionById(old.id)).toMatchObject({ accessToken: "new-access", name: "Ultra", priority: 3 });
      expect(await db.getProviderConnections({ provider: "google-ai-plan" })).toHaveLength(1);
    } finally {
      clearGoogleAiPlanSession(state);
      stopGoogleAiPlanProxy();
    }
  });

  it("completes a Google AI Ultra attempt from a pasted code with no loopback request", async () => {
    const { startGoogleAiPlanProxy, registerGoogleAiPlanSession, clearGoogleAiPlanSession, stopGoogleAiPlanProxy } =
      await import("@/lib/oauth/utils/server");
    const { exchangeTokens } = await import("@/lib/oauth/providers");
    const state = "remote-google-ai-plan-test";
    const proxy = await startGoogleAiPlanProxy();
    try {
      expect(registerGoogleAiPlanSession({ state, codeVerifier: "remote-verifier", redirectUri: proxy.callbackUrl })).toBe(true);
      exchangeTokens.mockClear();
      const manual = await post("google-ai-plan", "exchange", { code: "remote-code", state });
      expect(manual.status).toBe(200);
      expect(exchangeTokens).toHaveBeenCalledExactlyOnceWith("google-ai-plan", "remote-code", proxy.callbackUrl, "remote-verifier", state);
      expect(await db.getProviderConnectionById(manual.body.connection.id)).toMatchObject({ provider: "google-ai-plan", accessToken: "new-access" });
    } finally {
      clearGoogleAiPlanSession(state);
      stopGoogleAiPlanProxy();
    }
  });
});
