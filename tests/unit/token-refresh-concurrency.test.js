import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getConnection: vi.fn(),
  updateConnection: vi.fn(),
  shouldRefresh: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("../../src/lib/localDb.js", () => ({
  getProviderConnectionById: mocks.getConnection,
  updateProviderConnection: mocks.updateConnection,
}));
vi.mock("../../src/sse/utils/logger.js", () => ({ info: vi.fn(), debug: vi.fn(), error: vi.fn() }));
vi.mock("open-sse/services/projectId.js", () => ({
  getProjectIdForConnection: vi.fn(), invalidateProjectId: vi.fn(), removeConnection: vi.fn(),
}));
vi.mock("open-sse/services/tokenRefresh.js", () => ({
  TOKEN_EXPIRY_BUFFER_MS: 60000,
  getRefreshLeadMs: vi.fn(() => 60000),
  refreshAccessToken: vi.fn(), refreshClaudeOAuthToken: vi.fn(), refreshGoogleToken: vi.fn(),
  refreshCodexToken: vi.fn(), refreshIflowToken: vi.fn(), refreshGitHubToken: vi.fn(),
  refreshCopilotToken: vi.fn(), getAccessToken: vi.fn(), refreshTokenByProvider: vi.fn(),
  formatProviderCredentials: vi.fn(), getAllAccessTokens: vi.fn(), refreshKiroToken: vi.fn(), refreshNousToken: vi.fn(),
}));
vi.mock("open-sse/services/oauthCredentialManager.js", () => ({
  refreshProviderCredentials: mocks.refresh,
  shouldRefreshCredentials: mocks.shouldRefresh,
}));

function gate() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const credentials = (id = "account-a") => ({ connectionId: id });

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.getConnection.mockResolvedValue(null);
  mocks.updateConnection.mockResolvedValue(true);
  mocks.shouldRefresh.mockReturnValue(true);
  mocks.refresh.mockResolvedValue({});
});

