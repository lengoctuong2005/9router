import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  applyChronosComboWeights,
  getChronosRecommendations,
  isChronosAutoRouteEnabled,
  isChronosEnabled,
} from "@/lib/agents/agentBoard";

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

  if (!isChronosEnabled()) {
    return jsonResponse(
      { error: "Chronos flight recorder is disabled", enabled: false, unavailable: true },
      503
    );
  }

  try {
    const { searchParams } = new URL(request.url);
    const taskContext = searchParams.get("taskContext");
    const limit = searchParams.get("limit");
    const minSessions = searchParams.get("minSessions");
    const modelsParam = searchParams.get("models");
    const data = await getChronosRecommendations({
      ...(taskContext !== null ? { taskContext } : {}),
      ...(limit !== null ? { limit } : {}),
      ...(minSessions !== null ? { minSessions } : {}),
    });
    const payload = {
      ...data,
      autoRouteEnabled: isChronosAutoRouteEnabled(),
    };
    if (modelsParam !== null) {
      const parsedModels = modelsParam.split(",").map((m) => m.trim()).filter(Boolean);
      payload.reorderedModels = await applyChronosComboWeights(parsedModels, {
        ...(taskContext !== null ? { taskContext } : {}),
        ...(minSessions !== null ? { minSessions } : {}),
      });
    }
    return jsonResponse(payload, 200);
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    return jsonResponse(
      { error: status < 500 ? err.message : "Failed to compute flight recorder recommendations" },
      status
    );
  }
}
