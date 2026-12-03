import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextResponse } from "next/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const fsMod = process.getBuiltinModule("node:fs");
  const osMod = process.getBuiltinModule("node:os");
  const pathMod = process.getBuiltinModule("node:path");
  const root = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "9router-wave1-"));
  const home = pathMod.join(root, "home");
  fsMod.mkdirSync(pathMod.join(home, ".9router"), { recursive: true });
  fsMod.mkdirSync(pathMod.join(home, ".claude"), { recursive: true });
  fsMod.mkdirSync(pathMod.join(home, ".gemini", "config"), { recursive: true });
  process.env.HOME = home;
  process.env.DATA_DIR = pathMod.join(root, "data");
  process.env.NATIVE_PERMISSIONS_HOME = home;
  process.env.NATIVE_PERMISSIONS_SKIP_PROBES = "1";
  process.env.NATIVE_HOOKS_HOME = home;
  process.env.ENABLE_REQUEST_LOGS = "true";
  process.env.OBSERVABILITY_BATCH_SIZE = "1";
  return { root, home };
});

const mockAuthorizeAdminRequest = vi.fn();

vi.mock("@/lib/auth/nativeAdminGuard", () => ({
  NO_STORE_HEADERS: { "Cache-Control": "no-store" },
  jsonResponse: (body, status = 200) =>
    NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } }),
  authorizeAdminRequest: (...args) => mockAuthorizeAdminRequest(...args),
}));

import { analyzeRequestTokenAutopsy } from "open-sse/rtk/tokenAutopsy.js";
import {
  flushRequestDetails,
  getTokenAutopsyReport,
  saveRequestDetail,
} from "@/lib/db/repos/requestDetailsRepo.js";
import { GET as getTokenAutopsy } from "@/app/api/usage/token-autopsy/route.js";
import { getUsageStats, saveRequestUsage } from "@/lib/db/repos/usageRepo.js";
import {
  acquireAccountSlot,
  getAccountConcurrencySnapshot,
  resetAccountConcurrency,
} from "@/sse/services/accountConcurrency.js";
import { buildBurnRateForecast } from "@/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";
import {
  consumeJitPermissionUse,
  evaluatePermissionDryRun,
  grantJitPermission,
  listJitPermissions,
  revokeJitPermission,
} from "@/lib/permissions/permissionsRegistry.js";
import { listAllHooks, setHooksDryRun } from "@/lib/hooks/hookRegistry.js";
import { POST as postPermissions } from "@/app/api/native-permissions/route.js";
import { POST as postHooks } from "@/app/api/native-hooks/route.js";

