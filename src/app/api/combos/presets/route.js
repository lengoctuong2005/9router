import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  getCombos,
  createCombo,
  getProviderConnections,
  getSettings,
  updateSettings,
} from "@/lib/localDb";
import { buildPresetItems, PRESET_SOURCES } from "@/lib/comboPresets";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = ["COMBOS_ADMIN_ORIGIN", "ADMIN_ORIGIN"];

async function fetchCursorLiveModels() {
  try {
    const connections = await getProviderConnections();
    const conn = (connections || []).find(
      (c) => c.provider === "cursor" && c.isActive !== false
    );
    if (!conn) return null;
    const result = await resolveCursorModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    }, { log: console });
    return result?.models?.length ? result.models : null;
  } catch (error) {
    console.log("combo presets: cursor live catalog failed", error?.message || error);
    return null;
  }
}

async function resolvePresetItems(source) {
  const combos = await getCombos();
  const existingNames = (combos || []).map((c) => c.name);
  const liveModels = source === "cursor" ? await fetchCursorLiveModels() : null;
  return buildPresetItems(source, {
    liveModels: liveModels || undefined,
    existingNames,
  });
}

function parseSource(value) {
  if (!value || !PRESET_SOURCES.has(value)) return null;
  return value;
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const { searchParams } = new URL(request.url, "http://127.0.0.1");
    const source = parseSource(searchParams.get("source"));
    if (!source) {
      return jsonResponse(
        { error: "source must be 'cursor', 'claude', or 'gen-next'" },
        400
      );
    }

    const items = await resolvePresetItems(source);
    return jsonResponse({
      source,
      items,
      toCreate: items.filter((i) => !i.exists).length,
      toSkip: items.filter((i) => i.exists).length,
    });
  } catch {
    return jsonResponse({ error: "Failed to preview combo presets" }, 500);
  }
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  const mediaType = (request.headers?.get?.("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (mediaType !== "application/json") {
    return jsonResponse({ error: "Unsupported Content-Type" }, 415);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  try {
    const source = parseSource(body.source);
    if (!source) {
      return jsonResponse(
        { error: "source must be 'cursor', 'claude', or 'gen-next'" },
        400
      );
    }

    const items = await resolvePresetItems(source);
    const created = [];
    const skipped = [];
    const strategyUpdates = {};

    for (const item of items) {
      if (item.exists) {
        skipped.push(item.name);
        continue;
      }
      const combo = await createCombo({ name: item.name, models: item.models });
      created.push(combo);
      const strategyPatch = {};
      if (typeof item.strategy === "string" && item.strategy.trim()) {
        strategyPatch.fallbackStrategy = item.strategy.trim();
      }
      if (typeof item.judgeModel === "string" && item.judgeModel.trim()) {
        strategyPatch.judgeModel = item.judgeModel.trim();
      }
      if (typeof item.gearboxAuto === "boolean") {
        strategyPatch.gearboxAuto = item.gearboxAuto;
      }
      if (typeof item.banditRouting === "boolean") {
        strategyPatch.banditRouting = item.banditRouting;
      }
      if (Object.keys(strategyPatch).length > 0) {
        const comboKey = combo?.name || item.name;
        strategyUpdates[comboKey] = strategyPatch;
      }
    }

    if (Object.keys(strategyUpdates).length > 0) {
      const currentSettings = await getSettings();
      const existingStrategies =
        currentSettings?.comboStrategies &&
        typeof currentSettings.comboStrategies === "object" &&
        !Array.isArray(currentSettings.comboStrategies)
          ? currentSettings.comboStrategies
          : {};
      const nextComboStrategies = { ...existingStrategies };
      for (const [comboName, patch] of Object.entries(strategyUpdates)) {
        const prev =
          existingStrategies[comboName] &&
          typeof existingStrategies[comboName] === "object" &&
          !Array.isArray(existingStrategies[comboName])
            ? existingStrategies[comboName]
            : {};
        nextComboStrategies[comboName] = { ...prev, ...patch };
      }
      await updateSettings({ comboStrategies: nextComboStrategies });
    }

    return jsonResponse({
      source,
      created,
      skipped,
      createdCount: created.length,
      skippedCount: skipped.length,
    });
  } catch {
    return jsonResponse({ error: "Failed to create combo presets" }, 500);
  }
}
