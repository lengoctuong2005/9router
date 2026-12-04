import { createHash } from "node:crypto";

const MAX_CACHE_ENTRIES = 256;
const visionSummaryCache = new Map();

function toImageBuffer(input) {
  if (!input) return null;
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input === "string") {
    const match = input.match(/^data:image\/[a-z0-9.+-]+;base64,([a-z0-9+/=\s]+)$/i);
    if (!match) return null;
    try {
      return Buffer.from(match[1].replace(/\s+/g, ""), "base64");
    } catch {
      return null;
    }
  }
  return null;
}

function parsePng(buf) {
  if (buf.length < 24) return null;
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return null;
  }
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width === 0 || height === 0) return null;
  return { format: "png", width, height, bytes: buf.length };
}

function parseGif(buf) {
  if (buf.length < 10) return null;
  const header = buf.toString("ascii", 0, 6);
  if (header !== "GIF87a" && header !== "GIF89a") return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (width === 0 || height === 0) return null;
  return { format: "gif", width, height, bytes: buf.length };
}

function parseWebp(buf) {
  if (buf.length < 16) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") {
    return null;
  }
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8 ") {
    if (buf.length < 30) return null;
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    if (width === 0 || height === 0) return null;
    return { format: "webp", width, height, bytes: buf.length };
  }
  if (chunk === "VP8L") {
    if (buf.length < 25 || buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { format: "webp", width, height, bytes: buf.length };
  }
  if (chunk === "VP8X") {
    if (buf.length < 30) return null;
    const width = (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1;
    const height = (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1;
    return { format: "webp", width, height, bytes: buf.length };
  }
  return null;
}

function parseJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buf.length) break;
    const segmentLength = buf.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buf.length) break;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (offset + 7 > buf.length) break;
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width === 0 || height === 0) return null;
      return { format: "jpeg", width, height, bytes: buf.length };
    }
    offset += segmentLength;
  }
  return null;
}

export function inspectImageHeader(bufferOrDataUrl) {
  const buf = toImageBuffer(bufferOrDataUrl);
  if (!buf || buf.length < 10) return null;
  return parsePng(buf) || parseJpeg(buf) || parseWebp(buf) || parseGif(buf);
}

export function estimateVisionTiles(width, height, provider = "openai") {
  const w = Number(width);
  const h = Number(height);
  const p = String(provider || "openai").toLowerCase();
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { tiles: 0, tokens: 0, width: 0, height: 0, provider: p };
  }

  if (p.includes("claude") || p.includes("anthropic") || p.includes("bedrock")) {
    const scale = Math.min(1, 1568 / Math.max(w, h));
    const sw = Math.max(1, Math.round(w * scale));
    const sh = Math.max(1, Math.round(h * scale));
    const tokens = Math.max(1, Math.ceil((sw * sh) / 750));
    const tiles = Math.ceil(sw / 512) * Math.ceil(sh / 512);
    return { tiles, tokens, width: sw, height: sh, provider: p };
  }

  if (p.includes("gemini") || p.includes("google") || p.includes("antigravity") || p.includes("gcli")) {
    if (w <= 384 && h <= 384) {
      return { tiles: 1, tokens: 258, width: w, height: h, provider: p };
    }
    const tiles = Math.ceil(w / 768) * Math.ceil(h / 768);
    return { tiles, tokens: tiles * 258, width: w, height: h, provider: p };
  }

  let sw = w;
  let sh = h;
  if (sw > 2048 || sh > 2048) {
    const scale = 2048 / Math.max(sw, sh);
    sw = Math.max(1, Math.round(sw * scale));
    sh = Math.max(1, Math.round(sh * scale));
  }
  const minSide = Math.min(sw, sh);
  if (minSide > 768) {
    const scale = 768 / minSide;
    sw = Math.max(1, Math.round(sw * scale));
    sh = Math.max(1, Math.round(sh * scale));
  }
  const tiles = Math.ceil(sw / 512) * Math.ceil(sh / 512);
  return { tiles, tokens: tiles * 170 + 85, width: sw, height: sh, provider: p };
}

export function computeImageSha256(bufferOrDataUrl) {
  const buf = toImageBuffer(bufferOrDataUrl);
  if (!buf) return null;
  return createHash("sha256").update(buf).digest("hex");
}

export function getCachedVisionSummary(sha256) {
  if (!sha256 || typeof sha256 !== "string") return null;
  const entry = visionSummaryCache.get(sha256);
  if (!entry) return null;
  visionSummaryCache.delete(sha256);
  visionSummaryCache.set(sha256, entry);
  return entry;
}

export function setCachedVisionSummary(sha256, summary, meta = {}) {
  if (!sha256 || typeof sha256 !== "string" || typeof summary !== "string") return null;
  if (visionSummaryCache.has(sha256)) {
    visionSummaryCache.delete(sha256);
  } else if (visionSummaryCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = visionSummaryCache.keys().next().value;
    if (oldestKey !== undefined) visionSummaryCache.delete(oldestKey);
  }
  const entry = { sha256, summary, meta: meta && typeof meta === "object" ? { ...meta } : {}, updatedAt: Date.now() };
  visionSummaryCache.set(sha256, entry);
  return entry;
}

function extractImageRef(block) {
  if (!block || typeof block !== "object") return null;
  if (block.type === "image_url" && block.image_url && typeof block.image_url.url === "string") {
    return { kind: "openai", dataUrl: block.image_url.url };
  }
  if (block.type === "image" && block.source?.type === "base64" && typeof block.source.data === "string") {
    const mime = block.source.media_type || "image/png";
    return { kind: "claude", dataUrl: `data:${mime};base64,${block.source.data}` };
  }
  if (block.inlineData && typeof block.inlineData.data === "string") {
    const mime = block.inlineData.mimeType || block.inlineData.mime_type || "image/png";
    if (!String(mime).toLowerCase().startsWith("image/")) return null;
    return { kind: "gemini", dataUrl: `data:${mime};base64,${block.inlineData.data}` };
  }
  return null;
}

