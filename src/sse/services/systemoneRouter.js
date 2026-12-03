import { getModelInfo } from "../services/model.js";
import { getProviderCredentials } from "../services/auth.js";
import { checkAndRefreshToken } from "../services/tokenRefresh.js";
import {
  acquireAccountSlot,
  checkCircuitState,
  getAccountConcurrencySnapshot,
  recordCircuitFailure,
  recordCircuitSuccess,
  releaseCircuitProbe,
  resolveAccountConcurrencyLimit,
} from "./accountConcurrency.js";
import { handleSystemoneCore } from "open-sse/handlers/systemoneCore.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { redactSecrets } from "@/lib/knowledge/knowledgeBroker.js";
import { getProviderAlias, resolveProviderId } from "@/shared/constants/providers";
import { getPricingForModel } from "@/lib/db/repos/pricingRepo.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { calculateCostFromTokens } from "open-sse/providers/pricing.js";
import {
  hasAnyBudgetCap,
  estimateWorstCaseCostUsd,
  reserveBudgetSlot,
  reconcileBudgetSlot,
} from "@/lib/budget/atomicBudget.js";
import {
  DEFAULT_SYSTEMONE_ROUTER_MODEL,
  DEFAULT_SYSTEMONE_TIMEOUT_MS,
  extractPromptState,
  buildChoiceCriteria,
  parseSystemOneRouteAnswer,
} from "open-sse/services/systemoneRouter.js";
import {
  classifyTaskGravity,
  detectSideChannelDownshift,
  selectGearboxModels,
} from "open-sse/services/gearbox.js";

const strictModel = (id) => getModelInfo(id, { strictProvider: true });
/**
 * Dispatch an in-process System One decision evaluation for a combo request.
 * Resolves the configured router model's provider and credentials, sends the choice
 * query with a short timeout, and returns the parsed routing decision.
 *
 * Never throws: on missing credentials, timeout, or upstream failure, returns null
 * so combo dispatch fails open to standard model ordering.
 *
 * @param {object} opts
 * @param {object} opts.body - Client request body
 * @param {string[]} opts.models - Combo model candidate array
 * @param {string} [opts.routerModel] - System One router model (defaults to oc/jev-1.13-free)
 * @param {object} [opts.log] - Logger
 * @param {number} [opts.timeoutMs=DEFAULT_SYSTEMONE_TIMEOUT_MS] - Hard ceiling for router evaluation
 * @returns {Promise<{ choice: string, confidence: number|null, probabilities: Record<string, number>|null } | null>}
 */
