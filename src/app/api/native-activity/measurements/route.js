import fs from "node:fs";
import path from "node:path";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { resolveHarnessPaths } from "@/lib/paths/harnessPaths";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_ACTIVITY_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const MAX_RECORDS = 200;

function resolveMeasurementsPath() {
  const configured = process.env.TOKEN_MEASUREMENTS_PATH?.trim();
  if (configured) return configured;
  const { routerDataDir } = resolveHarnessPaths();
  return path.join(routerDataDir, "token-measurements.jsonl");
}

function readMeasurementsFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const records = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        records.push(parsed);
      }
    } catch {}
  }

  if (records.length > MAX_RECORDS) {
    return records.slice(records.length - MAX_RECORDS);
  }
  return records;
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const measurements = readMeasurementsFile(resolveMeasurementsPath());
    const baseline = measurements.length > 0 ? measurements[0] : null;
    const latest = measurements.length > 0 ? measurements[measurements.length - 1] : null;
    return jsonResponse(
      {
        measurements,
        baseline,
        latest,
        count: measurements.length,
      },
      200
    );
  } catch {
    return jsonResponse({ error: "Failed to read token measurements" }, 500);
  }
}
