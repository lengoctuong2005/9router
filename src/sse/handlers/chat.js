import "open-sse/index.js";
import crypto from "crypto";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import {
  handleAntigravityQuotaError,
  clearAntigravityStrikes,
  getAntigravityQuotaCache,
  getAntigravityModelQuota,
} from "../services/antigravityQuota.js";
import {
  isDetailFreeAntigravity429,
  fingerprintAntigravityRequestBody,
  fingerprintAntigravityFamilyBody,
  getActiveAntigravityRefusal,
  rememberAntigravityContentRefusal,
  buildAntigravityRefusalReplayResponse,
} from "open-sse/services/antigravity429Guard.js";
import { getSettings } from "@/lib/localDb";
import { getAdapter } from "@/lib/db/driver.js";
import {
  reserveBudgetSlot,
  renewBudgetReservation,
  reconcileBudgetSlot,
  checkRunawayGuard,
  rollbackRunawayGuardSample,
  parseSessionBudgetHeader,
  hasAnyBudgetCap,
  estimateWorstCaseCostUsd,
} from "@/lib/budget/atomicBudget.js";
import { getPricingForModel } from "@/lib/db/repos/pricingRepo.js";
import { calculateCostFromTokens } from "open-sse/providers/pricing.js";
import { canonicalizeUsage } from "open-sse/utils/usageTracking.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getCombos } from "@/lib/db/index.js";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, handleFusionAgenticChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import {
  augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy,
  createCapabilityRanker, CAPABILITY_TIER,
} from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity, createChronosTraceContext, extractClientSessionId } from "open-sse/utils/sessionManager.js";
import { extractTextFromSSELine } from "open-sse/services/emptyFailover.js";
import { pushRingTokens, estimateTokens, computeThrashIndex } from "open-sse/services/runtimeSteering.js";
import {
  getRuntimeDriftOverride,
  probeModelCapabilityDrift,
  hydrateDriftOverridesFromDb,
  persistDriftOverride,
  shouldPenalizeModelForRequest,
} from "@/lib/modelCatalog/driftProbe.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { parseModelMarkers } from "open-sse/utils/modelMarkers.js";
import { normalizeClaudeCodePayload } from "open-sse/services/claudeAntigravityWrapper.js";
import { getKeyAccessContext, enforceKeyAccess, filterAdapterModels } from "../services/keyAccess.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import { applyChronosComboWeights } from "@/lib/agents/agentBoard.js";
import { syncDejaVuHintsToRtk } from "@/lib/knowledge/dejaVuHint.js";
import { getQuarantineState, recordProviderAuthOutcome } from "@/lib/providers/healthHeatmap.js";
import { raiseRemoteAlert } from "@/lib/agents/orchestrator.js";
import { parkSessionOnQuotaWall } from "@/shared/services/quotaAutoPark";
import {
  acquireAccountSlot,
  attachSlotToResponse,
  checkCircuitState,
  getEffectiveAccountLimit,
  recordAccountLatencyOutcome,
  recordCircuitFailure,
  recordCircuitSuccess,
  releaseCircuitProbe,
  resolveAccountConcurrencyLimit,
  resolveAccountSlotWaitMs,
  waitForAccountSlot,
} from "../services/accountConcurrency.js";
import { detectClientTool } from "open-sse/utils/clientDetector.js";
import { CLAUDE_COMPACT_HEADER, CLAUDE_COMPACT_TRIGGERS, isValidClaudeCompactModel } from "@/shared/constants/cliTools.js";

let cachedDbAdapter = null;
let runtimeDbHydratePromise = null;

function ensureRuntimeDbHydrated() {
  if (runtimeDbHydratePromise) return runtimeDbHydratePromise;
  try {
    runtimeDbHydratePromise = Promise.resolve(getAdapter())
      .then((db) => {
        cachedDbAdapter = db || null;
        if (!db) {
          runtimeDbHydratePromise = null;
          return null;
        }
        try {
          hydrateDriftOverridesFromDb(db);
        } catch {}
        return cachedDbAdapter;
      })
      .catch(() => {
        runtimeDbHydratePromise = null;
        return null;
      });
  } catch {
    runtimeDbHydratePromise = null;
    return Promise.resolve(null);
  }
  return runtimeDbHydratePromise;
}

const requestTimings = new WeakMap();

function formatServerTimingHeader(timing) {
  if (!timing) return "";
  const metrics = [
    ["ingress", timing.ingressMs],
    ["account", timing.accountMs],
    ["budget", timing.budgetMs],
    ["oauth", timing.oauthMs],
    ["core", timing.coreMs],
    ["total", timing.totalMs],
  ];
  const entries = [];
  for (const [name, dur] of metrics) {
    if (typeof dur === "number" && Number.isFinite(dur) && dur >= 0) {
      entries.push(`${name};dur=${dur.toFixed(1)}`);
    }
  }
  return entries.join(", ");
}

