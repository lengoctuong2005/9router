import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { classifyRealToolOutcome } from "../helpers/realTestOutcome.js";

describe("P0-3 real test outcome classification", () => {
  it("classifies missing or rate-limited credentials as SKIP, never PASS", () => {
    for (const outcome of [
      { hasCredentials: false },
      { missingCredentials: true },
      { allRateLimited: true },
      { creds: null, ok: true },
      { creds: false, status: 200 },
    ]) {
      const state = classifyRealToolOutcome(outcome);
      expect(state).toBe("SKIP");
      expect(state).not.toBe("PASS");
    }
  });

  it("classifies omitted tool_use on a tool turn as SKIP, never PASS", () => {
    for (const outcome of [
      { ok: true, status: 200, toolUses: [] },
      { ok: true, status: 200, toolCallCount: 0 },
      { ok: true, status: 200, requiresToolUse: true },
    ]) {
      const state = classifyRealToolOutcome(outcome);
      expect(state).toBe("SKIP");
      expect(state).not.toBe("PASS");
    }
  });

  it("classifies 401/402/403/429/500/406 and skip-flagged outcomes as SKIP, never PASS", () => {
    for (const status of [401, 402, 403, 406, 429, 500, 502, 503]) {
      const state = classifyRealToolOutcome({ ok: false, status, error: "upstream" });
      expect(state).toBe("SKIP");
      expect(state).not.toBe("PASS");
    }
    expect(classifyRealToolOutcome({ skip: true })).toBe("SKIP");
    expect(classifyRealToolOutcome({ ok: false, status: 400, error: "quota exceeded" })).toBe("SKIP");
  });

  it("classifies valid tool response as PASS and malformed/400/unexpected errors as FAIL", () => {
    expect(classifyRealToolOutcome({ ok: true, status: 200, toolUses: [{ id: "1", name: "get_weather" }] })).toBe("PASS");
    expect(classifyRealToolOutcome({ success: true, status: 200, toolCallCount: 1 })).toBe("PASS");

    expect(classifyRealToolOutcome({ ok: true, status: 200, malformed: true })).toBe("FAIL");
    expect(classifyRealToolOutcome({ ok: false, status: 400, error: "invalid tool_use_id" })).toBe("FAIL");
    expect(classifyRealToolOutcome({ ok: false, status: "n/a", error: "unexpected failure" })).toBe("FAIL");
    expect(classifyRealToolOutcome(null)).toBe("FAIL");
    expect(classifyRealToolOutcome({})).toBe("FAIL");
  });

  it("asserts opencode-go-tool-session.real.test.js contains zero expect(true).toBe(true) skip stubs", () => {
    const unitDir = path.dirname(fileURLToPath(import.meta.url));
    const filePath = path.resolve(unitDir, "../translator/real/opencode-go-tool-session.real.test.js");
    const source = fs.readFileSync(filePath, "utf8");
    expect(source).not.toMatch(/expect\s*\(\s*true\s*\)\s*\.toBe\s*\(\s*true\s*\)/);
    expect(source).toMatch(/ctx\.skip\(/);
  });
});
