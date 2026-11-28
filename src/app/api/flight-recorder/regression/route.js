import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { runChronosRegressionSuite } from "@/lib/chronos/regressionLab";
import { distillSessionToSkillDraft } from "@/lib/knowledge/skillDistiller";
import { listDriftFindings } from "@/lib/modelCatalog/driftProbe";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "FLIGHT_RECORDER_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const { searchParams } = new URL(request.url, "http://127.0.0.1");
    if (searchParams.get("view") === "drift") {
      return jsonResponse({ drift: listDriftFindings() }, 200);
    }
    const suite = searchParams.get("suite") || "all";
    const category = searchParams.get("category") || null;
    const report = await runChronosRegressionSuite({ suite, category });
    return jsonResponse(report, 200);
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    return jsonResponse(
      { error: status < 500 ? err.message : "Failed to run regression suite" },
      status
    );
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

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  try {
    if (body.action === "regression.run") {
      const report = await runChronosRegressionSuite({
        suite: typeof body.suite === "string" ? body.suite : "all",
        category: typeof body.category === "string" ? body.category : null,
      });
      return jsonResponse(report, 200);
    }

    if (body.action === "skill.distill") {
      const draft = distillSessionToSkillDraft({
        sessionId: body.sessionId,
        title: body.title,
        goal: body.goal,
        steps: body.steps,
        commands: body.commands,
        filesTouched: body.filesTouched,
        checks: body.checks,
        draftDir: null,
      });
      return jsonResponse(draft, draft.blocked ? 422 : 200);
    }

    return jsonResponse({ error: "Unsupported action" }, 400);
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    return jsonResponse(
      { error: status < 500 ? err.message : "Failed to execute regression action" },
      status
    );
  }
}