function attachServerTimingHeader(response, timing) {
  if (!response || !timing) return response;
  timing.totalMs = performance.now() - timing.t0;
  const value = formatServerTimingHeader(timing);
  if (!value) return response;
  const headers = new Headers(response.headers);
  const existing = headers.get("Server-Timing");
  headers.set("Server-Timing", existing ? `${existing}, ${value}` : value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

let dejaVuHintsSynced = false;
function ensureDejaVuHintsSynced() {
  if (dejaVuHintsSynced) return;
  dejaVuHintsSynced = true;
  try {
    syncDejaVuHintsToRtk();
  } catch {}
}

function extractUsageFromPayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  const u = payload.usage || payload.response?.usage || payload.message?.usage;
  if (u && typeof u === "object") {
    if (u.input_tokens !== undefined || u.output_tokens !== undefined) {
      return {
        prompt_tokens: u.input_tokens || 0,
        completion_tokens: u.output_tokens || 0,
        cached_tokens: u.cached_tokens ?? u.input_tokens_details?.cached_tokens,
        cache_read_input_tokens: u.cache_read_input_tokens,
        cache_creation_input_tokens: u.cache_creation_input_tokens,
        reasoning_tokens: u.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens,
      };
    }
    if (u.prompt_tokens !== undefined || u.completion_tokens !== undefined) {
      return {
        prompt_tokens: u.prompt_tokens || 0,
        completion_tokens: u.completion_tokens || 0,
        cached_tokens: u.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens,
        reasoning_tokens: u.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens,
      };
    }
  }
  const um = payload.usageMetadata || payload.response?.usageMetadata;
  if (um) {
    return {
      prompt_tokens: um.promptTokenCount || 0,
      completion_tokens: um.candidatesTokenCount || 0,
      cached_tokens: um.cachedContentTokenCount || 0,
      reasoning_tokens: um.thoughtsTokenCount || 0,
    };
  }
  return null;
}

function mergeUsageSnapshots(prev, next) {
  if (!next) return prev;
  if (!prev) return { ...next };
  const merged = { ...prev };
  for (const key of [
    "prompt_tokens",
    "completion_tokens",
    "cached_tokens",
    "cache_read_input_tokens",
    "cache_creation_input_tokens",
    "reasoning_tokens",
  ]) {
    if (next[key] !== undefined && next[key] !== null) {
      merged[key] = Math.max(Number(merged[key] || 0), Number(next[key] || 0));
    }
  }
  return merged;
}

function budgetDeniedResponse(status, message) {
  return errorResponse(status, message, { "x-9r-budget-denied": "1" });
}

async function attachBudgetSettlementToResponse(response, reservationId, pricing) {
  if (!reservationId || !response) return response;
  const ct = (response.headers?.get?.("content-type") || "").toLowerCase();
  if (ct.includes("text/event-stream") && response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let lineBuf = "";
    let lastUsage = null;
    let settled = false;
    const settleOnce = () => {
      if (settled) return;
      settled = true;
      if (!lastUsage) return;
      try {
        const normalized = canonicalizeUsage(lastUsage) || lastUsage;
        const actualCost = calculateCostFromTokens(normalized, pricing);
        reconcileBudgetSlot(reservationId, actualCost, { recordSpend: true });
      } catch (e) {
        log.warn("BUDGET", `Budget settlement failed; retaining hold ${reservationId}: ${e.message}`);
      }
    };
    const scanText = (text) => {
      lineBuf += text;
      const lines = lineBuf.split("\n");
      lineBuf = lines.pop() || "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        try {
          const parsed = JSON.parse(raw);
          const u = extractUsageFromPayload(parsed);
          if (u) lastUsage = mergeUsageSnapshots(lastUsage, u);
        } catch {}
      }
    };
    const wrappedBody = new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            if (lineBuf) scanText("\n");
            settleOnce();
            controller.close();
            return;
          }
          scanText(decoder.decode(value, { stream: true }));
          controller.enqueue(value);
        } catch (err) {
          if (!settled) {
            settled = true;
            if (lastUsage) {
              try {
                const normalized = canonicalizeUsage(lastUsage) || lastUsage;
                const actualCost = calculateCostFromTokens(normalized, pricing);
                reconcileBudgetSlot(reservationId, actualCost, { recordSpend: true });
              } catch {
                try { reconcileBudgetSlot(reservationId, 0, { recordSpend: false }); } catch {}
              }
            } else {
              try { reconcileBudgetSlot(reservationId, 0, { recordSpend: false }); } catch {}
            }
          }
          controller.error(err);
        }
      },
      async cancel(reason) {
        if (!settled) {
          settled = true;
          if (lastUsage) {
            try {
              const normalized = canonicalizeUsage(lastUsage) || lastUsage;
              const actualCost = calculateCostFromTokens(normalized, pricing);
              reconcileBudgetSlot(reservationId, actualCost, { recordSpend: true });
            } catch {}
          }
        }
        await reader.cancel(reason);
      },
    }, { highWaterMark: 0 });
    return new Response(wrappedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  if (typeof response.clone === "function") {
    try {
      const data = await response.clone().json();
      const usage = extractUsageFromPayload(data);
      if (usage) {
        const normalized = canonicalizeUsage(usage) || usage;
        const actualCost = calculateCostFromTokens(normalized, pricing);
        reconcileBudgetSlot(reservationId, actualCost, { recordSpend: true });
      }
    } catch (e) {
      log.warn("BUDGET", `Budget settlement failed or unresolved; retaining hold ${reservationId}: ${e.message}`);
    }
  }
  return response;
}

function getClaudeCompactModel({ headers, endpoint }, body) {
  const model = headers?.[CLAUDE_COMPACT_HEADER];
  if (!model || !isValidClaudeCompactModel(model)) return null;
  if (!/^\/(?:api\/)?v1\/(?:v1\/)?messages\/?$/.test(endpoint)) return null;
  if (detectClientTool(headers, body) !== "claude") return null;
  if (!CLAUDE_COMPACT_TRIGGERS.includes(headers["x-claude-code-compaction"])) return null;
  const requestClass = headers["x-claude-code-request-class"];
  if (requestClass && requestClass !== "compaction") return null;
  return model.trim();
}

