import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireProviderRefreshLease,
  releaseProviderRefreshLease,
} from "../../src/lib/db/repos/connectionsRepo.js";
import {
  clearRefreshDedupCacheForTests,
  dedupRefresh,
} from "../../open-sse/services/tokenRefresh/dedup.js";
import { withCredentialRefreshLock } from "../../open-sse/services/oauthCredentialManager.js";

const stubVal = (tag) => `stub-${tag}`;

describe("OAuth SQLite refresh lease & single-flight coalescing", () => {
  beforeEach(() => {
    clearRefreshDedupCacheForTests();
  });

  it("enforces exclusive SQLite lease per connection until released or expired", async () => {
    const connId = `lease-test-${Date.now()}`;
    const t0 = 1_700_000_000_000;

    const first = await acquireProviderRefreshLease(connId, "proc-1", 5_000, t0);
    expect(first.acquired).toBe(true);

    const blocked = await acquireProviderRefreshLease(connId, "proc-2", 5_000, t0 + 100);
    expect(blocked.acquired).toBe(false);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);

    const wrongOwnerRelease = await releaseProviderRefreshLease(connId, "proc-2");
    expect(wrongOwnerRelease).toBe(false);

    const rightOwnerRelease = await releaseProviderRefreshLease(connId, "proc-1");
    expect(rightOwnerRelease).toBe(true);

    const reacquired = await acquireProviderRefreshLease(connId, "proc-2", 5_000, t0 + 200);
    expect(reacquired.acquired).toBe(true);

    const stolenAfterExpiry = await acquireProviderRefreshLease(connId, "proc-3", 5_000, t0 + 6_000);
    expect(stolenAfterExpiry.acquired).toBe(true);

    await releaseProviderRefreshLease(connId, "proc-3");
  });

  it("does not cache null or error results in dedupRefresh", async () => {
    let calls = 0;
    const nullFirst = await dedupRefresh("codex", stubVal("r1"), async () => {
      calls++;
      return calls === 1 ? null : { accessToken: stubVal("fresh") };
    });
    expect(nullFirst).toBeNull();

    const recovered = await dedupRefresh("codex", stubVal("r1"), async () => {
      calls++;
      return { accessToken: stubVal("fresh") };
    });
    expect(recovered).toEqual({ accessToken: stubVal("fresh") });
    expect(calls).toBe(2);

    let errCalls = 0;
    const errObj = await dedupRefresh("claude", stubVal("r2"), async () => {
      errCalls++;
      return { error: "refresh_rejected" };
    });
    expect(errObj).toEqual({ error: "refresh_rejected" });

    const errRetry = await dedupRefresh("claude", stubVal("r2"), async () => {
      errCalls++;
      return { accessToken: stubVal("recovered") };
    });
    expect(errRetry).toEqual({ accessToken: stubVal("recovered") });
    expect(errCalls).toBe(2);
  });

  it("allows re-entrant withCredentialRefreshLock without deadlocking", async () => {
    const creds = { connectionId: "reentrant-conn-1", refreshToken: stubVal("reentrant") };
    const value = await withCredentialRefreshLock("codex", creds, async () => {
      return withCredentialRefreshLock("codex", creds, async () => "nested-ok");
    });
    expect(value).toBe("nested-ok");
  });

  it("isolates cross-process lease wait and adopts peer tokens cleanly", async () => {
    vi.resetModules();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-lease-peer-"));
    try {
      let peerDone = false;
      let connState = {
        id: "conn-peer-1",
        provider: "codex",
        accessToken: stubVal("old-a"),
        refreshToken: stubVal("old-r"),
        lastRefreshAt: "2026-01-01T00:00:00.000Z",
      };
      let leaseHolder = "other-worker";

      vi.doMock("../../src/lib/localDb.js", () => ({
        getProviderConnectionById: vi.fn(async () => ({ ...connState })),
        updateProviderConnection: vi.fn(async (_id, patch) => {
          connState = { ...connState, ...patch };
          return connState;
        }),
        acquireProviderRefreshLease: vi.fn(async (_id, owner) => {
          if (!peerDone) {
            setTimeout(() => {
              connState = {
                ...connState,
                accessToken: stubVal("peer-a"),
                refreshToken: stubVal("peer-r"),
                lastRefreshAt: "2026-01-02T00:00:00.000Z",
              };
              leaseHolder = null;
              peerDone = true;
            }, 35);
            return { acquired: false, owner: leaseHolder, retryAfterMs: 30 };
          }
          leaseHolder = owner;
          return { acquired: true, owner };
        }),
        releaseProviderRefreshLease: vi.fn(async (_id, owner) => {
          if (leaseHolder === owner) leaseHolder = null;
          return true;
        }),
      }));

      const { refreshConnectionWithSingleFlight } = await import("../../src/sse/services/tokenRefresh.js");
      const refreshFn = vi.fn(async () => ({ accessToken: stubVal("unused") }));
      const result = await refreshConnectionWithSingleFlight("codex", connState, refreshFn);

      expect(refreshFn).not.toHaveBeenCalled();
      expect(result.adoptedFromPeer).toBe(true);
      expect(result.accessToken).toBe(stubVal("peer-a"));
      expect(result.refreshToken).toBe(stubVal("peer-r"));
    } finally {
      vi.doUnmock("../../src/lib/localDb.js");
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
