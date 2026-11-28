import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_EVENT_LIMIT,
  MAX_EVENT_LIMIT,
  OBSERVED_EVENT_FIELDS,
  OBSERVED_SESSION_FIELDS,
  buildBundleUrl,
  buildEventsUrl,
  buildSessionsUrl,
  clampEventLimit,
  evaluateArenaState,
  getNextKeyboardIndex,
  parseEventsResponse,
  parseSessionsResponse,
  pickObservedFields,
} from "@/app/(dashboard)/dashboard/flight-recorder/flightRecorderModel";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

describe("Chronos Flight Recorder UI model", () => {
  it("builds bounded lazy-fetch URLs and bundle export URL", () => {
    expect(buildSessionsUrl()).toBe("/api/flight-recorder");
    expect(buildEventsUrl("s/1", { limit: 500, offset: -3 })).toBe(
      `/api/flight-recorder?sessionId=s%2F1&limit=${MAX_EVENT_LIMIT}&offset=0`
    );
    expect(buildEventsUrl("abc")).toBe(
      `/api/flight-recorder?sessionId=abc&limit=${DEFAULT_EVENT_LIMIT}&offset=0`
    );
    expect(buildBundleUrl("s/1")).toBe("/api/flight-recorder/bundle?sessionId=s%2F1");
    expect(clampEventLimit(0)).toBe(DEFAULT_EVENT_LIMIT);
    expect(clampEventLimit(25)).toBe(25);
  });

  it("handles 403, disabled, empty, partial, error, and ready session states", () => {
    expect(parseSessionsResponse(403, {}).state).toBe("forbidden");
    expect(parseSessionsResponse(503, {}).state).toBe("disabled");
    expect(parseSessionsResponse(200, { enabled: false }).state).toBe("disabled");
    expect(parseSessionsResponse(200, { disabled: true }).state).toBe("disabled");
    expect(parseSessionsResponse(200, { sessions: [] }).state).toBe("empty");
    expect(parseSessionsResponse(500, { error: "fail" }).state).toBe("error");

    const partial = parseSessionsResponse(200, {
      sessions: [{ id: "s1" }],
      partial: true,
      warning: "truncated",
    });
    expect(partial.state).toBe("partial");
    expect(partial.partial).toBe(true);
    expect(partial.sessions).toHaveLength(1);

    const ready = parseSessionsResponse(200, { sessions: [{ id: "s1" }] });
    expect(ready.state).toBe("ready");
    expect(ready.enabled).toBe(true);
  });

  it("handles event response states including pagination and 403", () => {
    expect(parseEventsResponse(403, {}).state).toBe("forbidden");
    expect(parseEventsResponse(503, {}).state).toBe("disabled");
    expect(parseEventsResponse(200, { events: [] }).state).toBe("empty");

    const page1 = parseEventsResponse(200, {
      events: [{ id: "e1", type: "request" }],
      hasMore: true,
      partial: true,
    });
    expect(page1.state).toBe("partial");
    expect(page1.hasMore).toBe(true);
    expect(page1.events).toHaveLength(1);
  });

  it("displays only observed non-sensitive fields and never invents metrics", () => {
    const rawSession = {
      id: "sess-1",
      title: "Debug",
      promptBody: "secret prompt",
      headers: { authorization: "Bearer x" },
      toolTranscript: "raw transcript",
      reasoning: "internal chain",
    };
    const safeSession = pickObservedFields(rawSession, [
      ...OBSERVED_SESSION_FIELDS,
      "promptBody",
      "headers",
      "toolTranscript",
      "reasoning",
    ]);
    expect(safeSession).toEqual({ id: "sess-1", title: "Debug" });
    expect(safeSession.cost).toBeUndefined();
    expect(safeSession.winner).toBeUndefined();

    const safeEvent = pickObservedFields(
      { id: "e1", eventType: "tool", apiKey: "sk-123", durationMs: 42 },
      [...OBSERVED_EVENT_FIELDS, "apiKey"]
    );
    expect(safeEvent).toEqual({ id: "e1", eventType: "tool", durationMs: 42 });
  });

  it("supports non-destructive keyboard navigation only", () => {
    expect(getNextKeyboardIndex(-1, "ArrowDown", 3)).toBe(0);
    expect(getNextKeyboardIndex(0, "ArrowDown", 3)).toBe(1);
    expect(getNextKeyboardIndex(2, "ArrowDown", 3)).toBe(2);
    expect(getNextKeyboardIndex(2, "ArrowUp", 3)).toBe(1);
    expect(getNextKeyboardIndex(1, "Home", 3)).toBe(0);
    expect(getNextKeyboardIndex(0, "End", 3)).toBe(2);
    expect(getNextKeyboardIndex(1, "Delete", 3)).toBeNull();
    expect(getNextKeyboardIndex(1, "Backspace", 3)).toBeNull();
    expect(getNextKeyboardIndex(1, "d", 3)).toBeNull();
  });

  it("gates Arena execution on enabled state, usable backend, egress consent, and >=2 providers", () => {
    expect(
      evaluateArenaState({
        enabled: false,
        arenaBackend: { available: true, endpoint: "/api/arena" },
        egressConsent: true,
        selectedProviders: ["a", "b"],
      }).canRun
    ).toBe(false);

    expect(
      evaluateArenaState({
        enabled: true,
        arenaBackend: null,
        egressConsent: true,
        selectedProviders: ["a", "b"],
      }).backendUsable
    ).toBe(false);

    expect(
      evaluateArenaState({
        enabled: true,
        arenaBackend: { available: true, endpoint: "/api/arena" },
        egressConsent: false,
        selectedProviders: ["a", "b"],
      }).canRun
    ).toBe(false);

    expect(
      evaluateArenaState({
        enabled: true,
        arenaBackend: { available: true, endpoint: "/api/arena" },
        egressConsent: true,
        selectedProviders: ["a"],
      }).canRun
    ).toBe(false);

    expect(
      evaluateArenaState({
        enabled: true,
        arenaBackend: { available: true, endpoint: "/api/arena" },
        egressConsent: true,
        selectedProviders: ["a", "b"],
      }).canRun
    ).toBe(true);
  });

  it("rejects duplicate models and more than four models before sending", () => {
    for (const models of [["a", "a"], ["a", "b", "b"], ["a", "b", "c", "d", "e"]]) {
      expect(evaluateArenaState({ enabled: true, arenaBackend: { available: true, endpoint: "/api/flight-recorder/arena" }, egressConsent: true, selectedProviders: models }).canRun).toBe(false);
    }
  });

  it("wires Sidebar, Header, and Flight Recorder page safely", () => {
    const sidebar = fs.readFileSync(
      path.join(repoRoot, "src/shared/components/Sidebar.js"),
      "utf8"
    );
    const header = fs.readFileSync(
      path.join(repoRoot, "src/shared/components/Header.js"),
      "utf8"
    );
    const page = fs.readFileSync(
      path.join(repoRoot, "src/app/(dashboard)/dashboard/flight-recorder/page.js"),
      "utf8"
    );

    expect(sidebar).toContain("/dashboard/flight-recorder");
    expect(header).toContain("/flight-recorder");
    expect(page).toContain("Hộp đen Chronos");
    expect(page).toContain('role="tablist"');
    expect(page).toContain('role="listbox"');
    expect(page).toContain("<table");
    expect(page).toContain("CHRONOS_ENABLED=1");
    expect(page).not.toContain("clipboard.writeText");
  });
});