function computeSessionStickyKey(request, body, apiKey) {
  const h = request?.headers;
  const explicit = h?.get?.("x-9r-session-id")
    || h?.get?.("x-session-id")
    || h?.get?.("x-claude-session-id")
    || h?.get?.("x-claude-code-session-id")
    || h?.get?.("x-conversation-id");
  if (explicit && explicit.trim()) return explicit.trim().slice(0, 128);
  const msgs = Array.isArray(body?.messages) ? body.messages.slice(0, 2) : (Array.isArray(body?.input) ? body.input.slice(0, 2) : []);
  if (msgs.length === 0) return null;
  const scope = apiKey || h?.get?.("user-agent") || "local";
  return crypto.createHash("sha256").update(`${scope}:${JSON.stringify(msgs)}`).digest("hex").slice(0, 16);
}

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  if (!cachedDbAdapter) {
    try {
      await ensureRuntimeDbHydrated();
    } catch {}
  }
  const reqT0 = performance.now();
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  const timing = {
    t0: reqT0,
    ingressMs: null,
    accountMs: 0,
    budgetMs: 0,
    oauthMs: 0,
    coreMs: 0,
    totalMs: null,
  };
  requestTimings.set(clientRawRequest, timing);
  normalizeClaudeCodePayload(body, clientRawRequest?.headers);
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const requested = parseModelMarkers(body.model);
  const originalModel = requested.model;
  if (requested.contextMarker || requested.gearMarker || requested.smartMarker) body.model = originalModel;

  const compactModel = getClaudeCompactModel(clientRawRequest, body);
  // This per-client preference is private to the gateway, including on normal turns.
  if (clientRawRequest.headers?.[CLAUDE_COMPACT_HEADER] !== undefined) {
    const headers = { ...clientRawRequest.headers };
    delete headers[CLAUDE_COMPACT_HEADER];
    clientRawRequest = { ...clientRawRequest, headers };
    requestTimings.set(clientRawRequest, timing);
  }
  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;
  if (sessionId && clientRawRequest && !clientRawRequest.sessionId) {
    clientRawRequest.sessionId = sessionId;
  }
  const chronosTrace = createChronosTraceContext({ headers: clientRawRequest?.headers, body, sessionId });
  if (chronosTrace && clientRawRequest && !clientRawRequest.chronos) {
    clientRawRequest.chronos = chronosTrace;
  }

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!originalModel) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Both targets must be authorized before bypass, combo expansion or credential lookup.
  const keyAccess = await getKeyAccessContext(request);
  const keyAccessDenied = await enforceKeyAccess(keyAccess, originalModel);
  if (keyAccessDenied) return keyAccessDenied;

  const { model: modelStr, contextMarker, gearMarker, smartMarker } = compactModel
    ? parseModelMarkers(compactModel)
    : requested;
  if (modelStr !== originalModel) {
    const compactDenied = await enforceKeyAccess(keyAccess, modelStr);
    if (compactDenied) return compactDenied;
    body.model = modelStr;
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  let effectiveModelStr = modelStr;

  async function resolveGuardFallback(fallbackRaw, reasonLabel) {
    const fallbackCombo = typeof fallbackRaw === "string" ? fallbackRaw.trim() : "";
    if (fallbackCombo && effectiveModelStr === fallbackCombo) {
      log.debug("BUDGET", `${reasonLabel}, allowing direct fallback target "${fallbackCombo}"`);
      return null;
    }
    if (fallbackCombo) {
      const isValidFallback = fallbackCombo.includes("/") || Boolean(await getComboModels(fallbackCombo));
      if (!isValidFallback) {
        log.warn("BUDGET", `${reasonLabel}, invalid fallback "${fallbackCombo}", rejecting "${effectiveModelStr}"`);
        return budgetDeniedResponse(HTTP_STATUS.RATE_LIMITED, reasonLabel);
      }
      const fallbackDenied = await enforceKeyAccess(keyAccess, fallbackCombo);
      if (fallbackDenied) return fallbackDenied;
      log.warn("BUDGET", `${reasonLabel}, rerouting "${effectiveModelStr}" to "${fallbackCombo}"`);
      effectiveModelStr = fallbackCombo;
      body = { ...body, model: fallbackCombo };
      return null;
    }
    log.warn("BUDGET", `${reasonLabel}, rejecting "${effectiveModelStr}"`);
    return budgetDeniedResponse(HTTP_STATUS.RATE_LIMITED, reasonLabel);
  }

  const runaway = checkRunawayGuard({ settings, apiKey, sessionId, body });
  if (runaway.tripped) {
    const runawayReason = `Runaway kill-switch triggered (${runaway.reason})`;
    const blocked = await resolveGuardFallback(
      settings.runawayFallbackCombo || settings.dailyBudgetFallbackCombo,
      runawayReason
    );
    if (blocked) return blocked;
  }

  const reqHeaders = request?.headers || clientRawRequest?.headers;
  const hasBudgetCap = hasAnyBudgetCap(settings, reqHeaders);
  if (hasBudgetCap) {
    let preCheck;
    try {
      preCheck = await reserveBudgetSlot({
        settings,
        apiKey,
        sessionId,
        headers: reqHeaders,
        estimatedCostUsd: 0,
      });
    } catch (e) {
      log.warn("BUDGET", `Atomic budget check failed: ${e.message}`);
      return budgetDeniedResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, `Budget reservation failed: ${e.message}`);
    }
    if (!preCheck.allowed) {
      const budgetReason = `${preCheck.layer} budget limit exceeded ($${preCheck.spent.toFixed(4)} / $${preCheck.effectiveCap.toFixed(4)})`;
      const blocked = await resolveGuardFallback(settings.dailyBudgetFallbackCombo, budgetReason);
      if (blocked) return blocked;
    } else if (preCheck.reservationId) {
      try {
        reconcileBudgetSlot(preCheck.reservationId, 0, { recordSpend: false });
      } catch (e) {
        log.warn("BUDGET", `Failed to release budget pre-check: ${e.message}`);
      }
    }
  }

  const requiredCapabilities = detectRequiredCapabilities(body);

  const hasUserMsg = Array.isArray(body?.messages)
    ? body.messages.some((m) => m?.role === "user")
    : Array.isArray(body?.input) && body.input.some((m) => m?.role === "user");
  if (chronosTrace) {
    const uaLower = userAgent.toLowerCase();
    const isHookCapturedClient = uaLower.includes("claude-cli") || uaLower.includes("claude-code") || uaLower.includes("gemini-cli");
    const clientSource = isHookCapturedClient
      ? (uaLower.includes("claude") ? "claude" : (uaLower.includes("gemini") ? "gemini" : "cli"))
      : (uaLower.includes("hermes")
        ? "hermes"
        : (request?.headers?.get("x-title") || userAgent || "api").slice(0, 64));
    const rawSession = (extractClientSessionId(clientRawRequest?.headers, body) || "").replace(/^(?:claude|antigravity):/, "");
    const lookupSessionId = rawSession || (!isHookCapturedClient ? computeSessionStickyKey(request, body, apiKey) : "");
    const allowContentCapture = process.env.CHRONOS_CAPTURE_PROMPTS === "1";

    import("@/lib/prompts/promptVault.js")
      .then((m) => {
        let turnMeta = null;
        if (hasUserMsg && !isHookCapturedClient && allowContentCapture && lookupSessionId) {
          turnMeta = m.capturePromptFromChat?.({
            client: clientSource,
            sessionId: lookupSessionId,
            model: effectiveModelStr,
            body,
            traceId: chronosTrace?.traceId || null,
            causalParentId: chronosTrace?.causalParentId || null,
          });
        } else if (hasUserMsg && lookupSessionId) {
          turnMeta = m.findExistingPromptTurn?.({ sessionId: lookupSessionId, body });
        }
        m.recordChronosCorrelation?.({
          traceId: chronosTrace.traceId,
          sessionId: turnMeta?.sessionId || lookupSessionId || sessionId || null,
          turnSeq: Number.isInteger(turnMeta?.seq) ? turnMeta.seq : null,
          turnEntryId: Number.isInteger(turnMeta?.id) ? turnMeta.id : null,
          turnKnown: Boolean(turnMeta?.sessionId && Number.isInteger(turnMeta?.seq)),
          client: clientSource,
          model: effectiveModelStr,
          causalParentId: chronosTrace.causalParentId || null,
        });
      })
      .catch(() => {});
  }

  const tapResponseRingBuffer = (res) => {
    if (!sessionId || !res?.body || typeof res.body.getReader !== "function") return res;
    const ct = (res.headers?.get?.("content-type") || "").toLowerCase();
    if (!ct.includes("text/event-stream")) return res;
    const decoder = new TextDecoder();
    let lineBuf = "";
    let batchText = "";
    const reader = res.body.getReader();
    const signal = request?.signal || null;
    const onAbort = () => {
      reader.cancel(signal?.reason).catch(() => {});
    };
    const detachAbort = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }
    const tappedBody = new ReadableStream(
      {
        async pull(controller) {
          try {
            const { done, value: chunk } = await reader.read();
            if (done) {
              detachAbort();
              try {
                if (lineBuf) {
                  const delta = extractTextFromSSELine(lineBuf);
                  if (delta) batchText += delta;
                }
                if (batchText) pushRingTokens(sessionId, batchText, { role: "assistant" });
              } catch {}
              controller.close();
              return;
            }
            controller.enqueue(chunk);
            try {
              lineBuf += decoder.decode(chunk, { stream: true });
              const lines = lineBuf.split("\n");
              lineBuf = lines.pop() || "";
              for (const line of lines) {
                const delta = extractTextFromSSELine(line);
                if (delta) batchText += delta;
              }
              if (batchText.length >= 256 || (batchText.length >= 64 && /\s$/.test(batchText))) {
                pushRingTokens(sessionId, batchText, { role: "assistant" });
                batchText = "";
              }
            } catch {}
          } catch (err) {
            detachAbort();
            controller.error(err);
          }
        },
        async cancel(reason) {
          detachAbort();
          await reader.cancel(reason);
        },
      },
      { highWaterMark: 0 }
    );
    return new Response(tappedBody, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };

  const finalizeChatResponse = (res) => {
    if (!runaway?.tripped && res?.status === HTTP_STATUS.RATE_LIMITED && res.headers?.get?.("x-9r-local-concurrency") === "1") {
      rollbackRunawayGuardSample({ apiKey, sessionId, body });
    }
    return attachServerTimingHeader(tapResponseRingBuffer(res), timing);
  };

  const context = { clientRawRequest, request, apiKey, settings, keyAccess, sessionId, gearMarker, smartMarker };
  const comboModels = await getComboModels(effectiveModelStr);
  timing.ingressMs = performance.now() - reqT0;
  if (comboModels) return finalizeChatResponse(await handleChatCombo(body, effectiveModelStr, comboModels, context));

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([effectiveModelStr], requiredCapabilities, settings), [effectiveModelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== effectiveModelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${effectiveModelStr}" → trying ${soloAugmented.join(", ")}`);
    return finalizeChatResponse(await handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, context),
        adapterAdded
      ),
      log,
      comboName: effectiveModelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings)
    }));
  }

  return finalizeChatResponse(await handleSingleModelChat(body, effectiveModelStr, context, effectiveModelStr === modelStr && contextMarker ? `${effectiveModelStr.slice(effectiveModelStr.indexOf("/") + 1)}[${contextMarker}]` : null));
}

