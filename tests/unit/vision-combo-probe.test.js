import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import bcrypt from "bcryptjs";
import { describe, it, expect, beforeAll, afterAll } from "vitest";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-vision-probe-"));
process.env.DATA_DIR = tempDir;

const {
  inspectImageHeader,
  estimateVisionTiles,
  computeImageSha256,
  getCachedVisionSummary,
  setCachedVisionSummary,
  optimizeVisionPayload,
} = await import("open-sse/rtk/visionTileOptimizer.js");

const { POST } = await import("@/app/api/combos/[id]/probe/route.js");
const { GET: diffRiskGet } = await import("@/app/api/native-activity/diff-risk/route.js");

function makePng(width, height) {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeJpeg(width, height, marker = 0xc0) {
  const buf = Buffer.alloc(15);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = marker;
  buf.writeUInt16BE(11, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 3;
  buf[12] = 0xff;
  buf[13] = 0xd9;
  return buf;
}

function makeWebpVp8(width, height) {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width & 0x3fff, 26);
  buf.writeUInt16LE(height & 0x3fff, 28);
  return buf;
}

function makeWebpVp8L(width, height) {
  const buf = Buffer.alloc(25);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(17, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(packed >>> 0, 21);
  return buf;
}

function makeWebpVp8X(width, height) {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

function makeGif(width, height, version = "GIF89a") {
  const buf = Buffer.alloc(10);
  buf.write(version, 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

describe("visionTileOptimizer", () => {
  it("parses PNG, JPEG, WebP (VP8/VP8L/VP8X), and GIF dimensions from buffers and data URLs", () => {
    const png = makePng(1920, 1080);
    expect(inspectImageHeader(png)).toEqual({ format: "png", width: 1920, height: 1080, bytes: 24 });

    const pngUrl = `data:image/png;base64,${png.toString("base64")}`;
    expect(inspectImageHeader(pngUrl)).toEqual({ format: "png", width: 1920, height: 1080, bytes: 24 });

    expect(inspectImageHeader(makeJpeg(1280, 720, 0xc0))).toEqual({ format: "jpeg", width: 1280, height: 720, bytes: 15 });
    expect(inspectImageHeader(makeJpeg(800, 600, 0xc2))).toEqual({ format: "jpeg", width: 800, height: 600, bytes: 15 });
    expect(inspectImageHeader(makeWebpVp8(640, 480))).toEqual({ format: "webp", width: 640, height: 480, bytes: 30 });
    expect(inspectImageHeader(makeWebpVp8L(1024, 768))).toEqual({ format: "webp", width: 1024, height: 768, bytes: 25 });
    expect(inspectImageHeader(makeWebpVp8X(2560, 1440))).toEqual({ format: "webp", width: 2560, height: 1440, bytes: 30 });
    expect(inspectImageHeader(makeGif(320, 240))).toEqual({ format: "gif", width: 320, height: 240, bytes: 10 });
    expect(inspectImageHeader(Buffer.from("not-an-image"))).toBeNull();
  });

  it("estimates vision tiles across providers", () => {
    const openai = estimateVisionTiles(1024, 1024, "openai");
    expect(openai.tiles).toBe(4);
    expect(openai.tokens).toBe(4 * 170 + 85);

    const claude = estimateVisionTiles(1500, 1000, "claude");
    expect(claude.tokens).toBe(Math.ceil((1500 * 1000) / 750));

    const geminiSmall = estimateVisionTiles(300, 300, "gemini");
    expect(geminiSmall).toEqual({ tiles: 1, tokens: 258, width: 300, height: 300, provider: "gemini" });

    const geminiLarge = estimateVisionTiles(1536, 768, "gemini");
    expect(geminiLarge.tiles).toBe(2);
    expect(geminiLarge.tokens).toBe(516);
  });

  it("caches SHA-256 vision summaries with bounded LRU eviction", () => {
    const img = makePng(512, 512);
    const sha = computeImageSha256(img);
    expect(sha).toMatch(/^[a-f0-9]{64}$/);

    setCachedVisionSummary(sha, "TypeError in checkout.js line 42", { source: "test" });
    expect(getCachedVisionSummary(sha)?.summary).toBe("TypeError in checkout.js line 42");

    for (let i = 0; i < 260; i += 1) {
      setCachedVisionSummary(`evict-${i}`, `summary-${i}`);
    }
    expect(getCachedVisionSummary("evict-0")).toBeNull();
    expect(getCachedVisionSummary("evict-259")?.summary).toBe("summary-259");
  });

  it("clamps detail to low or invokes downscaleImage when maxDimension exceeded and reuses cached SHA-256 summary", async () => {
    const largePng = makePng(4096, 2048);
    const largeUrl = `data:image/png;base64,${largePng.toString("base64")}`;

    const clampBody = {
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: largeUrl, detail: "high" } }],
        },
      ],
    };
    const clampResult = await optimizeVisionPayload(clampBody, { provider: "openai", maxDimension: 2048 });
    expect(clampResult.clampedToLow).toBe(1);
    expect(clampBody.messages[0].content[0].image_url.detail).toBe("low");
    expect(clampResult.estimatedTokensAfter).toBe(85);

    const smallPng = makePng(1024, 512);
    const smallUrl = `data:image/png;base64,${smallPng.toString("base64")}`;
    let hookCalled = 0;
    const hookBody = {
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: largeUrl, detail: "high" } }],
        },
      ],
    };
    const hookResult = await optimizeVisionPayload(hookBody, {
      provider: "openai",
      maxDimension: 2048,
      downscaleImage: async () => {
        hookCalled += 1;
        return smallUrl;
      },
    });
    expect(hookCalled).toBe(1);
    expect(hookResult.downscaled).toBe(1);
    expect(hookBody.messages[0].content[0].image_url.url).toBe(smallUrl);

    const cachedPng = makePng(1600, 900);
    const cachedUrl = `data:image/png;base64,${cachedPng.toString("base64")}`;
    const cachedSha = computeImageSha256(cachedUrl);
    setCachedVisionSummary(cachedSha, "502 Bad Gateway screenshot");

    const cacheBody = {
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: cachedUrl, detail: "high" } }],
        },
      ],
    };
    const t0 = performance.now();
    const cacheResult = await optimizeVisionPayload(cacheBody, { provider: "openai" });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(2);
    expect(cacheResult.cacheHits).toBe(1);
    expect(cacheResult.estimatedTokensAfter).toBe(0);
    expect(cacheBody.messages[0].content[0].type).toBe("text");
    expect(cacheBody.messages[0].content[0].text).toContain("502 Bad Gateway screenshot");
  });
});