export async function resolveSmartChoice({
  body,
  models,
  routerModel = DEFAULT_SYSTEMONE_ROUTER_MODEL,
  log,
  timeoutMs = DEFAULT_SYSTEMONE_TIMEOUT_MS,
  headers,
  sessionId,
  gearMarker = null,
  settings = null,
  apiKey = null,
}) {
  if (!Array.isArray(models) || models.length <= 1) return null;

  const downshift = detectSideChannelDownshift(body, headers);
  const gravity = downshift.downshifted ? null : classifyTaskGravity({ body, headers, modelMarker: gearMarker, sessionId });
  if (downshift.downshifted || gravity?.level === "L0") {
    return {
      choice: selectGearboxModels({ models, level: "L1" })[0],
      confidence: 0.95,
      probabilities: null,
      gearboxLevel: "L0",
      downshifted: true,
    };
  }
  if (gravity?.role && gravity.reason?.startsWith("header:x-9r-phase=")) {
    return {
      choice: selectGearboxModels({
        models,
        level: gravity.level,
        preferDownshift: gravity.downshifted,
      })[0],
      confidence: 0.9,
      probabilities: null,
      gearboxLevel: gravity.level,
      phaseRole: gravity.role,
      downshifted: gravity.downshifted,
    };
  }

  const targetModel = (typeof routerModel === "string" && routerModel.trim())
    ? routerModel.trim()
    : DEFAULT_SYSTEMONE_ROUTER_MODEL;

  const state = extractPromptState(body);
  if (!state) {
    log?.debug?.("COMBO", "smart-router: empty prompt state, skipping classification");
    return null;
  }

  const criteria = buildChoiceCriteria(models);
  if (Object.keys(criteria).length === 0) return null;

  try {
    const modelInfo = await getModelInfo(targetModel);
    if (!modelInfo?.provider) {
      log?.warn?.("COMBO", `smart-router: unrecognized router model "${targetModel}"`);
      return null;
    }

    const { provider, model } = modelInfo;
    const credentials = await getProviderCredentials(provider, new Set(), model);
    if (!credentials || credentials.allRateLimited) {
      log?.warn?.("COMBO", `smart-router: no credentials available for router provider "${provider}"`);
      return null;
    }

    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);
    const systemoneBody = {
      model,
      state,
      questions: {
        route: {
          type: "choice",
          instructions: "Which of these configured models is the most appropriate for this request?",
          criteria,
        },
      },
    };

    let routerReservationId = null;
    let routerPricing = null;
    if (hasAnyBudgetCap(settings || {}, headers)) {
      routerPricing = await getPricingForModel(provider, model);
      const routerCaps = getCapabilitiesForModel(provider, model);
      const bound = estimateWorstCaseCostUsd({
        provider,
        model,
        body: systemoneBody,
        pricing: routerPricing,
        capabilities: routerCaps,
        settings: settings || {},
      });
      if (!bound.ok) {
        log?.warn?.("COMBO", `smart-router: skipping under budget cap (${bound.reason})`);
        return null;
      }
      const reservation = await reserveBudgetSlot({
        settings: settings || {},
        apiKey,
        sessionId,
        headers,
        estimatedCostUsd: bound.estimatedCostUsd,
      });
      if (!reservation?.allowed || !reservation.reservationId) {
        log?.warn?.("COMBO", "smart-router: budget reservation denied, skipping router call");
        return null;
      }
      routerReservationId = reservation.reservationId;
    }

    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error(`System One router timed out after ${timeoutMs}ms`)), timeoutMs);
    });

    const corePromise = handleSystemoneCore({
      body: systemoneBody,
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      onRequestSuccess: () => {},
    });

    let result;
    try {
      result = await Promise.race([corePromise, timeoutPromise]);
    } catch (err) {
      if (routerReservationId) {
        try {
          reconcileBudgetSlot(routerReservationId, 0, { recordSpend: false });
          routerReservationId = null;
        } catch {}
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }

    if (!result?.success || !result.response) {
      if (routerReservationId) {
        try {
          reconcileBudgetSlot(routerReservationId, 0, { recordSpend: false });
        } catch {}
      }
      log?.warn?.("COMBO", `smart-router: evaluation failed (${result?.status || "error"})`);
      return null;
    }

    let json = null;
    let settledRouter = false;
    try {
      json = await result.response.json();
      if (routerReservationId && json?.usage && routerPricing) {
        const u = json.usage;
        const tokens = {
          prompt_tokens: u.prompt_tokens ?? u.input_tokens ?? 0,
          completion_tokens: u.completion_tokens ?? u.output_tokens ?? 0,
          cached_tokens: u.cached_tokens ?? u.cache_read_input_tokens ?? 0,
          reasoning_tokens: u.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens ?? 0,
        };
        reconcileBudgetSlot(routerReservationId, calculateCostFromTokens(tokens, routerPricing), { recordSpend: true });
        settledRouter = true;
      }
    } finally {
      if (routerReservationId && !settledRouter) {
        try {
          reconcileBudgetSlot(routerReservationId, 0, { recordSpend: false });
        } catch {}
      }
    }
    const route = parseSystemOneRouteAnswer(json);
    if (!route || !route.choice) {
      log?.warn?.("COMBO", "smart-router: response missing valid route choice");
      return null;
    }

    return route;
  } catch (err) {
    log?.warn?.("COMBO", `smart-router: evaluation aborted (${err?.message || String(err)})`);
    return null;
  }
}

const ARENA_MIN_MODELS = 2;
const ARENA_MAX_MODELS = 4;
const ARENA_MIN_TIMEOUT_MS = 500;
const ARENA_MAX_TIMEOUT_MS = 30000;
const ARENA_DEFAULT_TIMEOUT_MS = 10000;
const ARENA_MIN_MAX_TOKENS = 16;
const ARENA_MAX_MAX_TOKENS = 1024;
const ARENA_DEFAULT_MAX_TOKENS = 256;
const ARENA_MAX_PROMPT_CHARS = 2000;
const ARENA_MAX_OUTPUT_CHARS = 4096;

