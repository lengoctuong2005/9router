import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { getComboById, getCombos } from "@/lib/localDb";
import { peekComboModelCircuit } from "open-sse/services/combo.js";
import { parseModel } from "open-sse/services/model.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getProviderCredentials } from "@/sse/services/auth.js";
import { pingModelByKind } from "@/app/api/models/test/ping";

const DEFAULT_CONCURRENCY = 4;

async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await fn(items[index], index);
      }
    })
  );
  return results;
}

function buildCapabilityStatus(caps, liveCaps, liveOk, testCapabilities) {
  const toolSupported = Boolean(caps?.tools);
  const visionSupported = Boolean(caps?.vision);
  if (liveCaps && typeof liveCaps === "object") {
    return {
      text: liveCaps.text ?? (liveOk ? "pass" : "fail"),
      toolCall: liveCaps.toolCall ?? (toolSupported ? (liveOk ? "supported_unprobed" : "fail") : "unsupported"),
      vision: liveCaps.vision ?? (visionSupported ? (liveOk ? "supported_unprobed" : "fail") : "unsupported"),
    };
  }
  if (testCapabilities && typeof liveOk === "boolean") {
    return {
      text: liveOk ? "pass" : "fail",
      toolCall: toolSupported ? (liveOk ? "supported_unprobed" : "fail") : "unsupported",
      vision: visionSupported ? (liveOk ? "supported_unprobed" : "fail") : "unsupported",
    };
  }
  return {
    text: "supported",
    toolCall: toolSupported ? "supported" : "unsupported",
    vision: visionSupported ? "supported" : "unsupported",
  };
}

function expandComboModels(rootCombo, comboByKey) {
  const expanded = [];
  const visited = new Set();
  if (rootCombo?.id) visited.add(rootCombo.id);
  if (rootCombo?.name) visited.add(rootCombo.name);

  function walk(entries) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      const modelKey = typeof entry === "string" ? entry : entry?.model;
      if (!modelKey || typeof modelKey !== "string") {
        expanded.push(entry);
        continue;
      }
      const nested = comboByKey.get(modelKey);
      if (nested) {
        const visitKey = nested.id || nested.name || modelKey;
        if (visited.has(visitKey)) continue;
        visited.add(visitKey);
        if (nested.id) visited.add(nested.id);
        if (nested.name) visited.add(nested.name);
        walk(nested.models);
        continue;
      }
      expanded.push(modelKey);
    }
  }

  walk(rootCombo?.models);
  return expanded;
}

