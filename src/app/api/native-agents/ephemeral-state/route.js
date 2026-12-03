import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  allocateEphemeralStateSlot,
  buildEphemeralEnv,
  reapExpiredStateSlots,
  releaseEphemeralStateSlot,
} from "@/lib/agents/ephemeralStateFork";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_AGENTS_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

function getAllowedStateRoot() {
  return path.join(fs.realpathSync(os.tmpdir()), "9router-ephemeral-state");
}

function isWithinDir(target, dir) {
  const rel = path.relative(dir, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveExistingRealpath(targetPath) {
  let current = targetPath;
  const tail = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  const realBase = fs.existsSync(current) ? fs.realpathSync(current) : current;
  return path.join(realBase, ...tail);
}

function resolveConfinedRootDir(rawRootDir) {
  const allowedRoot = getAllowedStateRoot();
  if (rawRootDir === undefined || rawRootDir === null) {
    return allowedRoot;
  }
  if (typeof rawRootDir !== "string" || rawRootDir.includes("\0")) {
    throw new Error("Invalid rootDir");
  }
  const trimmed = rawRootDir.trim();
  if (!trimmed) {
    return allowedRoot;
  }
  const resolved = path.resolve(trimmed);
  const real = resolveExistingRealpath(resolved);
  if (!isWithinDir(real, allowedRoot)) {
    throw new Error("rootDir must be within ephemeral state root");
  }
  return real;
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const url = new URL(request.url);
    const rawRootDir = url.searchParams.get("rootDir");
    const confinedRoot = resolveConfinedRootDir(rawRootDir);
    return jsonResponse(reapExpiredStateSlots(confinedRoot), 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to reap ephemeral state slots" }, 400);
  }
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  try {
    const action = body?.action;
    if (action === "allocate") {
      const confinedRoot = resolveConfinedRootDir(body.rootDir);
      const slot = allocateEphemeralStateSlot({
        sessionId: body.sessionId,
        rootDir: confinedRoot,
        ttlMs: body.ttlMs,
        maxSlots: body.maxSlots,
        redisSlotCount: body.redisSlotCount,
        now: body.now,
        pid: body.pid,
      });
      const env = buildEphemeralEnv(slot);
      return jsonResponse({ slot, env }, 200);
    }
    if (action === "release") {
      const confinedRoot = resolveConfinedRootDir(body.rootDir);
      const rawSlot =
        body.slot && typeof body.slot === "object" && !Array.isArray(body.slot)
          ? body.slot.slot
          : body.slot;
      const slot = Number(rawSlot);
      if (!Number.isInteger(slot) || slot < 0) {
        return jsonResponse({ error: `Invalid slot index: ${String(rawSlot)}` }, 400);
      }
      const extraOpts = { rootDir: confinedRoot };
      if (body.sessionId !== undefined) extraOpts.sessionId = body.sessionId;
      if (body.force !== undefined) extraOpts.force = body.force;
      if (body.cleanDir !== undefined) extraOpts.cleanDir = body.cleanDir;
      return jsonResponse(releaseEphemeralStateSlot(slot, extraOpts), 200);
    }
    if (action === "reap") {
      const confinedRoot = resolveConfinedRootDir(body.rootDir);
      return jsonResponse(reapExpiredStateSlots(confinedRoot, body.now), 200);
    }
    return jsonResponse({ error: "Unsupported ephemeral-state action" }, 400);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to manage ephemeral state" }, 400);
  }
}
