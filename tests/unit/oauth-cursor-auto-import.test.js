import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fsPromises from "fs/promises";

vi.mock("next/server", () => ({
  NextResponse: {
    json: vi.fn((body, init) => ({
      status: init?.status || 200,
      body,
      json: async () => body,
    })),
  },
}));

vi.mock("os", () => ({
  default: { homedir: vi.fn(() => "/mock/home") },
  homedir: vi.fn(() => "/mock/home"),
}));

vi.mock("fs/promises", () => ({
  access: vi.fn(),
  constants: { R_OK: 4 },
}));

const sqlite = vi.hoisted(() => ({ rows: null, fail: false }));

vi.mock("child_process", async () => {
  const util = await import("node:util");
  const execFile = vi.fn();
  execFile[util.promisify.custom] = async (cmd, args) => {
    if (cmd !== "sqlite3" || sqlite.fail) throw new Error("sqlite3 unavailable");
    const key = /key='([^']+)'/.exec(args[1])?.[1];
    const value = sqlite.rows?.[key];
    return { stdout: value === undefined ? "" : `${value}\n`, stderr: "" };
  };
  return { execFile };
});

const GLOBAL_CANDIDATE = "/mock/home/Library/Application Support/Cursor/User/globalStorage/state.vscdb";
const INSIDERS_CANDIDATE = "/mock/home/Library/Application Support/Cursor - Insiders/User/globalStorage/state.vscdb";
const LINUX_CANDIDATE = "/mock/home/.config/Cursor/User/globalStorage/state.vscdb";
const LINUX_LOWER_CANDIDATE = "/mock/home/.config/cursor/User/globalStorage/state.vscdb";

let GET;

describe("GET /api/oauth/cursor/auto-import", () => {
  const originalPlatform = process.platform;

  beforeEach(async () => {
    vi.clearAllMocks();
    sqlite.rows = null;
    sqlite.fail = false;
    Object.defineProperty(process, "platform", { value: "darwin", writable: true });
    const mod = await import("../../src/app/api/oauth/cursor/auto-import/route.js");
    GET = mod.GET;
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, writable: true });
  });

  it("returns not-found with every probed macOS location when no database is accessible", async () => {
    vi.mocked(fsPromises.access).mockRejectedValue(new Error("ENOENT"));

    const response = await GET();

    expect(response.body.found).toBe(false);
    expect(response.body.error).toContain("Cursor database not found. Checked locations:");
    expect(response.body.error).toContain(GLOBAL_CANDIDATE);
    expect(response.body.error).toContain(INSIDERS_CANDIDATE);
    expect(response.body.error).toContain("Make sure Cursor IDE is installed and opened at least once.");
  });

  it("falls back to manual paste with the resolved dbPath when the database cannot be read", async () => {
    vi.mocked(fsPromises.access).mockResolvedValue();
    sqlite.fail = true;

    const response = await GET();

    expect(response.body).toEqual({ found: false, windowsManual: true, dbPath: GLOBAL_CANDIDATE });
  });

  it("extracts tokens using exact keys", async () => {
    vi.mocked(fsPromises.access).mockResolvedValue();
    sqlite.rows = {
      "cursorAuth/accessToken": "test-token",
      "storage.serviceMachineId": "test-machine-id",
    };

    const response = await GET();

    expect(response.body.found).toBe(true);
    expect(response.body.accessToken).toBe("test-token");
    expect(response.body.machineId).toBe("test-machine-id");
  });

  it("unwraps JSON-encoded string values", async () => {
    vi.mocked(fsPromises.access).mockResolvedValue();
    sqlite.rows = {
      "cursorAuth/accessToken": '"json-token"',
      "storage.serviceMachineId": '"json-machine-id"',
    };

    const response = await GET();

    expect(response.body.found).toBe(true);
    expect(response.body.accessToken).toBe("json-token");
    expect(response.body.machineId).toBe("json-machine-id");
  });

  it("does not fuzzy-match token keys outside the exact allow-list", async () => {
    vi.mocked(fsPromises.access).mockResolvedValue();
    sqlite.rows = {
      "cursorAuth/someOtherAccessTokenKey": "fallback-token",
      "storage.someMachineId": "fallback-machine",
    };

    const response = await GET();

    expect(response.body).toEqual({ found: false, windowsManual: true, dbPath: GLOBAL_CANDIDATE });
  });

  it("returns manual fallback when the access token is missing", async () => {
    vi.mocked(fsPromises.access).mockResolvedValue();
    sqlite.rows = { "storage.serviceMachineId": "test-machine-id" };

    const response = await GET();

    expect(response.body).toEqual({ found: false, windowsManual: true, dbPath: GLOBAL_CANDIDATE });
  });

  it("linux probes the two lowercase and capitalised config paths", async () => {
    Object.defineProperty(process, "platform", { value: "linux", writable: true });
    vi.mocked(fsPromises.access).mockRejectedValue(new Error("ENOENT"));

    const response = await GET();

    expect(response.body.found).toBe(false);
    expect(response.body.error).toContain("Cursor database not found. Checked locations:");
    expect(response.body.error).toContain(LINUX_CANDIDATE);
    expect(response.body.error).toContain(LINUX_LOWER_CANDIDATE);
    expect(fsPromises.access).toHaveBeenCalledWith(LINUX_CANDIDATE, 4);
  });

  it("unrecognised platforms use the linux config paths instead of returning 400", async () => {
    Object.defineProperty(process, "platform", { value: "freebsd", writable: true });
    vi.mocked(fsPromises.access).mockRejectedValue(new Error("ENOENT"));

    const response = await GET();

    expect(response.status).toBe(200);
    expect(fsPromises.access).toHaveBeenCalledWith(LINUX_CANDIDATE, 4);
  });
});