function clampArenaInt(raw, min, max, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function parseAllowlistList(env) {
  const raw = env?.CHRONOS_ARENA_ALLOWLIST;
  if (typeof raw !== "string" || !raw.trim()) return [];
  return [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
}

function parseAllowlistEnv(env) {
  const items = parseAllowlistList(env);
  return items.length > 0 ? new Set(items) : null;
}

function toCanonicalModelId(provider, model) {
  const canonicalProvider = resolveProviderId(provider) || provider;
  return `${canonicalProvider}/${model}`;
}

function isModelDisabledInMap(disabledMap, provider, model) {
  if (!disabledMap || typeof disabledMap !== "object") return false;
  const providerAlias = getProviderAlias(provider) || provider;
  const canonicalProvider = resolveProviderId(provider) || provider;
  for (const key of new Set([providerAlias, provider, canonicalProvider])) {
    const list = disabledMap[key];
    if (Array.isArray(list) && list.includes(model)) return true;
  }
  return false;
}

export async function assessArenaReadiness({
  resolveModel = strictModel,
  getCredentials = getProviderCredentials,
  getDisabled = getDisabledModels,
  env = process.env,
} = {}) {
  const endpoint = "/api/flight-recorder/arena";
  if (String(env?.CHRONOS_ENABLED || "").trim() !== "1") {
    return {
      ok: false,
      available: false,
      endpoint,
      code: "CHRONOS_DISABLED",
      reason: "Chronos is disabled (CHRONOS_ENABLED=1 required)",
      verification: "configured_only",
      providers: [],
      readyCount: 0,
      distinctReadyModels: [],
      models: [],
    };
  }

  const providers = parseAllowlistList(env);
  if (providers.length === 0) {
    return {
      ok: true,
      available: false,
      endpoint,
      code: "ALLOWLIST_EMPTY",
      reason: "CHRONOS_ARENA_ALLOWLIST is not configured",
      verification: "configured_only",
      providers: [],
      readyCount: 0,
      distinctReadyModels: [],
      models: [],
    };
  }

  let disabledMap = {};
  try {
    disabledMap = (await getDisabled()) || {};
  } catch {
    disabledMap = {};
  }

  const snapshot = getAccountConcurrencySnapshot();
  const openCircuitKeys = new Set(
    (snapshot?.openCircuits || [])
      .filter((entry) => entry?.state === "open" && entry?.key)
      .map((entry) => entry.key)
  );

  const seenCanonical = new Map();
  const distinctReadyModels = [];
  const models = [];

  for (const modelStr of providers) {
    let modelInfo = null;
    try {
      modelInfo = typeof resolveModel === "function" ? await resolveModel(modelStr) : null;
    } catch {
      modelInfo = null;
    }

    if (!modelInfo?.provider || !modelInfo?.model) {
      models.push({
        id: modelStr,
        canonicalId: null,
        provider: null,
        model: null,
        ready: false,
        configured: false,
        verified: false,
        reasonCode: "MODEL_UNAVAILABLE",
        reason: "Model is not a configured single provider model",
      });
      continue;
    }

    const canonicalId = toCanonicalModelId(modelInfo.provider, modelInfo.model);
    if (seenCanonical.has(canonicalId)) {
      models.push({
        id: modelStr,
        canonicalId,
        provider: modelInfo.provider,
        model: modelInfo.model,
        ready: false,
        configured: false,
        verified: false,
        reasonCode: "DUPLICATE_MODEL",
        reason: `Duplicate of ${seenCanonical.get(canonicalId)} (${canonicalId})`,
      });
      continue;
    }
    seenCanonical.set(canonicalId, modelStr);

    if (isModelDisabledInMap(disabledMap, modelInfo.provider, modelInfo.model)) {
      models.push({
        id: modelStr,
        canonicalId,
        provider: modelInfo.provider,
        model: modelInfo.model,
        ready: false,
        configured: false,
        verified: false,
        reasonCode: "MODEL_DISABLED",
        reason: `Model is disabled for provider ${getProviderAlias(modelInfo.provider) || modelInfo.provider}`,
      });
      continue;
    }

    let credentials = null;
    try {
      credentials = typeof getCredentials === "function"
        ? await getCredentials(modelInfo.provider, new Set(), modelInfo.model, { readOnly: true })
        : null;
    } catch {
      credentials = null;
    }

    if (!credentials) {
      models.push({
        id: modelStr,
        canonicalId,
        provider: modelInfo.provider,
        model: modelInfo.model,
        ready: false,
        configured: false,
        verified: false,
        reasonCode: "NO_CREDENTIALS",
        reason: `No active credentials configured for ${modelInfo.provider}`,
      });
      continue;
    }

    if (credentials.allRateLimited) {
      models.push({
        id: modelStr,
        canonicalId,
        provider: modelInfo.provider,
        model: modelInfo.model,
        ready: false,
        configured: false,
        verified: false,
        reasonCode: "ALL_RATE_LIMITED",
        reason: `All credentials for ${modelInfo.provider} are rate-limited`,
      });
      continue;
    }

    const connectionId = credentials?.connectionId;
    const circuitKey = connectionId && connectionId !== "noauth"
      ? `${modelInfo.provider}:${connectionId}`
      : null;
    if (circuitKey && openCircuitKeys.has(circuitKey)) {
      models.push({
        id: modelStr,
        canonicalId,
        provider: modelInfo.provider,
        model: modelInfo.model,
        ready: false,
        configured: false,
        verified: false,
        reasonCode: "CIRCUIT_OPEN",
        reason: `Upstream circuit open for ${modelInfo.provider}`,
      });
      continue;
    }

    distinctReadyModels.push(canonicalId);
    models.push({
      id: modelStr,
      canonicalId,
      provider: modelInfo.provider,
      model: modelInfo.model,
      ready: true,
      configured: true,
      verified: false,
      reasonCode: null,
      reason: null,
    });
  }

  const readyCount = distinctReadyModels.length;
  const available = readyCount >= ARENA_MIN_MODELS;
  const reason = available
    ? null
    : providers.length < ARENA_MIN_MODELS
      ? "At least 2 distinct allowlisted models are required"
      : `Fewer than ${ARENA_MIN_MODELS} distinct ready models (${readyCount}/${ARENA_MIN_MODELS} required)`;

  return {
    ok: true,
    available,
    endpoint,
    code: available ? null : "INSUFFICIENT_READY_MODELS",
    reason,
    verification: "configured_only",
    providers,
    readyCount,
    distinctReadyModels,
    models,
  };
}

async function extractSafeTextFromResponse(response) {
  if (!response) return "";
  try {
    const cloned = typeof response.clone === "function" ? response.clone() : response;
    const contentType = String(cloned.headers?.get?.("content-type") || "").toLowerCase();
    if (contentType.includes("application/json")) {
      const data = await cloned.json();
      const content =
        data?.choices?.[0]?.message?.content ??
        data?.content?.[0]?.text ??
        data?.output_text ??
        "";
      return redactSecrets(String(content || "")).slice(0, ARENA_MAX_OUTPUT_CHARS);
    }
    const text = await cloned.text();
    return redactSecrets(String(text || "")).slice(0, ARENA_MAX_OUTPUT_CHARS);
  } catch {
    return "";
  }
}

export async function runSafeArenaComparison({
  prompt,
  models,
  timeoutMs,
  maxTokens,
  signal,
  consentEgress,
  dispatchModel,
  resolveModel = strictModel,
  getCredentials = getProviderCredentials,
  refreshToken = checkAndRefreshToken,
  getDisabled = getDisabledModels,
  env = process.env,
} = {}) {
  if (String(env?.CHRONOS_ENABLED || "").trim() !== "1") {
    return {
      ok: false,
      status: 503,
      unavailable: true,
      code: "CHRONOS_DISABLED",
      error: "Chronos is disabled (CHRONOS_ENABLED=1 required)",
    };
  }

  if (consentEgress !== true) {
    return {
      ok: false,
      status: 403,
      unavailable: true,
      code: "EGRESS_CONSENT_REQUIRED",
      error: "Explicit egress consent (consentEgress: true) is required",
    };
  }

  if (typeof prompt !== "string") {
    return {
      ok: false,
      status: 400,
      unavailable: false,
      code: "INVALID_PROMPT",
      error: "prompt must be a non-empty string",
    };
  }

  const sanitizedPrompt = redactSecrets(prompt.replace(/\0/g, "")).trim().slice(0, ARENA_MAX_PROMPT_CHARS);
  if (!sanitizedPrompt) {
    return {
      ok: false,
      status: 400,
      unavailable: false,
      code: "INVALID_PROMPT",
      error: "Sanitized prompt must be non-empty",
    };
  }

  if (!Array.isArray(models)) {
    return {
      ok: false,
      status: 400,
      unavailable: false,
      code: "INVALID_MODELS",
      error: "models must be an array of 2 to 4 model identifiers",
    };
  }

  const normalizedModels = [...new Set(models.map((m) => (typeof m === "string" ? m.trim() : "")).filter(Boolean))];
  if (normalizedModels.length < ARENA_MIN_MODELS || normalizedModels.length > ARENA_MAX_MODELS || normalizedModels.length !== models.length) {
    return {
      ok: false,
      status: 400,
      unavailable: false,
      code: "INVALID_MODELS",
      error: "models must contain 2 to 4 unique non-empty model identifiers",
    };
  }

  const envAllowlist = parseAllowlistEnv(env);
  if (!envAllowlist) {
    return {
      ok: false,
      status: 403,
      unavailable: true,
      code: "MODEL_NOT_ALLOWLISTED",
      error: "CHRONOS_ARENA_ALLOWLIST is required for arena comparisons",
    };
  }
  const disallowed = normalizedModels.find((m) => !envAllowlist.has(m));
  if (disallowed) {
    return {
      ok: false,
      status: 403,
      unavailable: true,
      code: "MODEL_NOT_ALLOWLISTED",
      error: `Model is not in arena allowlist: ${disallowed}`,
    };
  }

  const useCustomDispatcher = typeof dispatchModel === "function";
  const coreDispatcher = useCustomDispatcher ? dispatchModel : handleChatCore;
  if (typeof coreDispatcher !== "function" || typeof resolveModel !== "function") {
    return {
      ok: false,
      status: 503,
      unavailable: true,
      code: "ROUTING_UNAVAILABLE",
      error: "Safe routing interface is unavailable",
    };
  }

  let disabledMap = {};
  try {
    disabledMap = (await getDisabled()) || {};
  } catch {
    disabledMap = {};
  }

  const resolvedEntries = [];
  const seenCanonical = new Map();
  for (const modelStr of normalizedModels) {
    let modelInfo;
    try {
      modelInfo = await resolveModel(modelStr);
    } catch {
      modelInfo = null;
    }
    if (!modelInfo?.provider || !modelInfo?.model) {
      return {
        ok: false,
        status: 503,
        unavailable: true,
        code: "MODEL_UNAVAILABLE",
        error: `Model is not a configured single provider model: ${modelStr}`,
      };
    }
    const canonicalId = toCanonicalModelId(modelInfo.provider, modelInfo.model);
    if (seenCanonical.has(canonicalId)) {
      return {
        ok: false,
        status: 400,
        unavailable: false,
        code: "INVALID_MODELS",
        error: `Models must resolve to distinct targets: ${modelStr} duplicates ${seenCanonical.get(canonicalId)} (${canonicalId})`,
      };
    }
    seenCanonical.set(canonicalId, modelStr);

    if (isModelDisabledInMap(disabledMap, modelInfo.provider, modelInfo.model)) {
      return {
        ok: false,
        status: 403,
        unavailable: true,
        code: "MODEL_DISABLED",
        error: `Model is disabled: ${modelStr}`,
      };
    }
    let credentials = null;
    try {
      credentials = await getCredentials(modelInfo.provider, new Set(), modelInfo.model);
    } catch {
      credentials = null;
    }
    if (!credentials || credentials.allRateLimited) {
      return {
        ok: false,
        status: 503,
        unavailable: true,
        code: "ROUTING_UNAVAILABLE",
        error: credentials?.allRateLimited
          ? `All credentials rate-limited for model: ${modelStr}`
          : `No active credentials available for model: ${modelStr}`,
      };
    }
    resolvedEntries.push({ modelStr, canonicalId, modelInfo, credentials });
  }

  const boundedTimeoutMs = clampArenaInt(timeoutMs, ARENA_MIN_TIMEOUT_MS, ARENA_MAX_TIMEOUT_MS, ARENA_DEFAULT_TIMEOUT_MS);
  const boundedMaxTokens = clampArenaInt(maxTokens, ARENA_MIN_MAX_TOKENS, ARENA_MAX_MAX_TOKENS, ARENA_DEFAULT_MAX_TOKENS);

  if (signal?.aborted) {
    return {
      ok: false,
      status: 499,
      unavailable: false,
      cancelled: true,
      code: "CANCELLED",
      error: "Arena request cancelled",
    };
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort("client_cancelled");
  if (signal && typeof signal.addEventListener === "function") {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  let deadlineTimer = null;
  const deadlinePromise = new Promise((resolve) => {
    deadlineTimer = setTimeout(() => {
      controller.abort("deadline_exceeded");
      resolve({ aborted: true, reason: "deadline_exceeded" });
    }, boundedTimeoutMs);
  });

  const abortPromise = new Promise((resolve) => {
    controller.signal.addEventListener(
      "abort",
      () => resolve({ aborted: true, reason: String(controller.signal.reason || "cancelled") }),
      { once: true }
    );
  });

  try {
    const concurrencyLimit = resolveAccountConcurrencyLimit(
      env?.MAX_CONCURRENT_PER_ACCOUNT !== undefined
        ? { maxConcurrentPerAccount: env.MAX_CONCURRENT_PER_ACCOUNT }
        : null
    );
    const tasks = resolvedEntries.map(async ({ modelStr, modelInfo, credentials }) => {
      const startedAt = Date.now();
      const connectionId = credentials?.connectionId;
      const circuitKey = connectionId && connectionId !== "noauth"
        ? `${modelInfo.provider}:${connectionId}`
        : null;
      const circuit = checkCircuitState(circuitKey);
      if (circuit.open) {
        return {
          model: modelStr,
          ok: false,
          cancelled: false,
          status: 503,
          error: "Upstream circuit temporarily open",
          latencyMs: Date.now() - startedAt,
          output: "",
        };
      }

      const accountSlot = acquireAccountSlot(connectionId, concurrencyLimit);
      if (!accountSlot.acquired) {
        if (circuit.halfOpen) releaseCircuitProbe(circuitKey);
        return {
          model: modelStr,
          ok: false,
          cancelled: false,
          status: 429,
          error: "Account concurrency limit reached",
          latencyMs: Date.now() - startedAt,
          output: "",
        };
      }

      let circuitSettled = false;
      try {
        const refreshPromise = typeof refreshToken === "function"
          ? Promise.resolve(refreshToken(modelInfo.provider, credentials, { signal: controller.signal }))
          : Promise.resolve(credentials);
        const refreshRace = await Promise.race([refreshPromise, deadlinePromise, abortPromise]);
        if (refreshRace?.aborted || controller.signal.aborted) {
          return {
            model: modelStr,
            ok: false,
            cancelled: true,
            reason: refreshRace?.reason || String(controller.signal.reason || "cancelled"),
            latencyMs: Date.now() - startedAt,
            output: "",
          };
        }
        const refreshed = refreshRace;

        const callPromise = useCustomDispatcher
          ? coreDispatcher({
              model: modelStr,
              modelInfo,
              prompt: sanitizedPrompt,
              maxTokens: boundedMaxTokens,
              signal: controller.signal,
            })
          : coreDispatcher({
              body: {
                model: `${modelInfo.provider}/${modelInfo.model}`,
                messages: [{ role: "user", content: sanitizedPrompt }],
                stream: false,
                max_tokens: boundedMaxTokens,
              },
              modelInfo,
              credentials: refreshed,
              signal: controller.signal,
              onRequestSuccess: () => {},
            });

        const raceResult = await Promise.race([callPromise, deadlinePromise, abortPromise]);
        const latencyMs = Date.now() - startedAt;

        if (raceResult?.aborted) {
          return {
            model: modelStr,
            ok: false,
            cancelled: true,
            reason: raceResult.reason,
            latencyMs,
            output: "",
          };
        }

        if (!raceResult?.success) {
          const status = raceResult?.status || 502;
          if (status >= 500) {
            recordCircuitFailure(circuitKey);
            circuitSettled = true;
          }
          return {
            model: modelStr,
            ok: false,
            cancelled: false,
            status,
            error: redactSecrets(String(raceResult?.error || "Upstream dispatch failed")).slice(0, 300),
            latencyMs,
            output: "",
          };
        }

        recordCircuitSuccess(circuitKey);
        circuitSettled = true;
        const output = typeof raceResult.output === "string"
          ? redactSecrets(raceResult.output).slice(0, ARENA_MAX_OUTPUT_CHARS)
          : await extractSafeTextFromResponse(raceResult.response);

        return {
          model: modelStr,
          ok: true,
          cancelled: false,
          status: 200,
          latencyMs,
          output,
        };
      } catch (err) {
        if (!controller.signal.aborted) {
          recordCircuitFailure(circuitKey);
          circuitSettled = true;
        }
        return {
          model: modelStr,
          ok: false,
          cancelled: controller.signal.aborted,
          status: 500,
          error: redactSecrets(String(err?.message || err || "Arena dispatch error")).slice(0, 300),
          latencyMs: Date.now() - startedAt,
          output: "",
        };
      } finally {
        if (!circuitSettled && circuit.halfOpen) releaseCircuitProbe(circuitKey);
        accountSlot.release();
      }
    });

    const results = await Promise.all(tasks);
    return {
      ok: true,
      status: 200,
      cancelled: controller.signal.aborted,
      timeoutMs: boundedTimeoutMs,
      maxTokens: boundedMaxTokens,
      results,
    };
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (signal && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