export async function POST(request, { params }, deps = {}) {
  const authFn = deps.authorizeAdminRequest || authorizeAdminRequest;
  const authResult = await authFn(request, { requireWriteOrigin: true });
  if (!authResult.ok) return authResult.response;

  try {
    const resolvedParams = await params;
    const id = resolvedParams?.id;
    const readComboById = deps.getComboById || getComboById;
    const readCombos = deps.getCombos || getCombos;

    let allCombos = null;
    let combo = await readComboById(id);
    if (!combo && typeof readCombos === "function") {
      allCombos = await readCombos().catch(() => []);
      if (Array.isArray(allCombos)) {
        combo = allCombos.find((c) => c.id === id || c.name === id) || null;
      }
    }

    if (!combo) {
      return jsonResponse({ error: "Combo not found" }, 404);
    }

    if (!allCombos && typeof readCombos === "function") {
      allCombos = await readCombos().catch(() => []);
    }

    const comboByKey = new Map();
    if (Array.isArray(allCombos)) {
      for (const item of allCombos) {
        if (item?.id) comboByKey.set(item.id, item);
        if (item?.name) comboByKey.set(item.name, item);
      }
    }
    if (combo?.id) comboByKey.set(combo.id, combo);
    if (combo?.name) comboByKey.set(combo.name, combo);

    const body = await request.json().catch(() => ({}));
    const liveProbe = Boolean(body?.liveProbe);
    const testCapabilities = Boolean(body?.testCapabilities);
    const concurrency = Number(deps.concurrency) > 0 ? Number(deps.concurrency) : DEFAULT_CONCURRENCY;

    const peekCircuit = deps.peekComboModelCircuit || peekComboModelCircuit;
    const getCreds = deps.getProviderCredentials || getProviderCredentials;
    const getCaps = deps.getCapabilitiesForModel || getCapabilitiesForModel;
    const customProbe = typeof deps.probeModel === "function" ? deps.probeModel : null;
    const pingProbe = deps.pingModelByKind || pingModelByKind;

    const entries = expandComboModels(combo, comboByKey);

    const models = await mapWithConcurrency(entries, concurrency, async (entry) => {
      const modelKey = typeof entry === "string" ? entry : entry?.model;
      if (!modelKey || typeof modelKey !== "string") {
        return {
          model: null,
          provider: null,
          healthy: false,
          status: "invalid",
          hasCredentials: false,
          circuit: { skip: false, state: "closed", halfOpen: false },
          capabilities: { text: "unavailable", toolCall: "unavailable", vision: "unavailable" },
          latencyMs: null,
          error: "Invalid combo model entry",
        };
      }

      const parsed = parseModel(modelKey);
      const provider = parsed.provider || null;
      const modelId = parsed.model || modelKey;
      const circuit = peekCircuit(modelKey);
      const caps = provider ? getCaps(provider, modelId) : null;

      let creds = null;
      let credError = null;
      if (provider) {
        try {
          creds = await getCreds(provider, null, modelId, { readOnly: true });
        } catch (err) {
          credError = err?.message || "Failed to inspect credentials";
        }
      }
      const hasCredentials = Boolean(creds);

      if (!hasCredentials) {
        return {
          model: modelKey,
          provider,
          healthy: false,
          status: "unavailable",
          hasCredentials: false,
          circuit,
          capabilities: buildCapabilityStatus(caps, null, false, testCapabilities),
          latencyMs: null,
          error: credError || "Missing active credentials",
        };
      }

      if (circuit?.skip) {
        return {
          model: modelKey,
          provider,
          healthy: false,
          status: circuit.state === "probing" ? "probing" : "circuit_open",
          hasCredentials: true,
          circuit,
          capabilities: buildCapabilityStatus(caps, null, false, testCapabilities),
          latencyMs: null,
          error: `Circuit ${circuit.state}`,
        };
      }

      if (!liveProbe) {
        return {
          model: modelKey,
          provider,
          healthy: true,
          status: circuit?.halfOpen ? "half_open" : "healthy",
          hasCredentials: true,
          circuit,
          capabilities: buildCapabilityStatus(caps, null, null, false),
          latencyMs: null,
          error: null,
        };
      }

      const startedAt = Date.now();
      try {
        const probeRes = customProbe
          ? await customProbe(modelKey, "chat", { provider, model: modelId, testCapabilities })
          : await pingProbe(modelKey, "chat");
        const latencyMs = Number.isFinite(probeRes?.latencyMs) ? probeRes.latencyMs : Date.now() - startedAt;
        const ok = Boolean(probeRes?.ok);
        return {
          model: modelKey,
          provider,
          healthy: ok,
          status: ok ? "healthy" : "unhealthy",
          hasCredentials: true,
          circuit,
          capabilities: buildCapabilityStatus(caps, probeRes?.capabilities, ok, testCapabilities),
          latencyMs,
          error: ok ? null : probeRes?.error || "Probe failed",
        };
      } catch (err) {
        return {
          model: modelKey,
          provider,
          healthy: false,
          status: "unhealthy",
          hasCredentials: true,
          circuit,
          capabilities: buildCapabilityStatus(caps, null, false, testCapabilities),
          latencyMs: Date.now() - startedAt,
          error: err?.message || "Probe failed",
        };
      }
    });

    const healthyCount = models.filter((m) => m.healthy).length;
    return jsonResponse({
      comboId: combo.id,
      comboName: combo.name,
      liveProbe,
      testCapabilities,
      healthyCount,
      totalCount: models.length,
      models,
    });
  } catch (err) {
    return jsonResponse({ error: err?.message || "Failed to probe combo" }, 500);
  }
}