function applyUpdatedImage(block, kind, updated) {
  if (!updated) return null;
  if (typeof updated === "string") {
    if (kind === "openai") {
      block.image_url.url = updated;
      return updated;
    }
    const match = updated.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
    if (match) {
      if (kind === "claude") {
        block.source.media_type = match[1];
        block.source.data = match[2];
      } else if (kind === "gemini") {
        if (block.inlineData.mime_type !== undefined) block.inlineData.mime_type = match[1];
        else block.inlineData.mimeType = match[1];
        block.inlineData.data = match[2];
      }
    }
    return updated;
  }
  if (Buffer.isBuffer(updated)) {
    const mime = kind === "claude"
      ? block.source?.media_type || "image/png"
      : kind === "gemini"
        ? block.inlineData?.mimeType || block.inlineData?.mime_type || "image/png"
        : "image/png";
    const b64 = updated.toString("base64");
    const dataUrl = `data:${mime};base64,${b64}`;
    if (kind === "openai") block.image_url.url = dataUrl;
    else if (kind === "claude") block.source.data = b64;
    else if (kind === "gemini") block.inlineData.data = b64;
    return dataUrl;
  }
  if (typeof updated === "object") {
    return applyUpdatedImage(block, kind, updated.dataUrl || updated.buffer);
  }
  return null;
}

export async function optimizeVisionPayload(body, options = {}) {
  const stats = {
    body,
    imagesInspected: 0,
    cacheHits: 0,
    clampedToLow: 0,
    downscaled: 0,
    estimatedTokensBefore: 0,
    estimatedTokensAfter: 0,
    images: [],
  };
  if (!body || typeof body !== "object") return stats;

  try {
    const provider = options?.provider || "openai";
    const maxDimension = Number(options?.maxDimension) > 0 ? Number(options.maxDimension) : 2048;
    const reuseCachedText = options?.reuseCachedText !== false;
    const downscaleImage = typeof options?.downscaleImage === "function" ? options.downscaleImage : null;

    const containers = [];
    if (Array.isArray(body.messages)) {
      for (const msg of body.messages) {
        if (msg && Array.isArray(msg.content)) containers.push({ list: msg.content, isGemini: false });
      }
    }
    if (Array.isArray(body.contents)) {
      for (const content of body.contents) {
        if (content && Array.isArray(content.parts)) containers.push({ list: content.parts, isGemini: true });
      }
    }
    if (Array.isArray(body.request?.contents)) {
      for (const content of body.request.contents) {
        if (content && Array.isArray(content.parts)) containers.push({ list: content.parts, isGemini: true });
      }
    }

    for (const { list, isGemini } of containers) {
      for (let i = 0; i < list.length; i += 1) {
        const block = list[i];
        const ref = extractImageRef(block);
        if (!ref) continue;

        const sha256 = computeImageSha256(ref.dataUrl);
        const header = inspectImageHeader(ref.dataUrl);
        const beforeEst = header ? estimateVisionTiles(header.width, header.height, provider) : { tiles: 1, tokens: 85 };

        if (reuseCachedText && sha256) {
          const cached = getCachedVisionSummary(sha256);
          if (cached) {
            const text = `[Cached vision summary ${sha256.slice(0, 8)}]: ${cached.summary}`;
            list[i] = isGemini ? { text } : { type: "text", text };
            stats.cacheHits += 1;
            stats.estimatedTokensBefore += beforeEst.tokens;
            stats.images.push({ sha256, cacheHit: true, tokensBefore: beforeEst.tokens, tokensAfter: 0 });
            continue;
          }
        }

        if (!header) continue;
        stats.imagesInspected += 1;
        stats.estimatedTokensBefore += beforeEst.tokens;

        let tokensAfter = beforeEst.tokens;
        const exceeds = header.width > maxDimension || header.height > maxDimension;

        if (exceeds && downscaleImage) {
          const scaled = await downscaleImage({
            dataUrl: ref.dataUrl,
            buffer: toImageBuffer(ref.dataUrl),
            width: header.width,
            height: header.height,
            format: header.format,
            maxDimension,
            sha256,
          });
          const nextUrl = applyUpdatedImage(block, ref.kind, scaled);
          const nextHeader = nextUrl ? inspectImageHeader(nextUrl) : null;
          if (nextHeader) {
            tokensAfter = estimateVisionTiles(nextHeader.width, nextHeader.height, provider).tokens;
          } else if (scaled && Number(scaled.width) > 0 && Number(scaled.height) > 0) {
            tokensAfter = estimateVisionTiles(scaled.width, scaled.height, provider).tokens;
          }
          stats.downscaled += 1;
        } else if (exceeds) {
          if (ref.kind === "openai") {
            block.image_url.detail = "low";
            tokensAfter = 85;
            stats.clampedToLow += 1;
          }
        } else if (ref.kind === "openai" && block.image_url.detail === "low") {
          tokensAfter = 85;
        }

        stats.estimatedTokensAfter += tokensAfter;
        stats.images.push({
          sha256,
          format: header.format,
          width: header.width,
          height: header.height,
          cacheHit: false,
          tokensBefore: beforeEst.tokens,
          tokensAfter,
        });
      }
    }
  } catch {
    return stats;
  }

  return stats;
}