describe("account-scoped refresh concurrency", () => {
  it.each([[false, false], [true, true], [true, false], [false, true]])("shares an in-flight refresh for force=%s then %s", async (firstForce, secondForce) => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    const started = gate();
    const pending = gate();
    mocks.refresh.mockImplementation(() => { started.resolve(); return pending.promise; });
    const first = checkAndRefreshToken("example", credentials(), { force: firstForce });
    await started.promise;
    const second = checkAndRefreshToken("example", credentials(), { force: secondForce });
    await Promise.resolve();
    pending.resolve({});
    await Promise.all([first, second]);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("does not lose a forced refresh behind a healthy normal check", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    const entered = gate();
    const read = gate();
    mocks.shouldRefresh.mockReturnValue(false);
    mocks.getConnection.mockImplementationOnce(() => { entered.resolve(); return read.promise; });
    const normal = checkAndRefreshToken("example", credentials());
    await entered.promise;
    const forced = checkAndRefreshToken("example", credentials(), { force: true });
    await Promise.resolve();
    expect(mocks.refresh).not.toHaveBeenCalled();
    read.resolve(null);
    await Promise.all([normal, forced]);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("coalesces forced followers behind a healthy normal check", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    const entered = gate();
    const read = gate();
    mocks.shouldRefresh.mockReturnValue(false);
    mocks.getConnection.mockImplementationOnce(() => { entered.resolve(); return read.promise; });
    const normal = checkAndRefreshToken("example", credentials());
    await entered.promise;
    const forced = Array.from({ length: 8 }, () => checkAndRefreshToken("example", credentials(), { force: true }));
    read.resolve(null);
    await Promise.all([normal, ...forced]);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("shares null refresh results without retrying inside the same flight", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    const started = gate();
    const pending = gate();
    mocks.refresh.mockImplementation(() => { started.resolve(); return pending.promise; });
    const first = checkAndRefreshToken("example", credentials());
    await started.promise;
    const second = checkAndRefreshToken("example", credentials(), { force: true });
    pending.resolve(null);
    expect(await Promise.all([first, second])).toEqual([credentials(), credentials()]);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    await checkAndRefreshToken("example", credentials());
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it("shares a rejected refresh and releases the slot", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    const started = gate();
    const pending = gate();
    mocks.refresh.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
    const first = checkAndRefreshToken("example", credentials());
    await started.promise;
    const second = checkAndRefreshToken("example", credentials(), { force: true });
    const results = Promise.allSettled([first, second]);
    pending.reject(new Error("synthetic failure"));
    expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    await checkAndRefreshToken("example", credentials());
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it("uses the same slot for id and connectionId", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    const started = gate();
    const pending = gate();
    mocks.refresh.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
    const first = checkAndRefreshToken("example", { id: "account-a" });
    await started.promise;
    const second = checkAndRefreshToken("example", credentials(), { force: true });
    pending.resolve({});
    await Promise.all([first, second]);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("does not share credentials without an account identity", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    await Promise.all([checkAndRefreshToken("example", {}), checkAndRefreshToken("example", {})]);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it("keeps different accounts independent", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    await Promise.all([checkAndRefreshToken("example", credentials()), checkAndRefreshToken("example", credentials("account-b"))]);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it("keeps different providers independent", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    await Promise.all([checkAndRefreshToken("example", credentials()), checkAndRefreshToken("other", credentials())]);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it("releases the slot after failure", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    mocks.refresh.mockRejectedValueOnce(new Error("synthetic failure"));
    await expect(checkAndRefreshToken("example", credentials())).rejects.toThrow("synthetic failure");
    await checkAndRefreshToken("example", credentials());
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it("does not cache completed checks", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    await checkAndRefreshToken("example", credentials());
    await checkAndRefreshToken("example", credentials());
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });
});

describe("DB snapshot adoption", () => {
  const stubVal = (label) => `stub-${label}`;

  it("adopts newer DB accessToken and expiry when refreshToken is unchanged", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    const staleCreds = {
      connectionId: "account-a",
      refreshToken: stubVal("r1"),
      accessToken: stubVal("old"),
      expiresAt: "2026-01-01T00:00:00.000Z",
      lastRefreshAt: "2026-01-01T00:00:00.000Z",
    };
    mocks.getConnection.mockResolvedValueOnce({
      refreshToken: stubVal("r1"),
      accessToken: stubVal("new"),
      expiresAt: "2099-01-01T00:00:00.000Z",
      lastRefreshAt: "2026-01-02T00:00:00.000Z",
    });
    mocks.shouldRefresh.mockImplementation((_provider, c) => Date.parse(c.expiresAt) <= Date.now());

    const result = await checkAndRefreshToken("example", staleCreds);

    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      connectionId: "account-a",
      refreshToken: stubVal("r1"),
      accessToken: stubVal("new"),
      expiresAt: "2099-01-01T00:00:00.000Z",
      lastRefreshAt: "2026-01-02T00:00:00.000Z",
    });
  });

  it("adopts newer DB snapshot while preserving existing refreshToken when DB refreshToken is missing", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    const staleCreds = {
      connectionId: "account-a",
      refreshToken: stubVal("r1"),
      accessToken: stubVal("old"),
      expiresAt: "2026-01-01T00:00:00.000Z",
      lastRefreshAt: "2026-01-01T00:00:00.000Z",
    };
    mocks.getConnection.mockResolvedValueOnce({
      accessToken: stubVal("new"),
      expiresAt: "2099-01-01T00:00:00.000Z",
      lastRefreshAt: "2026-01-02T00:00:00.000Z",
    });
    mocks.shouldRefresh.mockImplementation((_provider, c) => Date.parse(c.expiresAt) <= Date.now());

    const result = await checkAndRefreshToken("example", staleCreds);

    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      refreshToken: stubVal("r1"),
      accessToken: stubVal("new"),
      expiresAt: "2099-01-01T00:00:00.000Z",
      lastRefreshAt: "2026-01-02T00:00:00.000Z",
    });
  });

  it("adopts newer DB snapshot when caller lastRefreshAt is missing", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    const staleCreds = {
      connectionId: "account-a",
      refreshToken: stubVal("r1"),
      accessToken: stubVal("old"),
      expiresAt: "2026-01-01T00:00:00.000Z",
    };
    mocks.getConnection.mockResolvedValueOnce({
      refreshToken: stubVal("r1"),
      accessToken: stubVal("new"),
      expiresAt: "2099-01-01T00:00:00.000Z",
      lastRefreshAt: "2026-01-02T00:00:00.000Z",
    });
    mocks.shouldRefresh.mockImplementation((_provider, c) => Date.parse(c.expiresAt) <= Date.now());

    const result = await checkAndRefreshToken("example", staleCreds);

    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(result.accessToken).toBe(stubVal("new"));
    expect(result.lastRefreshAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it.each([
    ["older", "2026-01-01T00:00:00.000Z"],
    ["equal", "2026-01-02T00:00:00.000Z"],
    ["unparseable", "not-a-date"],
    ["missing", ""],
  ])("ignores DB snapshot with %s lastRefreshAt", async (_label, dbLastRefreshAt) => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    const currentCreds = {
      connectionId: "account-a",
      refreshToken: stubVal("current-r"),
      accessToken: stubVal("current-a"),
      expiresAt: "2026-01-02T01:00:00.000Z",
      lastRefreshAt: "2026-01-02T00:00:00.000Z",
    };
    mocks.getConnection.mockResolvedValueOnce({
      refreshToken: stubVal("db-r"),
      accessToken: stubVal("db-a"),
      expiresAt: "2099-01-01T00:00:00.000Z",
      lastRefreshAt: dbLastRefreshAt,
    });
    mocks.shouldRefresh.mockReturnValue(false);

    const result = await checkAndRefreshToken("example", currentCreds);

    expect(result).toMatchObject(currentCreds);
  });

  it("coalesces concurrent forced refreshes after adopting newer DB snapshot", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    const started = gate();
    const pending = gate();
    const staleCreds = {
      connectionId: "account-a",
      refreshToken: stubVal("r1"),
      accessToken: stubVal("old"),
      expiresAt: "2026-01-01T00:00:00.000Z",
      lastRefreshAt: "2026-01-01T00:00:00.000Z",
    };
    mocks.getConnection.mockResolvedValue({
      refreshToken: stubVal("r1"),
      accessToken: stubVal("db"),
      expiresAt: "2099-01-01T00:00:00.000Z",
      lastRefreshAt: "2026-01-02T00:00:00.000Z",
    });
    mocks.refresh.mockImplementationOnce(() => { started.resolve(); return pending.promise; });

    const first = checkAndRefreshToken("example", staleCreds, { force: true });
    await started.promise;
    const second = checkAndRefreshToken("example", staleCreds, { force: true });
    pending.resolve({ accessToken: stubVal("forced"), expiresIn: 3600 });

    const [res1, res2] = await Promise.all([first, second]);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.refresh.mock.calls[0][0]).toBe("example");
    expect(mocks.refresh.mock.calls[0][1]).toMatchObject({
      accessToken: stubVal("db"),
      refreshToken: stubVal("r1"),
    });
    expect(res1.accessToken).toBe(stubVal("forced"));
    expect(res2.accessToken).toBe(stubVal("forced"));
  });
});