describe("Wave 1 practical upgrades", () => {
  beforeEach(() => {
    mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
  });

  afterAll(() => {
    resetAccountConcurrency();
    fs.rmSync(hoisted.root, { recursive: true, force: true });
  });

  it("analyzes token autopsy and aggregates repeated reads and MCP schemas", async () => {
    const sampleRequest = {
      system: [{ type: "text", text: "System instruction ".repeat(40) }],
      tools: [
        {
          name: "mcp__github__list_issues",
          description: "List GitHub issues ".repeat(600),
          input_schema: { type: "object", properties: { repo: { type: "string" } } },
        },
        {
          name: "Read",
          description: "Read file",
          input_schema: { type: "object", properties: { file_path: { type: "string" } } },
        },
      ],
      messages: [
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/app.js" } },
            { type: "tool_use", id: "t2", name: "Read", input: { file_path: "src/app.js" } },
            { type: "tool_use", id: "t3", name: "Read", input: { file_path: "src/app.js" } },
            { type: "tool_use", id: "t4", name: "Bash", input: { command: "npm test" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: "file line ".repeat(60) },
            { type: "tool_result", tool_use_id: "t2", content: "file line ".repeat(60) },
            { type: "tool_result", tool_use_id: "t3", content: "file line ".repeat(60) },
            { type: "tool_result", tool_use_id: "t4", content: "PASS unit tests ".repeat(50) },
          ],
        },
      ],
    };

    const autopsy = analyzeRequestTokenAutopsy(sampleRequest);
    expect(autopsy.systemTokens).toBeGreaterThan(0);
    expect(autopsy.mcpSchemaTokens).toBeGreaterThan(2000);
    expect(autopsy.fileReadTokens).toBeGreaterThan(0);
    expect(autopsy.repeatedReadTokens).toBeGreaterThan(0);
    expect(autopsy.commandOutputTokens).toBeGreaterThan(0);
    expect(autopsy.toolCalls.Read).toBe(3);
    const appFile = autopsy.repeatedFiles.find((item) => item.path === "src/app.js");
    expect(appFile?.count).toBe(3);
    expect(autopsy.wasteFlags).toContain("repeated_file_read");
    expect(autopsy.wasteFlags).toContain("unused_mcp_schema");

    await saveRequestDetail({
      id: "req-autopsy-1",
      provider: "claude",
      model: "claude-sonnet-4-6",
      sessionId: "sess-alpha",
      autopsy,
    });
    await flushRequestDetails();

    const report = await getTokenAutopsyReport({ sessionId: "sess-alpha", limit: 20 });
    expect(report.totals.autopsySamples).toBe(1);
    expect(report.totals.repeatedReadTokens).toBe(autopsy.repeatedReadTokens);
    expect(report.repeatedFiles[0].path).toBe("src/app.js");
    expect(report.mcpServers[0].server).toBe("github");
    expect(report.alerts.some((a) => a.type === "unused_mcp_schema")).toBe(true);

    const res = await getTokenAutopsy(new Request("http://127.0.0.1:20128/api/usage/token-autopsy?sessionId=sess-alpha"));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.totals.autopsySamples).toBe(1);
  });

  it("computes 15m burn-rate, concurrency headroom, and 5h depletion forecast", async () => {
    resetAccountConcurrency();
    const slot = acquireAccountSlot("conn-alpha", 4);
    expect(slot.acquired).toBe(true);
    try {
      await saveRequestUsage({
        provider: "claude",
        model: "claude-sonnet-4-6",
        connectionId: "conn-alpha",
        tokens: { input_tokens: 1500, output_tokens: 600 },
        cost: 0.02,
      });

      const stats = await getUsageStats("24h");
      expect(stats.burnRate15m.windowMinutes).toBe(15);
      expect(stats.burnRate15m.requests).toBeGreaterThanOrEqual(1);
      expect(stats.burnRate15m.tokens).toBeGreaterThanOrEqual(2100);
      expect(stats.burnRate15m.byConnectionId["conn-alpha"]).toBeDefined();
      const connAcc = stats.concurrency.accounts.find((a) => a.connectionId === "conn-alpha");
      expect(connAcc?.active).toBe(1);
      expect(connAcc?.availableSlots).toBe(5);

      const snapshot = getAccountConcurrencySnapshot();
      expect(snapshot.accounts.find((a) => a.connectionId === "conn-alpha")?.active).toBe(1);

      const forecast = buildBurnRateForecast({
        connections: [{ id: "conn-alpha", provider: "claude", isActive: true }],
        quotaData: {
          "conn-alpha": {
            quotas: [{ name: "session (5h)", used: 50, total: 100, resetAt: new Date(Date.now() + 180 * 60000).toISOString() }],
          },
        },
        burnRate15m: stats.burnRate15m,
        concurrency: stats.concurrency,
      });
      expect(forecast.activeConnections).toBe(1);
      expect(forecast.totalAvailableSlots).toBe(5);
      expect(forecast.recommendedMaxParallel).toBeGreaterThanOrEqual(1);
      expect(forecast.etaByConnection["conn-alpha"].etaMinutes).toBeGreaterThan(0);
    } finally {
      slot.release();
    }
  });

  it("grants, evaluates, consumes, and revokes JIT permission leases and toggles hook dry-run", async () => {
    fs.writeFileSync(
      path.join(hoisted.home, ".claude", "settings.json"),
      JSON.stringify({
        permissions: { defaultMode: "default", allow: ["Read"], deny: ["Bash(rm -rf *)"] },
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo guard", timeout: 5 }] }],
        },
      }),
      { mode: 0o600 }
    );

    const denyEval = await evaluatePermissionDryRun({ command: "rm -rf /tmp/scratch" });
    expect(denyEval.verdict).toBe("deny");
    expect(denyEval.matchedDenyRules).toContain("Bash(rm -rf *)");

    const lease = await grantJitPermission({
      sessionId: "sess-jit",
      scope: "shell",
      target: "git checkout -- src/*",
      ttlMinutes: 10,
      maxUses: 2,
      reason: "Wave 1 test",
    });
    expect(lease.usesRemaining).toBe(2);
    expect(listJitPermissions().some((item) => item.id === lease.id)).toBe(true);

    const jitEval = await evaluatePermissionDryRun({
      command: "git checkout -- src/app.js",
      sessionId: "sess-jit",
    });
    expect(jitEval.verdict).toBe("allow_via_jit");
    expect(jitEval.matchedJitLease?.id).toBe(lease.id);

    const noLeaseEval = await evaluatePermissionDryRun({
      command: "git checkout -- src/app.js",
    });
    expect(noLeaseEval.verdict).toBe("require_approval");

    const consumed = await consumeJitPermissionUse(lease.id);
    expect(consumed?.ok).toBe(true);
    expect(consumed?.lease?.usesRemaining).toBe(1);

    const permPost = await postPermissions(
      new Request("http://127.0.0.1:20128/api/native-permissions", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:20128" },
        body: JSON.stringify({ action: "dryRun.evaluate", command: "ls -la", sessionId: "sess-jit" }),
      })
    );
    expect(permPost.status).toBe(200);
    const permJson = await permPost.json();
    expect(permJson.dryRunResult.verdict).toBe("allow");

    await revokeJitPermission(lease.id);
    expect(listJitPermissions().some((item) => item.id === lease.id)).toBe(false);

    const hooksList = listAllHooks();
    expect(hooksList.hooks.length).toBeGreaterThanOrEqual(1);
    const targetHook = hooksList.hooks[0];

    const dryRes = await postHooks(
      new Request("http://127.0.0.1:20128/api/native-hooks", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:20128" },
        body: JSON.stringify({ id: targetHook.id, dryRun: true }),
      })
    );
    expect(dryRes.status).toBe(200);
    const dryJson = await dryRes.json();
    expect(dryJson.dryRun).toBe(true);
    expect(listAllHooks().summary.dryRun).toBe(1);

    await setHooksDryRun([targetHook.id], false);
    expect(listAllHooks().summary.dryRun).toBe(0);
  });
});
