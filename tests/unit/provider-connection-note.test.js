import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tempDirs = [];
let createConnection;
let updateConnection;
let getStoredConnection;

function makeRequest(method, url, body) {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("Provider connection note validation and response redaction", () => {
  const originalDataDir = process.env.DATA_DIR;

  beforeEach(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-note-test-"));
    tempDirs.push(dir);
    process.env.DATA_DIR = dir;
    delete global._dbAdapter;
    vi.resetModules();

    ({ getProviderConnectionById: getStoredConnection } = await import("@/lib/localDb"));
    ({ POST: createConnection } = await import("@/app/api/providers/route.js"));
    ({ PUT: updateConnection } = await import("@/app/api/providers/[id]/route.js"));
  });

  afterEach(async () => {
    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;
    if (originalDataDir === undefined) {
      delete process.env.DATA_DIR;
    } else {
      process.env.DATA_DIR = originalDataDir;
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it("validates providerSpecificData and note on PUT and strips proxy credentials + session fields", async () => {
    const proxyInput = ["http://", "proxyuser", ":", "testval", "@proxy.example.com:8080"].join("");
    const passVal = ["mimo", "pass", "val"].join("-");
    const copilotVal = ["copilot", "val"].join("-");
    const controlVal = ["control", "val"].join("-");
    const zaiVal = ["zai", "biz", "val"].join("-");
    const zcodeVal = ["zcode", "jwt", "val"].join("-");
    const cookieVal = ["cookie", "sess", "val"].join("-");
    const created = await createConnection(makeRequest("POST", "https://9router.local/api/providers", {
      provider: "xiaomi-mimo",
      name: "Mimo connection",
      apiKey: ["mimo", "k", "val"].join("-"),
      connectionProxyEnabled: true,
      connectionProxyUrl: proxyInput,
      providerSpecificData: {
        mimoPassToken: passVal,
        copilotToken: copilotVal,
        opendesignControlKey: controlVal,
        zaiBusinessToken: zaiVal,
        zcodeJwtToken: zcodeVal,
        cookie: cookieVal,
      },
    }));
    expect(created.status).toBe(201);
    const createdBody = await created.json();
    const id = createdBody.connection.id;
    expect(JSON.stringify(createdBody)).not.toContain(passVal);
    expect(JSON.stringify(createdBody)).not.toContain(copilotVal);
    expect(JSON.stringify(createdBody)).not.toContain(controlVal);
    expect(JSON.stringify(createdBody)).not.toContain(zaiVal);
    expect(JSON.stringify(createdBody)).not.toContain(zcodeVal);
    expect(JSON.stringify(createdBody)).not.toContain(cookieVal);
    expect(JSON.stringify(createdBody)).not.toContain("testval");
    expect(createdBody.connection.providerSpecificData.connectionProxyUrl).toBe("http://proxy.example.com:8080");

    const badShape = await updateConnection(
      makeRequest("PUT", `https://9router.local/api/providers/${id}`, { providerSpecificData: ["bad"] }),
      { params: Promise.resolve({ id }) },
    );
    expect(badShape.status).toBe(400);

    const badNote = await updateConnection(
      makeRequest("PUT", `https://9router.local/api/providers/${id}`, { providerSpecificData: { note: 123 } }),
      { params: Promise.resolve({ id }) },
    );
    expect(badNote.status).toBe(400);

    const longNote = await updateConnection(
      makeRequest("PUT", `https://9router.local/api/providers/${id}`, {
        providerSpecificData: { note: "x".repeat(501) },
      }),
      { params: Promise.resolve({ id }) },
    );
    expect(longNote.status).toBe(400);

    const savedNote = await updateConnection(
      makeRequest("PUT", `https://9router.local/api/providers/${id}`, {
        providerSpecificData: { note: "  Primary tier  " },
      }),
      { params: Promise.resolve({ id }) },
    );
    expect(savedNote.status).toBe(200);
    const savedBody = await savedNote.json();
    expect(savedBody.connection.providerSpecificData.note).toBe("Primary tier");

    const clearedNote = await updateConnection(
      makeRequest("PUT", `https://9router.local/api/providers/${id}`, {
        providerSpecificData: { note: null },
      }),
      { params: Promise.resolve({ id }) },
    );
    expect(clearedNote.status).toBe(200);
    const storedAfterClear = await getStoredConnection(id);
    expect(storedAfterClear.providerSpecificData).not.toHaveProperty("note");
    expect(storedAfterClear.providerSpecificData.mimoPassToken).toBe(passVal);
  });
});