describe("POST /api/combos/[id]/probe", () => {
  beforeAll(() => {
    expect(fs.existsSync(tempDir)).toBe(true);
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("rejects unauthenticated requests without trusted admin origin", async () => {
    const req = new Request("http://localhost:20128/api/combos/c1/probe", {
      method: "POST",
      body: JSON.stringify({}),
    });
    const res = await POST(req, { params: Promise.resolve({ id: "c1" }) });
    expect(res.status).toBe(403);
  });

  it("returns 404 when combo is not found", async () => {
    const req = new Request("http://localhost:20128/api/combos/missing/probe", {
      method: "POST",
      body: JSON.stringify({}),
    });
    const res = await POST(
      req,
      { params: Promise.resolve({ id: "missing" }) },
      {
        authorizeAdminRequest: async () => ({ ok: true }),
        getComboById: async () => null,
        getCombos: async () => [],
      }
    );
    expect(res.status).toBe(404);
  });

  it("flags missing credentials, open circuits, and reports capability statuses and latencyMs", async () => {
    const combo = {
      id: "combo-1",
      name: "test-combo",
      models: [
        "openai/gpt-4o",
        "anthropic/claude-sonnet-4",
        "groq/llama-3.3-70b-versatile",
      ],
    };

    const req = new Request("http://localhost:20128/api/combos/combo-1/probe", {
      method: "POST",
      body: JSON.stringify({ liveProbe: true, testCapabilities: true }),
    });

    const res = await POST(
      req,
      { params: Promise.resolve({ id: "combo-1" }) },
      {
        authorizeAdminRequest: async () => ({ ok: true }),
        getComboById: async () => combo,
        peekComboModelCircuit: (modelKey) => {
          if (modelKey === "anthropic/claude-sonnet-4") {
            return { skip: true, state: "open", halfOpen: false, openUntil: Date.now() + 60000, tier: 1 };
          }
          return { skip: false, state: "closed", halfOpen: false };
        },
        getProviderCredentials: async (provider) => {
          if (provider === "groq") return null;
          return { id: `cred-${provider}`, isActive: true };
        },
        probeModel: async (modelKey) => ({
          ok: true,
          latencyMs: 37,
          capabilities: modelKey === "openai/gpt-4o" ? { text: "pass", toolCall: "pass", vision: "pass" } : undefined,
        }),
      }
    );

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.comboId).toBe("combo-1");
    expect(data.totalCount).toBe(3);
    expect(data.healthyCount).toBe(1);

    const byModel = Object.fromEntries(data.models.map((m) => [m.model, m]));

    expect(byModel["openai/gpt-4o"].healthy).toBe(true);
    expect(byModel["openai/gpt-4o"].status).toBe("healthy");
    expect(byModel["openai/gpt-4o"].latencyMs).toBe(37);
    expect(byModel["openai/gpt-4o"].capabilities).toEqual({ text: "pass", toolCall: "pass", vision: "pass" });

    expect(byModel["anthropic/claude-sonnet-4"].healthy).toBe(false);
    expect(byModel["anthropic/claude-sonnet-4"].status).toBe("circuit_open");
    expect(byModel["anthropic/claude-sonnet-4"].circuit.skip).toBe(true);

    expect(byModel["groq/llama-3.3-70b-versatile"].healthy).toBe(false);
    expect(byModel["groq/llama-3.3-70b-versatile"].status).toBe("unavailable");
    expect(byModel["groq/llama-3.3-70b-versatile"].hasCredentials).toBe(false);
  });

  it("calls default pingModelByKind with (fullModel, 'chat') and no options object as baseUrl", async () => {
    const combo = {
      id: "combo-ping",
      name: "ping-combo",
      models: ["openai/gpt-4o"],
    };

    const pingCalls = [];
    const pingReq = new Request("http://localhost:20128/api/combos/combo-ping/probe", {
      method: "POST",
      body: JSON.stringify({ liveProbe: true, testCapabilities: true }),
    });

    const pingRes = await POST(
      pingReq,
      { params: Promise.resolve({ id: "combo-ping" }) },
      {
        authorizeAdminRequest: async () => ({ ok: true }),
        getComboById: async () => combo,
        peekComboModelCircuit: () => ({ skip: false, state: "closed", halfOpen: false }),
        getProviderCredentials: async () => ({ id: "cred-openai", isActive: true }),
        pingModelByKind: async (...args) => {
          pingCalls.push(args);
          return { ok: true, latencyMs: 12 };
        },
      }
    );

    expect(pingRes.status).toBe(200);
    expect(pingCalls).toHaveLength(1);
    expect(pingCalls[0]).toEqual(["openai/gpt-4o", "chat"]);
    expect(typeof pingCalls[0][2]).not.toBe("object");

    const customCalls = [];
    const customReq = new Request("http://localhost:20128/api/combos/combo-ping/probe", {
      method: "POST",
      body: JSON.stringify({ liveProbe: true, testCapabilities: true }),
    });

    const customRes = await POST(
      customReq,
      { params: Promise.resolve({ id: "combo-ping" }) },
      {
        authorizeAdminRequest: async () => ({ ok: true }),
        getComboById: async () => combo,
        peekComboModelCircuit: () => ({ skip: false, state: "closed", halfOpen: false }),
        getProviderCredentials: async () => ({ id: "cred-openai", isActive: true }),
        probeModel: async (...args) => {
          customCalls.push(args);
          return { ok: true, latencyMs: 15 };
        },
      }
    );

    expect(customRes.status).toBe(200);
    expect(customCalls).toEqual([
      ["openai/gpt-4o", "chat", { provider: "openai", model: "gpt-4o", testCapabilities: true }],
    ]);

    const originalFetch = globalThis.fetch;
    const fetchedUrls = [];
    globalThis.fetch = async (url) => {
      fetchedUrls.push(String(url));
      return new Response(
        JSON.stringify({ choices: [{ message: { role: "assistant", content: "hi" } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    try {
      const defaultReq = new Request("http://localhost:20128/api/combos/combo-ping/probe", {
        method: "POST",
        body: JSON.stringify({ liveProbe: true, testCapabilities: true }),
      });

      const defaultRes = await POST(
        defaultReq,
        { params: Promise.resolve({ id: "combo-ping" }) },
        {
          authorizeAdminRequest: async () => ({ ok: true }),
          getComboById: async () => combo,
          peekComboModelCircuit: () => ({ skip: false, state: "closed", halfOpen: false }),
          getProviderCredentials: async () => ({ id: "cred-openai", isActive: true }),
        }
      );

      expect(defaultRes.status).toBe(200);
      const defaultData = await defaultRes.json();
      expect(defaultData.healthyCount).toBe(1);
      expect(fetchedUrls).toHaveLength(1);
      expect(fetchedUrls[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/v1\/chat\/completions$/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("recursively expands nested combo references with cycle detection", async () => {
    const combos = [
      { id: "combo-root", name: "root-combo", models: ["sub-combo", "openai/gpt-4o"] },
      { id: "combo-sub", name: "sub-combo", models: ["root-combo", "anthropic/claude-sonnet-4"] },
    ];

    const req = new Request("http://localhost:20128/api/combos/combo-root/probe", {
      method: "POST",
      body: JSON.stringify({ liveProbe: false }),
    });

    const res = await POST(
      req,
      { params: Promise.resolve({ id: "combo-root" }) },
      {
        authorizeAdminRequest: async () => ({ ok: true }),
        getComboById: async (id) => combos.find((c) => c.id === id) || null,
        getCombos: async () => combos,
        peekComboModelCircuit: () => ({ skip: false, state: "closed", halfOpen: false }),
        getProviderCredentials: async () => ({ id: "cred-1", isActive: true }),
      }
    );

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.totalCount).toBe(2);
    expect(data.models.map((m) => m.model)).toEqual([
      "anthropic/claude-sonnet-4",
      "openai/gpt-4o",
    ]);
  });

  it("reports supported_unprobed instead of false-positive pass for toolCall and vision on text-only ping", async () => {
    const combo = {
      id: "combo-caps",
      name: "caps-combo",
      models: ["openai/gpt-4o"],
    };

    const req = new Request("http://localhost:20128/api/combos/combo-caps/probe", {
      method: "POST",
      body: JSON.stringify({ liveProbe: true, testCapabilities: true }),
    });

    const res = await POST(
      req,
      { params: Promise.resolve({ id: "combo-caps" }) },
      {
        authorizeAdminRequest: async () => ({ ok: true }),
        getComboById: async () => combo,
        getCombos: async () => [combo],
        peekComboModelCircuit: () => ({ skip: false, state: "closed", halfOpen: false }),
        getProviderCredentials: async () => ({ id: "cred-openai", isActive: true }),
        getCapabilitiesForModel: () => ({ tools: true, vision: true }),
        pingModelByKind: async () => ({ ok: true, latencyMs: 12 }),
      }
    );

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.models[0].capabilities).toEqual({
      text: "pass",
      toolCall: "supported_unprobed",
      vision: "supported_unprobed",
    });
  });

  it("returns 200 with gitAvailable: false for non-git directories and 400 for invalid repoRoot", async () => {
    const { updateSettings } = await import("@/lib/localDb.js");
    const { PASSWORD_POLICY_VERSION, createDashboardAuthToken } = await import("@/lib/auth/dashboardSession.js");
    const strongHash = await bcrypt.hash(`fixture-${crypto.randomUUID()}`, 10);
    await updateSettings({
      requireLogin: true,
      password: strongHash,
      passwordPolicyVersion: PASSWORD_POLICY_VERSION,
    });
    const sessionToken = await createDashboardAuthToken({ authenticated: true });

    const prevPeerToken = process.env.NINEROUTER_PEER_TOKEN;
    if (!process.env.NINEROUTER_PEER_TOKEN) {
      process.env.NINEROUTER_PEER_TOKEN = "test-peer-token";
    }
    const port = process.env.PORT || "20128";
    const peerHeaders = {
      host: `localhost:${port}`,
      "x-9r-proto": "http",
      "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
      "x-9r-real-ip": "127.0.0.1",
      cookie: `auth_token=${sessionToken}`,
    };
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-nongit-"));
    try {
      const nonGitRes = await diffRiskGet(
        new Request(`http://localhost:20128/api/native-activity/diff-risk?repoRoot=${encodeURIComponent(nonGitDir)}`, {
          headers: peerHeaders,
        })
      );
      expect(nonGitRes.status).toBe(200);
      const nonGitBody = await nonGitRes.json();
      expect(nonGitBody).toMatchObject({
        ok: true,
        gitAvailable: false,
        score: 0,
        riskLevel: "none",
        files: [],
        reason: "Not a git repository",
      });

      const missingRes = await diffRiskGet(
        new Request(`http://localhost:20128/api/native-activity/diff-risk?repoRoot=${encodeURIComponent(path.join(nonGitDir, "missing"))}`, {
          headers: peerHeaders,
        })
      );
      expect(missingRes.status).toBe(400);

      const nullByteRes = await diffRiskGet(
        new Request("http://localhost:20128/api/native-activity/diff-risk?repoRoot=%00bad", {
          headers: peerHeaders,
        })
      );
      expect(nullByteRes.status).toBe(400);
    } finally {
      if (prevPeerToken === undefined) {
        delete process.env.NINEROUTER_PEER_TOKEN;
      } else {
        process.env.NINEROUTER_PEER_TOKEN = prevPeerToken;
      }
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }
  });
});