// Top-level and nested combos share one request snapshot, but never share an active path.
async function handleChatCombo(body, modelStr, comboModels, context) {
  const { clientRawRequest, request, apiKey, settings, keyAccess, sessionId, deferUnsupported, gearMarker = null, smartMarker = false } = context;
  if (!Array.isArray(comboModels)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid combo members");
  const path = new Set(context.path).add(modelStr);
  const reachable = comboModels.filter((m) => typeof m === "string" && m && !path.has(m));
  if (!reachable.length) return errorResponse(HTTP_STATUS.BAD_REQUEST, "No reachable combo members");
  const members = await applyChronosComboWeights(reachable);

  const comboCfg = settings.comboStrategies?.[modelStr] || {};
  const configuredStrategy = comboCfg.fallbackStrategy || settings.comboStrategy || "fallback";
  const comboStrategy = smartMarker && !configuredStrategy.startsWith("fusion") ? "smart" : configuredStrategy;
  const required = detectRequiredCapabilities(body);
  let comboLookup = context.comboLookup;
  if (!comboLookup && required.size && members.some((m) => !m.includes("/"))) {
    comboLookup = Object.fromEntries((await getCombos()).map((c) => [c.name, c.models]));
  }
  const capabilityRank = required.size ? createCapabilityRanker(required, comboLookup, path) : null;
  const child = { ...context, path, comboLookup, deferUnsupported: null, gearMarker: null, smartMarker: false };
  const panelContext = (next, isPanel) => {
    if (!isPanel || !clientRawRequest) return next;
    const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
    return { ...next, clientRawRequest: { ...clientRawRequest, body: cleanBody } };
  };

  if (comboStrategy === "fusion-agentic") {
    log.info("CHAT", `Combo "${modelStr}" with ${members.length} models (strategy: fusion-agentic)`);
    return handleFusionAgenticChat({
      body,
      models: members,
      handleSingleModel: (b, m, isPanel, meta) => handleSingleModelChat(b, m, panelContext(child, isPanel), null, meta),
      log,
      comboName: modelStr,
      judgeModel: comboCfg.judgeModel,
      repoRoot: comboCfg.repoRoot || null,
      worktreeBaseDir: comboCfg.worktreeBaseDir || null,
      tuning: comboCfg.fusionTuning,
    });
  }

  if (comboStrategy === "fusion") {
    const panel = [];
    const remaining = [];
    for (const member of members) {
      if (deferUnsupported && capabilityRank?.(member) === CAPABILITY_TIER.UNSUPPORTED) remaining.push(member);
      else panel.push(member);
    }

    // Buffer by seat: parallel replies, retries and late arrivals must not reorder the parent queue.
    const deferred = new Map(panel.map((m) => [m, null]));
    log.info("CHAT", `Combo "${modelStr}" with ${panel.length} models (strategy: fusion)`);
    try {
      return await handleFusionChat({
        body,
        models: panel,
        handleSingleModel: (b, m, isPanel) => {
          const next = deferUnsupported && deferred.has(m)
            ? { ...child, deferUnsupported: (attempts) => deferred.set(m, attempts) }
            : child;
          return handleSingleModelChat(b, m, panelContext(next, isPanel));
        },
        log,
        comboName: modelStr,
        judgeModel: comboCfg.judgeModel,
        tuning: comboCfg.fusionTuning,
      });
    } finally {
      // Send one batch per panel so the outer seat retains both child and local fallbacks.
      const later = [...deferred.values()].filter(Boolean).flat();
      if (remaining.length) {
        later.push({
          model: modelStr,
          lastResort: true,
          run: (b) => handleChatCombo(b, modelStr, remaining, { ...context, comboLookup, deferUnsupported: null }),
        });
      }
      if (later.length) deferUnsupported(later);
    }
  }

  const augmented = augmentModelsWithCapacityAdapter(members, required, settings, capabilityRank);
  // The outer key grants original members only; adapter additions still need explicit access.
  const models = await filterAdapterModels(keyAccess, augmented, members);
  const adapterAdded = models.filter((m) => !members.includes(m));
  const comboStickyLimit = settings.comboStickyRoundRobinLimit;
  log.info("CHAT", `Combo "${modelStr}" with ${models.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
  return handleComboChat({
    body, models, comboLookup, capabilityRank, deferUnsupported,
    handleSingleModel: withCapacityAdapterStripping(
      (b, m, opts, defer) => handleSingleModelChat(b, m, defer ? { ...child, deferUnsupported: defer } : child, null, opts),
      adapterAdded
    ),
    log,
    comboName: modelStr,
    comboStrategy,
    comboStickyLimit,
    sessionId,
    headers: clientRawRequest?.headers,
    gearMarker,
    gearboxAuto: Boolean(comboCfg.gearboxAuto || settings.gearboxAuto),
    hedgedRacing: Boolean(comboCfg.hedgedRacing),
    hedgeDelayMs: Number.isFinite(Number(comboCfg.hedgeDelayMs)) ? Number(comboCfg.hedgeDelayMs) : 450,
    streamStitching: comboCfg.streamStitching !== false,
    clientSignal: request?.signal || null,
    smartPolicy: comboCfg.smartPolicy || "smart",
    sessionSticky: comboCfg.sessionSticky !== false,
    confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
    enableDedupCache: Boolean(comboCfg.enableDedupCache) && !deferUnsupported,
    cacheScope: apiKey || sessionId || "local",
    slaAware: comboCfg.slaAware !== false,
    banditRouting: Boolean(comboCfg.banditRouting || settings.banditRouting || comboStrategy === "bandit"),
    banditDb: cachedDbAdapter,
    driftChecker: (item) => {
      const s = String(item || "");
      const idx = s.indexOf("/");
      return idx > 0
        ? shouldPenalizeModelForRequest(s.slice(0, idx), s.slice(idx + 1), {
            requiredCapabilities: [...required],
            estimatedTokens: estimateTokens(JSON.stringify(body?.messages || body?.input || body?.contents || "")) + (body?.max_tokens || 0),
          })
        : false;
    },
    resolveSmartChoice: comboStrategy === "smart"
      ? (b, m) => resolveSmartChoice({
          body: b,
          models: m,
          routerModel: comboCfg.routerModel,
          log,
          headers: clientRawRequest?.headers,
          sessionId,
          gearMarker,
          settings,
          apiKey,
        })
      : null,
  });
}

async function handleSingleModelChat(body, modelStr, context, requestedModel = null, singleOpts = null) {
  const { clientRawRequest, request, apiKey, comboLookup, path } = context;
  if (path?.has(modelStr)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Circular combo reference");
  if (comboLookup && Object.hasOwn(comboLookup, modelStr) && !modelStr.includes("/")) {
    return handleChatCombo(body, modelStr, comboLookup[modelStr], context);
  }
  if (!cachedDbAdapter) {
    try {
      await ensureRuntimeDbHydrated();
    } catch {}
  }
  const modelInfo = await getModelInfo(modelStr);
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) return handleChatCombo(body, modelStr, comboModels, context);
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;
  const isAntigravityFamily = provider === "antigravity" || provider === "agy";
  const antigravityRefusalKey = isAntigravityFamily
    ? fingerprintAntigravityRequestBody(provider, model, body)
    : null;
  const antigravityFamilyRefusalKey = isAntigravityFamily
    ? fingerprintAntigravityFamilyBody(provider, body)
    : null;
  if (antigravityRefusalKey) {
    const activeRefusal = getActiveAntigravityRefusal(antigravityRefusalKey)
      || getActiveAntigravityRefusal(antigravityFamilyRefusalKey);
    if (activeRefusal) {
      log.warn("CHAT", `[${provider}/${model}] Blocked cached content-refused request (${Math.ceil(activeRefusal.remainingMs / 1000)}s left, repeat ${activeRefusal.strikes})`);
      return buildAntigravityRefusalReplayResponse(activeRefusal);
    }
  }

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;
  let healthyDetailFree429Count = 0;

  const sessionStickyKey = computeSessionStickyKey(request, body, apiKey);
  const estimatedTokens = estimateTokens(JSON.stringify(body?.messages || body?.input || body?.contents || ""));
  ensureDejaVuHintsSynced();
  let quarantineMap = {};
  try {
    quarantineMap = await getQuarantineState();
  } catch {}

  const timing = clientRawRequest ? requestTimings.get(clientRawRequest) : null;
  const requestSignal = singleOpts?.signal || request?.signal || null;
  const saturatedCandidates = new Map();
  let queuedCandidate = null;
  let firstConnectionId = null;

  while (true) {
    if (requestSignal?.aborted) {
      if (queuedCandidate) {
        queuedCandidate.slot.release();
        queuedCandidate = null;
      }
      return errorResponse(499, "Request aborted");
    }
    let credentials = null;
    let chatSettings = null;
    let accountSlot = null;
    if (queuedCandidate) {
      credentials = queuedCandidate.credentials;
      chatSettings = queuedCandidate.chatSettings;
      accountSlot = queuedCandidate.slot;
      queuedCandidate = null;
    } else {
      const accountT0 = performance.now();
      credentials = await getProviderCredentials(provider, excludeConnectionIds, model, {
        requestedModel: requestedModel || model,
        sessionStickyKey,
        estimatedTokens,
      });
      if (timing) timing.accountMs += performance.now() - accountT0;
    }

    const alreadyExcluded = Boolean(
      credentials?.connectionId && !accountSlot && excludeConnectionIds.has(credentials.connectionId)
    );
    if (!credentials || credentials.allRateLimited || alreadyExcluded) {
      if (saturatedCandidates.size > 0 && !requestSignal?.aborted) {
        const waitSettings = await getSettings();
        const slotWaitMs = resolveAccountSlotWaitMs(waitSettings);
        if (slotWaitMs > 0) {
          const waited = await waitForAccountSlot([...saturatedCandidates.keys()], {
            getLimit: (id) =>
              waitSettings?.adaptiveAccountConcurrency
                ? getEffectiveAccountLimit(id, waitSettings)
                : resolveAccountConcurrencyLimit(waitSettings),
            timeoutMs: slotWaitMs,
            signal: requestSignal,
          });
          if (waited.aborted) {
            return errorResponse(499, "Request aborted");
          }
          if (waited.acquired) {
            if (requestSignal?.aborted) {
              waited.slot.release();
              return errorResponse(499, "Request aborted");
            }
            const pickedCreds = saturatedCandidates.get(waited.connectionId);
            saturatedCandidates.delete(waited.connectionId);
            queuedCandidate = { credentials: pickedCreds, slot: waited.slot, chatSettings: waitSettings };
            continue;
          }
          if (waited.timedOut) {
            lastError = "Account concurrency limit reached";
            lastStatus = HTTP_STATUS.RATE_LIMITED;
            lastHeaders = { "Retry-After": "1", "x-9r-local-concurrency": "1" };
          }
        }
      }
      if (credentials?.allRateLimited || (excludeConnectionIds.size > 0 && lastStatus === 429 && lastHeaders?.["x-9r-local-concurrency"] !== "1")) {
        const bgHdr = request?.headers?.get?.("x-9r-background") ?? request?.headers?.["x-9r-background"] ?? clientRawRequest?.headers?.["x-9r-background"];
        const urgentHdr = request?.headers?.get?.("x-9r-urgent") ?? request?.headers?.["x-9r-urgent"] ?? clientRawRequest?.headers?.["x-9r-urgent"];
        if (bgHdr === "true" || urgentHdr === "false") {
          const rawHeaders = clientRawRequest?.headers
            || (typeof request?.headers?.entries === "function"
              ? Object.fromEntries(request.headers.entries())
              : request?.headers);
          const parkSessionId = clientRawRequest?.sessionId || resolveSessionIdentity({ headers: rawHeaders, body })?.sessionId;
          if (parkSessionId) {
            parkSessionOnQuotaWall({
              sessionId: parkSessionId,
              provider,
              comboId: body?.model || "",
              reason: lastError || credentials?.lastError || "quota_exhausted",
              urgent: false,
              resetAt: credentials?.retryAfter || "",
            }).catch(() => {});
          }
        }
      }
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }

    if (!chatSettings) chatSettings = await getSettings();
    firstConnectionId ??= credentials.connectionId;
    const qState = credentials.connectionId && credentials.connectionId !== "noauth"
      ? quarantineMap?.[credentials.connectionId]
      : null;
    if (qState?.quarantined && !qState?.probeReady) {
      if (accountSlot) accountSlot.release();
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} QUARANTINED → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = "Provider connection quarantined";
      lastStatus = HTTP_STATUS.UNAUTHORIZED;
      lastHeaders = null;
      continue;
    }
    const circuitKey = credentials.connectionId && credentials.connectionId !== "noauth"
      ? `${provider}:${credentials.connectionId}`
      : null;
    const circuit = checkCircuitState(circuitKey);
    if (circuit.open) {
      if (accountSlot) accountSlot.release();
      const retrySec = Math.max(1, Math.ceil(circuit.retryAfterMs / 1000));
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} CIRCUIT OPEN (${retrySec}s) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = "Upstream circuit temporarily open";
      lastStatus = HTTP_STATUS.SERVICE_UNAVAILABLE;
      lastHeaders = { "Retry-After": String(retrySec) };
      continue;
    }

    const effectiveAccountLimit = chatSettings?.adaptiveAccountConcurrency
      ? getEffectiveAccountLimit(credentials.connectionId, chatSettings)
      : resolveAccountConcurrencyLimit(chatSettings);
    if (!accountSlot) {
      accountSlot = acquireAccountSlot(
        credentials.connectionId,
        effectiveAccountLimit
      );
      if (!accountSlot.acquired) {
        if (circuit.halfOpen) releaseCircuitProbe(circuitKey);
        log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} CONCURRENCY LIMIT (${accountSlot.active}/${accountSlot.limit}) → NEXT ACCOUNT`);
        saturatedCandidates.set(credentials.connectionId, credentials);
        excludeConnectionIds.add(credentials.connectionId);
        lastError = "Account concurrency limit reached";
        lastStatus = HTTP_STATUS.RATE_LIMITED;
        lastHeaders = { "Retry-After": "1", "x-9r-local-concurrency": "1" };
        continue;
      }
    }

    let slotHandedOff = false;
    let circuitSettled = false;
    let attemptReservationId = null;
    let attemptPricing = null;
    let budgetHandedOff = false;
    let refreshedCredentials;
    let result;
    const attemptStart = Date.now();
    try {
      const reqHeaders = clientRawRequest?.headers || request?.headers;
      const resolvedSessionId = clientRawRequest?.sessionId
        || resolveSessionIdentity({ headers: reqHeaders, body })?.sessionId
        || null;
      const hasBudgetCap = hasAnyBudgetCap(chatSettings, reqHeaders);
      let attemptCostEst = 0;
      if (hasBudgetCap) {
        const budgetT0 = performance.now();
        let capabilities;
        try {
          attemptPricing = await getPricingForModel(provider, model);
          capabilities = getCapabilitiesForModel(provider, model);
        } catch (err) {
          if (timing) timing.budgetMs += performance.now() - budgetT0;
          log.warn("BUDGET", `Cost source lookup failed for ${provider}/${model}: ${err.message}`);
          return budgetDeniedResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, `Unable to verify cost bounds for ${provider}/${model}`);
        }
        const costBound = estimateWorstCaseCostUsd({
          provider,
          model,
          body,
          pricing: attemptPricing,
          capabilities,
          settings: chatSettings,
        });
        if (!costBound.ok) {
          if (timing) timing.budgetMs += performance.now() - budgetT0;
          log.warn("BUDGET", `Refusing capped request for ${provider}/${model}: ${costBound.reason}`);
          return budgetDeniedResponse(HTTP_STATUS.BAD_REQUEST, costBound.reason);
        }
        attemptCostEst = costBound.estimatedCostUsd;
        let reservation;
        try {
          reservation = await reserveBudgetSlot({
            settings: chatSettings,
            apiKey,
            sessionId: resolvedSessionId,
            headers: reqHeaders,
            estimatedCostUsd: attemptCostEst,
          });
        } catch (err) {
          if (timing) timing.budgetMs += performance.now() - budgetT0;
          log.warn("BUDGET", `Budget reservation failed for ${provider}/${model}: ${err.message}`);
          return budgetDeniedResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, `Budget reservation failed: ${err.message}`);
        }
        if (timing) timing.budgetMs += performance.now() - budgetT0;
        if (!reservation?.allowed || !reservation.reservationId) {
          const budgetReason = reservation?.layer
            ? `${reservation.layer} budget limit exceeded ($${reservation.spent.toFixed(4)} / $${reservation.effectiveCap.toFixed(4)})`
            : "Budget reservation denied";
          return budgetDeniedResponse(HTTP_STATUS.RATE_LIMITED, budgetReason);
        }
        attemptReservationId = reservation.reservationId;
      }

      const oauthT0 = performance.now();
      refreshedCredentials = await checkAndRefreshToken(provider, credentials, { signal: requestSignal });
      if (requestSignal?.aborted) {
        return errorResponse(499, "Request aborted");
      }
      if (refreshedCredentials?._permanentRefreshError) {
        log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} AUTO-DISABLED (refresh revoked) → NEXT ACCOUNT`);
        excludeConnectionIds.add(credentials.connectionId);
        if (!lastStatus || lastStatus < 500) {
          lastError = refreshedCredentials._permanentRefreshError;
          lastStatus = 401;
        }
        continue;
      }

      if ((provider === "antigravity" || provider === "agy" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
        const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
        if (pid) {
          refreshedCredentials.projectId = pid;
          updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
        }
      }
      if (timing) timing.oauthMs += performance.now() - oauthT0;

      const attemptRawRequest = attemptReservationId
        ? { ...(clientRawRequest || {}), budgetReservationId: attemptReservationId }
        : clientRawRequest;
      const onBeforeRetry = hasBudgetCap && attemptReservationId
        ? async () => {
            try {
              const retryRes = await renewBudgetReservation(attemptReservationId, {
                settings: chatSettings,
                apiKey,
                sessionId: resolvedSessionId,
                headers: reqHeaders,
                estimatedCostUsd: attemptCostEst,
              });
              if (!retryRes?.allowed || !retryRes.reservationId) {
                return { allowed: false };
              }
              return { allowed: true, reservationId: retryRes.reservationId };
            } catch {
              return { allowed: false };
            }
          }
        : null;

      const { active, presets } = chatSettings.customPromptConfig || {};
      const promptPreset = chatSettings.customPromptEnabled && presets?.find((p) => p.name === active);
      const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
      const coreT0 = performance.now();
      result = await handleChatCore({
        body: { ...body, model: `${provider}/${model}` },
        modelInfo: { provider, model },
        accountChanged: credentials.connectionId !== firstConnectionId,
        credentials: refreshedCredentials,
        log,
        clientRawRequest: attemptRawRequest,
        sessionId: resolvedSessionId,
        connectionId: credentials.connectionId,
        userAgent,
        apiKey,
        ccFilterNaming: !!chatSettings.ccFilterNaming,
        rtkEnabled: !!chatSettings.rtkEnabled,
        toolPruningEnabled: !!chatSettings.toolPruningEnabled,
        toolPruningMaxTools: Number(chatSettings.toolPruningMaxTools) || 12,
        headroomEnabled: !!chatSettings.headroomEnabled,
        headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
        headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
        headroomTimeoutMs: chatSettings.headroomTimeoutMs,
        cavemanEnabled: !!chatSettings.cavemanEnabled,
        cavemanLevel: chatSettings.cavemanLevel || "full",
        ponytailEnabled: !!chatSettings.ponytailEnabled,
        ponytailLevel: chatSettings.ponytailLevel || "full",
        customPromptEnabled: !!chatSettings.customPromptEnabled,
        customPrompt: promptPreset?.system ?? chatSettings.customPrompt ?? "",
        customPromptPairs: promptPreset?.pairs,
        reaAllowEnabled: !!chatSettings.reaAllowEnabled,
        antigravityFilterBypassEnabled: chatSettings.antigravityFilterBypassEnabled !== false,
        pxpipeEnabled: !!chatSettings.pxpipeEnabled,
        pxpipeMinChars: chatSettings.pxpipeMinChars,
        pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
        pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
        onPxpipeEvent: appendPxpipeEvent,
        providerThinking,
        providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
        settings: chatSettings,
        signal: singleOpts?.signal || request?.signal || null,
        sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
        onBeforeRetry,
        onCredentialsRefreshed: async (newCreds) => {
          await updateProviderCredentials(credentials.connectionId, {
            ...newCreds,
            existingProviderSpecificData: credentials.providerSpecificData,
            testStatus: "active"
          });
        },
        onRequestSuccess: async () => {
          recordCircuitSuccess(circuitKey);
          circuitSettled = true;
          await clearAccountError(credentials.connectionId, credentials, model);
          clearAntigravityStrikes(credentials.connectionId, model);
        }
      });
      if (timing) timing.coreMs += performance.now() - coreT0;

      if (
        credentials.connectionId &&
        credentials.connectionId !== "noauth" &&
        (result.success || result.status === 401 || result.status === 403)
      ) {
        recordProviderAuthOutcome({
          connectionId: credentials.connectionId,
          provider,
          email: credentials._connection?.email || credentials.email || "",
          statusCode: result.success ? 200 : result.status,
          errorText: result.success ? "" : (result.error || ""),
          onAlert: (a) =>
            raiseRemoteAlert({
              kind: "provider_quarantine",
              severity: "warn",
              title: `Provider quarantined: ${a?.provider || provider}`,
              body: `Connection ${a?.email || a?.connectionId || credentials.connectionId} hit ${a?.strikes ?? 0} auth failures (HTTP ${a?.lastStatus ?? result.status}).`,
              payload: {
                connectionId: a?.connectionId || credentials.connectionId,
                provider: a?.provider || provider,
                email: a?.email || credentials._connection?.email || "",
                strikes: a?.strikes ?? 0,
                lastStatus: a?.lastStatus ?? result.status,
                nextProbeAt: a?.nextProbeAt || null,
              },
            }).catch(() => {}),
        }).catch(() => {});
      }

      if (result.success) {
        if (requestSignal?.aborted) {
          result.response?.body?.cancel?.(requestSignal.reason)?.catch?.(() => {});
          return errorResponse(499, "Request aborted");
        }
        recordAccountLatencyOutcome(credentials.connectionId, {
          latencyMs: Number.isFinite(result.upstreamTtfbMs) ? result.upstreamTtfbMs : (Date.now() - attemptStart),
          ok: true,
          rateLimited: false,
          maxLimit: resolveAccountConcurrencyLimit(chatSettings),
        });
        recordCircuitSuccess(circuitKey);
        circuitSettled = true;
        const settledResponse = await attachBudgetSettlementToResponse(result.response, attemptReservationId, attemptPricing);
        budgetHandedOff = true;
        const wrappedResponse = attachSlotToResponse(settledResponse, accountSlot.release, { signal: requestSignal });
        slotHandedOff = true;
        return wrappedResponse;
      }
      const isUpstreamFault =
        result.status >= 500 ||
        result.status === HTTP_STATUS.RATE_LIMITED ||
        result.status === 408;
      recordAccountLatencyOutcome(credentials.connectionId, {
        latencyMs: Date.now() - attemptStart,
        ok: !isUpstreamFault,
        rateLimited: result.status === HTTP_STATUS.RATE_LIMITED,
        maxLimit: resolveAccountConcurrencyLimit(chatSettings),
      });
      if (result.status === 400 || result.status === 422) {
        const drift = probeModelCapabilityDrift({
          provider,
          model,
          observedError: result.error,
          observedStatus: result.status,
        });
        if (drift.detected) {
          const activeOverride = getRuntimeDriftOverride(provider, model);
          log.warn("DRIFT", `${provider}/${model} capability drift: ${JSON.stringify(activeOverride)}`);
          getAdapter()
            .then((db) => persistDriftOverride(db, { provider, model, override: drift.override, updatedAt: Date.now() }))
            .catch(() => {});
        }
      }
      if (result.status >= 500) {
        recordCircuitFailure(circuitKey);
        circuitSettled = true;
      }
      if (!result.success && resolvedSessionId) {
        try {
          const thrash = computeThrashIndex(resolvedSessionId, {
            errorSig: `${provider}:${model}:${result.status}`,
          });
          if (thrash.thrashing) {
            log.warn("STEER", thrash.reason);
          }
          if (thrash.recommendedAction === "abort" && chatSettings.thrashAbortEnabled === true) {
            return result.response;
          }
        } catch {}
      }
    } catch (err) {
      recordAccountLatencyOutcome(credentials.connectionId, {
        latencyMs: Date.now() - attemptStart,
        ok: false,
        rateLimited: false,
        maxLimit: resolveAccountConcurrencyLimit(chatSettings),
      });
      recordCircuitFailure(circuitKey);
      circuitSettled = true;
      throw err;
    } finally {
      if (!budgetHandedOff && attemptReservationId) {
        try {
          reconcileBudgetSlot(attemptReservationId, 0, { recordSpend: false });
        } catch (e) {
          log.warn("BUDGET", `Failed to release unused reservation ${attemptReservationId}: ${e.message}`);
        }
      }
      if (!slotHandedOff) accountSlot.release();
      if (circuit.halfOpen && !circuitSettled) {
        if (
          result &&
          !result.success &&
          result.status > 0 &&
          result.status < 500 &&
          result.status !== 408 &&
          result.status !== 429 &&
          result.status !== 499
        ) {
          recordCircuitSuccess(circuitKey);
        } else {
          releaseCircuitProbe(circuitKey);
        }
      }
    }

    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped) return result.response;

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;
    if (isAntigravityFamily && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData, provider
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    if (isAntigravityFamily && !quotaResetMs && isDetailFreeAntigravity429(result.status, result.error, result.resetsAtMs)) {
      const connQuotas = getAntigravityQuotaCache().get(credentials.connectionId);
      const liveQuota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
      if (liveQuota && typeof liveQuota.remainingPercentage === "number" && liveQuota.remainingPercentage > 0) {
        healthyDetailFree429Count++;
        if (healthyDetailFree429Count >= 2) {
          rememberAntigravityContentRefusal(antigravityRefusalKey);
          rememberAntigravityContentRefusal(antigravityFamilyRefusalKey);
          log.warn("CHAT", `[${provider}/${model}] Detail-free 429 across ${healthyDetailFree429Count} healthy accounts (${Math.round(liveQuota.remainingPercentage)}% quota) — aborting spray`);
          return result.response;
        }
        log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} detail-free 429 (${Math.round(liveQuota.remainingPercentage)}% quota) → TRY 1 MORE`);
        excludeConnectionIds.add(credentials.connectionId);
        lastError = result.error;
        lastStatus = result.status;
        lastHeaders = upstreamResponseHeaders(result.response?.headers);
        continue;
      }
    }

    const markResult = isAntigravityFamily && quotaResetMs
      ? { shouldFallback: true, autoDisabled: false }
      : await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs);
    const shouldFallback = markResult.shouldFallback;

    if (shouldFallback) {
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      const preservePriorHealthyError = Boolean(markResult.autoDisabled && lastStatus && lastStatus >= 500);
      if (!preservePriorHealthyError) {
        lastError = result.error;
        lastStatus = result.status;
        lastHeaders = upstreamResponseHeaders(result.response?.headers);
      }
      continue;
    }

    return result.response;
  }
}
