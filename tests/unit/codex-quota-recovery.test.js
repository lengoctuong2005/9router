import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  refreshAndUpdateCredentials: vi.fn(),
  getCodexUsage: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => new Map(),
  getAntigravityModelQuota: () => null,
  isAntigravityModelUnsupportedBySnapshot: () => false,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({
  refreshAndUpdateCredentials: mocks.refreshAndUpdateCredentials,
}));
vi.mock("open-sse/services/usage.js", () => ({
  getCodexUsage: mocks.getCodexUsage,
  getCodexRateLimitResetCredits: vi.fn(),
  consumeCodexRateLimitResetCredit: vi.fn(),
  consumeClaudeResetGrant: vi.fn(),
  getUsageForProvider: vi.fn(),
}));

const MODEL = "gpt-6.2-sol";
const LOCK_UNTIL = "2099-01-01T00:00:00.000Z";

function lockedConnection(overrides = {}) {
  return {
    id: "codex-1",
    provider: "codex",
    authType: "oauth",
    accessToken: "token",
    isActive: true,
    testStatus: "unavailable",
    errorCode: 429,
    lastError: "[429]: The usage limit has been reached",
    lastErrorAt: "2026-11-30T12:07:11.717Z",
    providerSpecificData: {},
    [`modelLock_${MODEL}`]: LOCK_UNTIL,
    ...overrides,
  };
}

function clearedConnection(connection) {
  return {
    ...connection,
    testStatus: "active",
    errorCode: null,
    lastError: null,
    [`modelLock_${MODEL}`]: null,
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.getSettings.mockResolvedValue({ providerStrategies: {} });
  mocks.refreshAndUpdateCredentials.mockImplementation(async (connection) => ({ connection, refreshed: false }));
});

describe("Codex usage lock recovery", () => {
  it("clears a stale lock when upstream reports the limit is gone", async () => {
    const locked = lockedConnection();
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: false, quotas: { session: { used: 10 } } });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(true);
    expect(mocks.getCodexUsage).toHaveBeenCalledWith("token", expect.objectContaining({ strictProxy: false }));
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("codex-1", expect.objectContaining({
      testStatus: "active",
      [`modelLock_${MODEL}`]: null,
    }));
  });

  it("keeps the lock while upstream still reports the limit", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: true });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("keeps the lock when the usage endpoint cannot answer", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ message: "Codex connected. Usage API temporarily unavailable (503)." });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("does not probe the same connection more than once per minute", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: true });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await recoverCodexRateLimitLocks("codex", MODEL);
    await recoverCodexRateLimitLocks("codex", MODEL);

    expect(mocks.getCodexUsage).toHaveBeenCalledTimes(1);
  });

  it("fails open when the probe throws", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockRejectedValue(new Error("network down"));

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("ignores providers other than Codex", async () => {
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("claude", MODEL)).resolves.toBe(false);
    expect(mocks.getProviderConnections).not.toHaveBeenCalled();
  });

  it("retries account selection after clearing the stale lock", async () => {
    const locked = lockedConnection();
    mocks.getProviderConnections
      .mockResolvedValueOnce([locked])
      .mockResolvedValueOnce([locked])
      .mockResolvedValue([clearedConnection(locked)]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: false });

    const { getProviderCredentials } = await import("@/sse/services/auth.js");
    const credentials = await getProviderCredentials("codex", null, MODEL);

    expect(credentials).toMatchObject({ connectionId: "codex-1", availableAccountCount: 1 });
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("codex-1", expect.objectContaining({
      testStatus: "active",
    }));
  });

  it("propagates proxyPoolId and strictProxy when probing usage and refreshing credentials", async () => {
    mocks.resolveConnectionProxyConfig.mockResolvedValue({
      proxyPoolId: "pool-strict-1",
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://proxy.internal:8080",
      connectionNoProxy: "localhost",
      vercelRelayUrl: "",
      strictProxy: true,
    });
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: false });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(true);
    const expectedProxy = {
      proxyPoolId: "pool-strict-1",
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://proxy.internal:8080",
      connectionNoProxy: "localhost",
      vercelRelayUrl: "",
      strictProxy: true,
    };
    expect(mocks.refreshAndUpdateCredentials).toHaveBeenCalledWith(expect.any(Object), false, expectedProxy);
    expect(mocks.getCodexUsage).toHaveBeenCalledWith("token", expectedProxy);
  });

  it("keeps review model locks when only the normal quota family recovered", async () => {
    const reviewModel = "gpt-5.6-sol-review";
    const locked = lockedConnection({
      [`modelLock_${MODEL}`]: undefined,
      [`modelLock_${reviewModel}`]: LOCK_UNTIL,
    });
    delete locked[`modelLock_${MODEL}`];
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getCodexUsage.mockResolvedValue({
      limitReached: false,
      reviewLimitReached: true,
      sparkLimitReached: false,
    });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", reviewModel)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("selectively clears spark locks while preserving active normal locks and testStatus", async () => {
    const sparkModel = "gpt-5.3-codex-spark(high)";
    const locked = lockedConnection({
      [`modelLock_${MODEL}`]: LOCK_UNTIL,
      [`modelLock_${sparkModel}`]: LOCK_UNTIL,
    });
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getCodexUsage.mockResolvedValue({
      limitReached: true,
      reviewLimitReached: true,
      sparkLimitReached: false,
    });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", sparkModel)).resolves.toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledTimes(1);
    const updateArg = mocks.updateProviderConnection.mock.calls[0][1];
    expect(updateArg).toEqual({ [`modelLock_${sparkModel}`]: null });
    expect(updateArg).not.toHaveProperty("testStatus");
    expect(updateArg).not.toHaveProperty(`modelLock_${MODEL}`);
  });

  it("clears review lock and sets testStatus active when no other active locks remain", async () => {
    const reviewModel = "codex-auto-review(medium)";
    const locked = lockedConnection({
      [`modelLock_${MODEL}`]: "2020-01-01T00:00:00.000Z",
      [`modelLock_${reviewModel}`]: LOCK_UNTIL,
    });
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getCodexUsage.mockResolvedValue({
      limitReached: true,
      reviewLimitReached: false,
      sparkLimitReached: true,
    });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", reviewModel)).resolves.toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("codex-1", {
      [`modelLock_${reviewModel}`]: null,
      testStatus: "active",
    });
  });

  it("keeps modelLock___all when another quota family is still limited and clears it when all families recover", async () => {
    const allLocked = lockedConnection({
      modelLock___all: LOCK_UNTIL,
    });
    delete allLocked[`modelLock_${MODEL}`];
    mocks.getProviderConnections.mockResolvedValue([allLocked]);
    mocks.getCodexUsage.mockResolvedValue({
      limitReached: false,
      reviewLimitReached: true,
      sparkLimitReached: false,
    });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();

    vi.resetModules();
    mocks.getProviderConnections.mockResolvedValue([allLocked]);
    mocks.getCodexUsage.mockResolvedValue({
      limitReached: false,
      reviewLimitReached: false,
      sparkLimitReached: false,
    });

    const reloaded = await import("@/sse/services/codexQuotaRecovery.js");
    await expect(reloaded.recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("codex-1", {
      modelLock___all: null,
      testStatus: "active",
    });
  });
});
