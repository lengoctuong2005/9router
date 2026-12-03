import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { scoreDiffRisk } from "@/lib/review/diffRiskScorecard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_ACTIVITY_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const MAX_DIFF_TEXT_BYTES = 524288;

function parsePlannedFilesQuery(searchParams) {
  const raw = searchParams.get("plannedFiles");
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 500);
}

function resolveValidatedRepoRoot(rawRepoRoot) {
  if (rawRepoRoot === null || rawRepoRoot === "") {
    return { ok: true, cwd: process.cwd() };
  }
  if (rawRepoRoot.includes("\0")) {
    return { ok: false, error: "Invalid repoRoot" };
  }
  const resolved = path.resolve(rawRepoRoot);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      return { ok: false, error: "Invalid repoRoot" };
    }
    return { ok: true, cwd: resolved };
  } catch {
    return { ok: false, error: "Invalid repoRoot" };
  }
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const { searchParams } = new URL(request.url);
    const repoCheck = resolveValidatedRepoRoot(searchParams.get("repoRoot"));
    if (!repoCheck.ok) {
      return jsonResponse({ error: repoCheck.error }, 400);
    }

    const cwd = repoCheck.cwd;
    let insideWorkTree = false;
    try {
      const out = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      insideWorkTree = out.trim() === "true";
    } catch {
      insideWorkTree = false;
    }

    if (!insideWorkTree) {
      return jsonResponse(
        {
          ok: true,
          gitAvailable: false,
          clean: true,
          riskCount: 0,
          score: 0,
          riskLevel: "none",
          files: [],
          flags: [],
          durationMs: 0,
          reason: "Not a git repository",
        },
        200
      );
    }

    const plannedFiles = parsePlannedFilesQuery(searchParams);
    let diffText = "";
    try {
      diffText = execFileSync(
        "git",
        ["-c", "core.fsmonitor=false", "diff", "--no-ext-diff", "--no-textconv", "HEAD"],
        {
          cwd,
          maxBuffer: 4 * 1024 * 1024,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
    } catch (gitErr) {
      const stderrText = String(gitErr?.stderr || gitErr?.message || "");
      if (!/unknown revision|ambiguous argument ['`"]?HEAD/i.test(stderrText)) {
        throw gitErr;
      }
      diffText = "";
    }
    return jsonResponse(
      {
        ok: true,
        gitAvailable: true,
        ...scoreDiffRisk(diffText, { plannedFiles }),
      },
      200
    );
  } catch {
    return jsonResponse({ error: "Failed to compute diff risk" }, 500);
  }
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  const mediaType = (request.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return jsonResponse({ error: "Unsupported Content-Type" }, 415);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.diffText !== "string") {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  if (body.diffText.length > MAX_DIFF_TEXT_BYTES) {
    return jsonResponse({ error: "diffText exceeds 512 KB limit" }, 413);
  }

  let plannedFiles = [];
  if (body.plannedFiles !== undefined) {
    if (
      !Array.isArray(body.plannedFiles) ||
      body.plannedFiles.length > 500 ||
      body.plannedFiles.some((item) => typeof item !== "string")
    ) {
      return jsonResponse({ error: "Invalid plannedFiles" }, 400);
    }
    plannedFiles = body.plannedFiles;
  }

  return jsonResponse(scoreDiffRisk(body.diffText, { plannedFiles }), 200);
}
