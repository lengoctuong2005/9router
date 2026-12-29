import { detectFormat, getTargetFormat, resolveTransport } from "../services/provider.js";
import { translateRequest } from "../translator/index.js";
import { AntigravityInlineDataError } from "../translator/errors.js";
import { applyThinking, extractThinking, parseSuffix, stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";
import { classifyTaskGravity, gearboxLevelToEffort } from "../services/gearbox.js";
import { FORMATS } from "../translator/formats.js";
import { normalizeClaudePassthrough, anchorClaudeCache, addDefaultThinking } from "../translator/formats/claude.js";
import { createStreamController } from "../utils/streamHandler.js";
import { refreshWithRetry } from "../services/tokenRefresh.js";
import { createRequestLogger } from "../utils/requestLogger.js";
import { getModelTargetFormat, getModelSupportedFormats, getModelStrip, getModelUpstreamId, getModelType, PROVIDER_ID_TO_ALIAS } from "../config/providerModels.js";
import { PROVIDERS } from "../config/providers.js";
import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { upstreamResponseHeaders } from "../utils/upstreamHeaders.js";
import { HTTP_STATUS, TOKEN_SAVER_HEADER } from "../config/runtimeConfig.js";
import { handleBypassRequest } from "../utils/bypassHandler.js";
import { trackPendingRequest, appendRequestLog, saveRequestDetail } from "@/lib/usageDb.js";
import { getExecutor } from "../executors/index.js";
import { downscalePayloadInlineMedia } from "../executors/base.js";
import { supportsGrokCliReasoningEffort } from "../config/grokCli.js";
import { buildRequestDetail, extractRequestConfig } from "./chatCore/requestDetail.js";
import { handleForcedSSEToJson } from "./chatCore/sseToJsonHandler.js";
import { handleNonStreamingResponse } from "./chatCore/nonStreamingHandler.js";
import { handleStreamingResponse, buildOnStreamComplete } from "./chatCore/streamingHandler.js";
import { detectClientTool, isNativePassthrough } from "../utils/clientDetector.js";
import { dedupeTools } from "../utils/toolDeduper.js";
import { takeRenamedToolNames } from "../utils/opencodeFingerprint.js";
import { injectCaveman } from "../rtk/caveman.js";
import { CAVEMAN_PROMPTS } from "../rtk/cavemanPrompts.js";
import { injectPonytail } from "../rtk/ponytail.js";
import { PONYTAIL_PROMPTS } from "../rtk/ponytailPrompt.js";
import { injectCustomPrompt } from "../rtk/customPrompt.js";
import { applyReaAllow } from "../translator/concerns/systemPrompt.js";
import {
  isFilterInterruptionText,
  shouldTriggerFilterBypass,
  applyFilterBypassDirective,
  extractJsonResponseFilterSignal,
  peekStreamForFilterInterruption,
} from "../services/antigravityFilterBypass.js";
import { reconstructStream } from "../services/emptyFailover.js";
import { compressMessages, formatRtkLog, pruneSupersededFileReads } from "../rtk/index.js";
import { pruneToolsForTurn } from "../rtk/toolPruner.js";
import { optimizeVisionPayload } from "../rtk/visionTileOptimizer.js";
import { injectDejaVuHints } from "../rtk/dejaVuHint.js";
import { compressWithHeadroom, formatHeadroomLog, formatHeadroomSizeLog, isHeadroomPhantomSavings } from "../rtk/headroom.js";
import { compressWithPxpipe } from "../rtk/pxpipe.js";
import { recordStageCompression, recordCacheRoiOutcome, recordStageWindowUsage, shouldBypassStageForProvider } from "../rtk/cacheRoi.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { isGemini4ModelId } from "../translator/concerns/gemini4Guard.js";
import { getPricingForModel } from "../providers/pricing.js";
import { detectUnsupportedMediaBlocks, runCrossModalCoprocessor } from "../services/capacityAdapter.js";
import { compactAtCleanBoundary } from "../services/cleanBoundaryCompact.js";
import { injectDynamicTailSystemPrompt } from "../rtk/systemInject.js";
import { consumeSteeringDirectives, formatOperatorSteeringBlock, peekSteeringDirectives } from "../services/runtimeSteering.js";
import { stripUnsupportedModalities } from "../translator/concerns/modality.js";
import { prefetchRemoteImages } from "../translator/concerns/prefetch.js";
import { defaultClaudeToolType, shouldDefaultClaudeToolType } from "../translator/concerns/toolCall.js";
import { resolveSessionId } from "../utils/sessionManager.js";
import { captureReasoning, prepareReasoningInput } from "../services/codexThinkingStore.js";
import {
  captureSignedTurns, cleanChatMessage, completeImportedToolHistory, isolateThinkingBlocks, prepareSignedTurns, reasoningScope,
} from "../services/thoughtSignatureStore.js";
import { captureClaudeThinking, prepareClaudeTurns } from "../services/claudeThinkingStore.js";

export function stripContinuityFields(body) {
  if (Array.isArray(body?.messages)) body.messages = body.messages.map(cleanChatMessage);
  return body;
}

/**
 * Core chat handler - shared between SSE and Worker
 * @param {object} options.body - Request body
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {string} options.sourceFormatOverride - Override detected source format (e.g. "openai-responses")
 */
const FALLBACK_INPUT_RATE_USD = 3 / 1e6;
const FALLBACK_CACHE_CREATION_RATE_USD = 3.75 / 1e6;
const GEMINI4_STATIC_PREFIX_MIN_TOKENS = 4096;

function parseNonNegativeRatePerToken(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed / 1e6 : null;
}

function safeGetPricingForModel(provider, model) {
  try {
    return getPricingForModel(provider, model) || null;
  } catch {
    return null;
  }
}

function resolveCachePricingRates(provider, alias, model, upstreamModel) {
  const pricing =
    safeGetPricingForModel(provider, model) ||
    safeGetPricingForModel(alias, upstreamModel) ||
    safeGetPricingForModel(provider, upstreamModel) ||
    null;
  const parsedInput = parseNonNegativeRatePerToken(pricing?.input);
  const parsedCacheCreation = parseNonNegativeRatePerToken(pricing?.cache_creation);
  const inputRate = parsedInput ?? FALLBACK_INPUT_RATE_USD;
  const cacheCreationRate = parsedCacheCreation ?? parsedInput ?? FALLBACK_CACHE_CREATION_RATE_USD;
  return { inputRate, cacheCreationRate };
}

function estimateGeminiStaticPrefixTokens(body) {
  const target = body?.request && typeof body.request === "object" ? body.request : body;
  const sys = target?.systemInstruction ?? target?.system_instruction;
  let chars = 0;
  if (typeof sys === "string") {
    chars += sys.length;
  } else if (Array.isArray(sys?.parts)) {
    for (const part of sys.parts) {
      if (typeof part?.text === "string") chars += part.text.length;
    }
  }
  const tools = target?.tools;
  if (Array.isArray(tools) && tools.length > 0) {
    try {
      chars += JSON.stringify(tools).length;
    } catch {}
  }
  return Math.ceil(chars / 4);
}

const DEFAULT_PROACTIVE_MEDIA_COMPACT_BYTES = 20 * 1024 * 1024;
const DEFAULT_PROACTIVE_STRIP_BYTES = 24 * 1024 * 1024;

function truncateCompactText(value, limit = 3000, head = 1800, tail = 800) {
  if (typeof value !== "string" || value.length <= limit) return value;
  return `${value.slice(0, head)}\n...[truncated]...\n${value.slice(-tail)}`;
}

function isMediaUrlOversized(url) {
  return typeof url === "string" && url.startsWith("data:") && url.length > 4096;
}

function stripBlockIfMedia(block, textType = "text") {
  if (!block || typeof block !== "object") return null;
  if (block.type === "image_url" && isMediaUrlOversized(block.image_url?.url)) {
    return { type: textType, text: "[omitted historical image]" };
  }
  if ((block.type === "image" || block.type === "document") && block.source?.type === "base64") {
    return { type: textType, text: `[omitted historical ${block.type}]` };
  }
  if (block.type === "input_audio") {
    return { type: textType, text: "[omitted historical audio]" };
  }
  if (block.type === "file" && block.file?.file_data) {
    return { type: textType, text: "[omitted historical file]" };
  }
  if (block.type === "input_image" && (isMediaUrlOversized(block.image_url) || block.source?.type === "base64")) {
    return { type: textType, text: "[omitted historical image]" };
  }
  if (block.type === "input_file" && block.file_data) {
    return { type: textType, text: "[omitted historical file]" };
  }
  if (block.inlineData && typeof block.inlineData.data === "string") {
    const mime = block.inlineData.mime_type || block.inlineData.mimeType || "media";
    return { text: `[omitted historical ${mime}]` };
  }
  return null;
}

function isToolCallItem(item) {
  return (Array.isArray(item?.tool_calls) && item.tool_calls.length > 0)
    || (Array.isArray(item?.content) && item.content.some((b) => b?.type === "tool_use"))
    || (Array.isArray(item?.parts) && item.parts.some((p) => p?.functionCall))
    || item?.type === "function_call";
}

function isToolResultItem(item) {
  return item?.role === "tool"
    || (Array.isArray(item?.content) && item.content.some((b) => b?.type === "tool_result"))
    || (Array.isArray(item?.parts) && item.parts.some((p) => p?.functionResponse))
    || item?.type === "function_call_output";
}

export function dropHistoryMiddle(items, keepTail) {
  if (!Array.isArray(items)) return false;
  let start = 1;
  let end = items.length - keepTail;
  while (start < end && (isToolCallItem(items[start - 1]) || isToolResultItem(items[start]))) start++;
  while (end > start && (isToolCallItem(items[end - 1]) || isToolResultItem(items[end]))) end--;
  if (end <= start) return false;
  items.splice(start, end - start);
  return true;
}

function compactArrayContainer(items, { aggressive = false, textLimit = 3000, isGemini = false, isResponses = false } = {}) {
  if (!Array.isArray(items) || items.length === 0) return false;
  let mutated = false;
  const keepCutoff = aggressive ? Math.max(0, items.length - 1) : Math.max(0, items.length - 2);
  const textType = isResponses ? "input_text" : "text";

  for (let i = 0; i < keepCutoff; i++) {
    const item = items[i];
    if (!item || typeof item !== "object") continue;

    if (isGemini && Array.isArray(item.parts)) {
      for (let j = 0; j < item.parts.length; j++) {
        const part = item.parts[j];
        const stripped = stripBlockIfMedia(part, textType);
        if (stripped) {
          item.parts[j] = stripped;
          mutated = true;
        } else if (typeof part?.text === "string" && part.text.length > textLimit) {
          part.text = truncateCompactText(part.text, textLimit);
          mutated = true;
        } else if (part?.functionResponse?.response != null) {
          if (typeof part.functionResponse.response === "string" && part.functionResponse.response.length > textLimit) {
            part.functionResponse.response = truncateCompactText(part.functionResponse.response, textLimit);
            mutated = true;
          } else if (typeof part.functionResponse.response === "object") {
            const serialized = JSON.stringify(part.functionResponse.response);
            if (serialized.length > textLimit) {
              part.functionResponse.response = { result: truncateCompactText(serialized, textLimit) };
              mutated = true;
            }
          }
        }
      }
      continue;
    }

    if (isResponses && item.type === "function_call_output" && typeof item.output === "string" && item.output.length > textLimit) {
      item.output = truncateCompactText(item.output, textLimit);
      mutated = true;
      continue;
    }

    if (typeof item.content === "string") {
      if (item.content.length > textLimit) {
        item.content = truncateCompactText(item.content, textLimit);
        mutated = true;
      }
    } else if (Array.isArray(item.content)) {
      for (let j = 0; j < item.content.length; j++) {
        const block = item.content[j];
        if (!block || typeof block !== "object") continue;
        const stripped = stripBlockIfMedia(block, textType);
        if (stripped) {
          item.content[j] = stripped;
          mutated = true;
        } else if ((block.type === "text" || block.type === "input_text" || block.type === "output_text") && typeof block.text === "string" && block.text.length > textLimit) {
          block.text = truncateCompactText(block.text, textLimit);
          mutated = true;
        } else if (block.type === "tool_result") {
          if (typeof block.content === "string" && block.content.length > textLimit) {
            block.content = truncateCompactText(block.content, textLimit);
            mutated = true;
          } else if (Array.isArray(block.content)) {
            for (let k = 0; k < block.content.length; k++) {
              const sub = block.content[k];
              const subStripped = stripBlockIfMedia(sub, "text");
              if (subStripped) {
                block.content[k] = subStripped;
                mutated = true;
              } else if (sub?.type === "text" && typeof sub.text === "string" && sub.text.length > textLimit) {
                sub.text = truncateCompactText(sub.text, textLimit);
                mutated = true;
              }
            }
          }
        }
      }
    }
  }

  if (aggressive) {
    for (let i = keepCutoff; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== "object") continue;
      if (isGemini && Array.isArray(item.parts)) {
        for (const part of item.parts) {
          if (part?.functionResponse?.response != null) {
            if (typeof part.functionResponse.response === "string" && part.functionResponse.response.length > 4000) {
              part.functionResponse.response = truncateCompactText(part.functionResponse.response, 4000, 2400, 1000);
              mutated = true;
            } else if (typeof part.functionResponse.response === "object") {
              const serialized = JSON.stringify(part.functionResponse.response);
              if (serialized.length > 4000) {
                part.functionResponse.response = { result: truncateCompactText(serialized, 4000, 2400, 1000) };
                mutated = true;
              }
            }
          }
        }
      } else if (Array.isArray(item.content)) {
        for (const block of item.content) {
          if (block?.type === "tool_result" && typeof block.content === "string" && block.content.length > 4000) {
            block.content = truncateCompactText(block.content, 4000, 2400, 1000);
            mutated = true;
          }
        }
      }
    }

    if (!mutated) {
      const isSys = (m) => m?.role === "system" || m?.role === "developer";
      let startIdx = 0;
      while (startIdx < items.length && isSys(items[startIdx])) startIdx++;
      const minKeepTail = 2;
      const removable = items.length - startIdx - minKeepTail;
      if (removable > 0) {
        const half = Math.max(1, Math.floor(removable / 2));
        let cutEnd = startIdx + half;
        while (cutEnd < items.length - minKeepTail && (isToolCallItem(items[cutEnd - 1]) || isToolResultItem(items[cutEnd]))) {
          cutEnd++;
        }
        if (cutEnd > startIdx && cutEnd <= items.length - minKeepTail) {
          items.splice(startIdx, cutEnd - startIdx);
          mutated = true;
        }
      }
    }
  }

  return mutated;
}

export function compactBodyFor413Retry(body, { aggressive = false } = {}) {
  if (!body || typeof body !== "object") return false;
  const textLimit = aggressive ? 2000 : 3000;
  let mutated = false;
  if (compactArrayContainer(body.messages, { aggressive, textLimit })) mutated = true;
  if (compactArrayContainer(body.contents, { aggressive, textLimit, isGemini: true })) mutated = true;
  if (compactArrayContainer(body.request?.contents, { aggressive, textLimit, isGemini: true })) mutated = true;
  if (compactArrayContainer(body.input, { aggressive, textLimit, isResponses: true })) mutated = true;
  if (aggressive && !mutated && dropHistoryMiddle(body.messages, 3)) mutated = true;
  if (aggressive && !mutated && dropHistoryMiddle(body.contents, 3)) mutated = true;
  if (aggressive && !mutated && dropHistoryMiddle(body.request?.contents, 3)) mutated = true;
  if (aggressive && !mutated && dropHistoryMiddle(body.input, 3)) mutated = true;
  return mutated;
}

export async function handleChatCore({ body, modelInfo, credentials, accountChanged = false, log, onCredentialsRefreshed, onRequestSuccess, onDisconnect, onBeforeRetry, clientRawRequest, sessionId, connectionId, userAgent, apiKey, ccFilterNaming, rtkEnabled, toolPruningEnabled, toolPruningMaxTools, headroomEnabled, headroomUrl, headroomCompressUserMessages, headroomTimeoutMs, cavemanEnabled, cavemanLevel, ponytailEnabled, ponytailLevel, customPromptEnabled, customPrompt, customPromptPairs, reaAllowEnabled, antigravityFilterBypassEnabled, pxpipeEnabled, pxpipeMinChars, pxpipeTimeoutMs, pxpipeTransform, onPxpipeEvent, sourceFormatOverride, providerThinking, providerOverrides, settings = {}, signal: externalSignal }) {
  const { provider, model } = modelInfo;
  if (provider === "agy-cli") {
    const peerIp = clientRawRequest?.headers?.["x-9r-real-ip"];
    const isLoopbackPeer = !peerIp || peerIp === "127.0.0.1" || peerIp === "::1" || peerIp === "::ffff:127.0.0.1";
    if (!isLoopbackPeer && !apiKey) {
      return createErrorResult(403, "AGY CLI is restricted to loopback requests unless authenticated.");
    }
  }
  if (provider === "agy-cli" && (
    body.tools?.length || body.functions?.length || !Array.isArray(body.messages) ||
    body.messages.some((message) => !message || message.role === "tool" || message.tool_calls?.length || message.function_call ||
      message.images?.length || message.attachments?.length || message.experimental_attachments?.length ||
      message.image || message.image_url || message.audio || message.audio_url ||
      Array.isArray(message.content) && message.content.some((part) => part?.type !== "text" || typeof part.text !== "string"))
  )) return createErrorResult(422, "AGY CLI accepts text-only messages without client tools or media.");
  const requestStartTime = Date.now();
  // Stable per-session color so all lines of one CLI conversation share a tag
  const sessionSeed = (() => {
    try {
      return resolveSessionId({ headers: clientRawRequest?.headers, body, connectionId, scope: provider });
    } catch {
      return connectionId || "";
    }
  })();
  const reqTag = log?.tagForSession ? log.tagForSession(sessionSeed) : (log?.nextTag ? log.nextTag() : "");

  const sourceFormat = sourceFormatOverride || detectFormat(body);

  // Check for bypass patterns (warmup, skip, cc naming)
  const bypassResponse = handleBypassRequest(body, model, userAgent, ccFilterNaming);
  if (bypassResponse) return bypassResponse;

  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const modelTargetFormat = getModelTargetFormat(alias, model);
  // Multi-endpoint providers: pick transport matching sourceFormat → zero translation.
  // Per-model guard: only use the transport when the model declares support for that
  // sourceFormat — opencode-go models differ in endpoint support (kimi/glm only do
  // /chat/completions), so without this guard a claude-format request would wrongly
  // route kimi to /messages.
  const modelSupportedFormats = getModelSupportedFormats(alias, model);
  const runtimeTransport = resolveTransport(provider, sourceFormat);
  // Per-model guard: when a model declares supportedFormats, only use the
  // sourceFormat-matched transport if that format is declared (opencode-go models
  // differ — kimi/glm only do /chat/completions). Undeclared models keep the
  // upstream default (use the transport), preserving behavior for glm/deepseek/...
  // When the client's wire format is NOT among the model's supportedFormats, fall
  // back to the transport for the model's declared targetFormat so the URL always
  // matches the translated body. Without this, a Responses-only model (e.g. Muse
  // Spark: supportedFormats ["openai-responses"]) requested by an OpenAI client is
  // translated to the Responses body (`input`) yet POSTed to the default Chat
  // Completions URL, and upstream rejects it: "unknown parameter `input`".
  const modelTargetTransport = modelTargetFormat ? resolveTransport(provider, modelTargetFormat) : null;
  const useTransport = (!modelSupportedFormats || modelSupportedFormats.includes(sourceFormat))
    ? runtimeTransport
    : modelTargetTransport;
  // A source-format-matched endpoint keeps the request lossless. Prefer it
  // over a model-level targetFormat, which is only the fallback for clients
  // whose wire format has no supported transport (for example MiniMax-M3:
  // OpenAI clients should stay on /chat/completions; other clients can fall
  // back to its declared Claude target).
  const targetFormat = useTransport?.format || modelTargetFormat || getTargetFormat(provider, credentials);
  if (useTransport && credentials) credentials.runtimeTransport = useTransport;
  const stripList = getModelStrip(alias, model);

  // Inject provider-level thinking config override (only if client hasn't set)
  // on/off → extended type (body.thinking), none/low/medium/high → effort type (body.reasoning_effort)
  if (providerThinking?.mode && providerThinking.mode !== "auto") {
    const mode = providerThinking.mode;
    if (mode === "on" && !body.thinking) {
      console.log("Injecting provider-level thinking config override: on");
      body = { ...body, thinking: { type: "enabled", budget_tokens: 10000 } };
    } else if (mode === "off" && !body.thinking) {
      body = { ...body, thinking: { type: "disabled" } };
    } else if (!body.reasoning_effort) {
      body = { ...body, reasoning_effort: mode };
    }
  }

  const upstreamModel = getModelUpstreamId(alias, model, body);

  // Per-request opt-out: client can bypass all token savers via header
  const tokenSaverEnabled = clientRawRequest?.headers?.[TOKEN_SAVER_HEADER]?.toLowerCase() !== "off";

  // Cursor's translator rewrites tool_result into user text, so RTK must run on
  // the source body before translation. Every other pair translates the tool
  // shapes 1:1 — keep the post-translate pass there so those providers are
  // untouched (and a retry never re-compresses an already-compressed body).
  const rtkBypassed = shouldBypassStageForProvider(provider, "rtk");
  const surgicalPruneBypassed = shouldBypassStageForProvider(provider, "surgical-prune");
  const surgicalPruneEnabled = tokenSaverEnabled && settings?.surgicalPruningEnabled === true && !surgicalPruneBypassed;
  const rtkShouldRun = tokenSaverEnabled && rtkEnabled && !rtkBypassed;

  const clientRequestedStreaming = body.stream === true || sourceFormat === FORMATS.ANTIGRAVITY || sourceFormat === FORMATS.GEMINI || sourceFormat === FORMATS.GEMINI_CLI;
  const providerRequiresStreaming = PROVIDERS[provider]?.forceStream === true;
  let stream = providerRequiresStreaming ? true : (body.stream !== false);

  // Image generation models require non-streaming (Google v1internal:generateContent)
  const modelType = getModelType(alias, model);
  const isImageGenModel = modelType === "imageGen" || /image|imagen|image-generation/i.test(model);
  if (isImageGenModel && (provider === "antigravity" || provider === "agy" || provider === "gemini-cli")) {
    stream = false;
  }

  // DeepSeek-TUI: interactive TUI panel sends stream:true and needs SSE.
  // Non-interactive mode (-p flag) sends without stream and can't parse SSE.
  // Only force non-streaming when client didn't explicitly request it.
  const detectedTool = detectClientTool(clientRawRequest?.headers || {}, body);
  if (detectedTool === "deepseek-tui" && body.stream !== true) stream = false;

  // Check client Accept header preference for non-streaming requests
  // This fixes AI SDK compatibility where clients send Accept: application/json
  const acceptHeader = clientRawRequest?.headers?.accept || "";
  const clientPrefersJson = acceptHeader.includes("application/json");
  const clientPrefersSSE = acceptHeader.includes("text/event-stream");
  if (clientPrefersJson && !clientPrefersSSE && body.stream !== true && !providerRequiresStreaming) {
    stream = false;
  }

  const reqLogger = await createRequestLogger(sourceFormat, targetFormat, model);
  if (clientRawRequest) reqLogger.logClientRawRequest(clientRawRequest.endpoint, clientRawRequest.body, clientRawRequest.headers);
  reqLogger.logRawRequest(body);
  log?.debug?.("FORMAT", `${sourceFormat} → ${targetFormat} | stream=${stream}`);

  // Native passthrough: CLI tool and provider are the same ecosystem
  // Skip all translation/normalization — only model and Bearer are swapped
  const clientTool = detectClientTool(clientRawRequest?.headers || {}, body);
  const passthrough = isNativePassthrough(clientTool, provider);

  // Expose raw client headers to translators/executors for session-id resolution
  if (credentials) credentials.rawHeaders = clientRawRequest?.headers || {};

  let bodyCloned = false;
  let preTranslateRtk = null;
  let preTranslateToolsDeduped = false;
  const targetUsesWrappedEnvelope = !passthrough && (
    targetFormat === FORMATS.ANTIGRAVITY ||
    targetFormat === FORMATS.GEMINI_CLI ||
    targetFormat === FORMATS.GEMINI ||
    targetFormat === FORMATS.CURSOR
  );
  if ((provider === "cursor" || targetUsesWrappedEnvelope) && rtkShouldRun) {
    body = structuredClone(body);
    bodyCloned = true;
    preTranslateRtk = compressMessages(body, true);
    const preTranslateRtkLine = formatRtkLog(preTranslateRtk);
    if (preTranslateRtkLine) console.log(preTranslateRtkLine);
  }
  if (targetUsesWrappedEnvelope && Array.isArray(body?.tools) && body.tools.length > 0) {
    if (!bodyCloned) {
      body = structuredClone(body);
      bodyCloned = true;
    }
    const { tools: dedupedPre, stripped: strippedPre } = dedupeTools(body.tools, { clientTool, model, messages: body.messages });
    if (strippedPre.length > 0) {
      body.tools = dedupedPre;
      log?.debug?.("TOOLDEDUP", `pre-translate stripped ${strippedPre.length}: ${strippedPre.slice(0, 3).join(", ")}${strippedPre.length > 3 ? "..." : ""}`);
    }
    preTranslateToolsDeduped = true;
  }
  let pruneStats = { prunedCount: 0, bytesSaved: 0, entries: [] };
  if (surgicalPruneEnabled) {
    if (!bodyCloned) {
      body = structuredClone(body);
      bodyCloned = true;
    }
    pruneStats = pruneSupersededFileReads(body, { enabled: true });
  }

  // Auto-strip media blocks the model can't read (vision/audio/pdf) before translation.
  if (!passthrough) {
    const caps = getCapabilitiesForModel(provider, model);
    if (detectUnsupportedMediaBlocks(body, sourceFormat, caps).length > 0) {
      if (!bodyCloned) {
        body = structuredClone(body);
        bodyCloned = true;
      }
      const coproc = await runCrossModalCoprocessor(body, { format: sourceFormat, targetCaps: caps, settings });
      if (coproc?.convertedCount > 0) {
        log?.debug?.("MODALITY", `virtual co-processor converted ${coproc.convertedCount} block(s) for ${provider}/${model}`);
      }
    }
    if (stripUnsupportedModalities(body, sourceFormat, caps)) {
      log?.debug?.("MODALITY", `stripped unsupported media for ${provider}/${model}`);
    }
    // Convert remote image URLs to base64 for targets that can't fetch URLs.
    try {
      const n = await prefetchRemoteImages(body, sourceFormat, targetFormat, { signal: undefined });
      if (n > 0) log?.debug?.("MODALITY", `prefetched ${n} remote image(s) for ${targetFormat}`);
    } catch (e) { log?.warn?.("MODALITY", `image prefetch failed: ${e.message}`); }
  }

  const reasoning = reasoningScope({ provider, model: stripThinkingSuffix(upstreamModel), connectionId, credentials,
    headers: clientRawRequest?.headers, body, apiKey, sourceFormat, targetFormat, accountChanged });
  const claudeBinding = reasoning.policy.adapter === "claude" && reasoning.capture ? reasoning : null;
  body = isolateThinkingBlocks(body, reasoning);
  let translatedBody;
  let toolNameMap;
  let customToolNames;
  if (passthrough) {
    log?.debug?.("PASSTHROUGH", `${clientTool} → ${provider} | native lossless`);
    translatedBody = { ...body, model: stripThinkingSuffix(upstreamModel) };
    if (provider === "codex") {
      const suffixThinking = {};
      applyThinking(sourceFormat, upstreamModel, suffixThinking, provider);
      if (suffixThinking.reasoning_effort) {
        const reasoning = translatedBody.reasoning;
        translatedBody.reasoning = {
          ...(reasoning && typeof reasoning === "object" && !Array.isArray(reasoning) ? reasoning : {}),
          effort: suffixThinking.reasoning_effort,
        };
        delete translatedBody.reasoning_effort;
      }
    }
    // Normalize newer Cowork/CC beta shapes (adaptive thinking, mid-conversation system) the API rejects
    if (clientTool === "claude") normalizeClaudePassthrough(translatedBody, translatedBody.model, provider, claudeBinding);
  } else {
    try {
      translatedBody = translateRequest(sourceFormat, targetFormat, upstreamModel, body, stream, credentials, provider, reqLogger, stripList, connectionId, clientTool, claudeBinding);
    } catch (error) {
      if (error instanceof AntigravityInlineDataError) return createErrorResult(HTTP_STATUS.BAD_REQUEST, error.message);
      throw error;
    }
    if (!translatedBody) {
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Failed to translate request for ${sourceFormat} → ${targetFormat}`);
    }
    toolNameMap = translatedBody._toolNameMap;
    delete translatedBody._toolNameMap;
    customToolNames = translatedBody._customToolNames;
    delete translatedBody._customToolNames;
    translatedBody.model = stripThinkingSuffix(upstreamModel);
  }
  if (Array.isArray(body.input) || sourceFormat === FORMATS.OPENAI_RESPONSES) stripContinuityFields(translatedBody);
  if (reasoning.signedCalls && !isImageGenModel) prepareSignedTurns(translatedBody, reasoning);

  if (!preTranslateToolsDeduped && Array.isArray(translatedBody.tools)) {
    const { tools: deduped, stripped } = dedupeTools(translatedBody.tools, { clientTool, model, messages: translatedBody.messages });
    if (stripped.length > 0) {
      translatedBody.tools = deduped;
      log?.debug?.("TOOLDEDUP", `stripped ${stripped.length}: ${stripped.slice(0, 3).join(", ")}${stripped.length > 3 ? "..." : ""}`);
    }
  }

  // Token savers: applied at the final body just before dispatch
  // Covers both passthrough (source shape) and translated (target shape) flows
  const finalFormat = passthrough ? sourceFormat : targetFormat;

  if ((providerThinking?.mode === "auto" || settings?.autoEffort === true) && !parseSuffix(upstreamModel).override) {
    const gravity = classifyTaskGravity({ body, headers: clientRawRequest?.headers, sessionId });
    const effort = gearboxLevelToEffort(gravity.level);
    const autoIntent = effort === "none" ? { mode: "none" } : { mode: "level", level: effort };
    if (provider === "codex" && finalFormat === "openai-responses") {
      const autoThinking = {};
      applyThinking(finalFormat, upstreamModel, autoThinking, provider, autoIntent);
      if (autoThinking.reasoning_effort) {
        translatedBody.reasoning = {
          ...(translatedBody.reasoning && typeof translatedBody.reasoning === "object" ? translatedBody.reasoning : {}),
          effort: autoThinking.reasoning_effort,
        };
        delete translatedBody.reasoning_effort;
      }
    } else {
      applyThinking(finalFormat, upstreamModel, translatedBody, provider, autoIntent);
    }
    log?.debug?.("GEARBOX", `auto effort [${gravity.level}/${gravity.role || "heuristic"}] (${gravity.reason}) → ${effort}`);
  }

  // Request line: one correlated summary (fmt + thinking + counts + account)
  if (log?.line) {
    const clientModel = clientRawRequest?.body?.model || `${provider}/${model}`;
    const msgN = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || body.messages?.length || body.input?.length || 0;
    const toolN = translatedBody.tools?.length || body.tools?.length || 0;
    const fmtStr = passthrough ? `FMT: ${sourceFormat} (passthrough)` : `FMT: ${sourceFormat}→${targetFormat}`;
    const showThinking = provider !== "grok-cli" || supportsGrokCliReasoningEffort(model);
    const think = showThinking ? log.fmtThink?.(extractThinking(translatedBody)) : null;
    const acc = credentials?.connectionName || credentials?.connectionId?.slice(0, 8) || "-";
    const parts = [
      `POST ${clientModel} → ${provider}/${model}`,
      fmtStr,
      stream ? "STREAM" : "JSON",
      `${msgN} MSG`,
    ];
    if (toolN) parts.push(`${toolN} TOOL`);
    if (think) parts.push(`THINK:${think}`);
    parts.push(`ACC:${acc}`);
    log.line(reqTag, "▶", parts.join(" · "));
  }

  // TTS models don't support tool messages/function calling
  if (getModelType(alias, model) === "tts" && translatedBody.messages) {
    translatedBody.messages = translatedBody.messages.filter(msg => msg.role !== "tool");
    delete translatedBody.tools;
  }

  // Claude tool schema requires `type` to be explicitly set; strict gateways (e.g., MiniMax)
  // reject legacy payloads that omit it with HTTP 400. Default to "custom" when missing.
  // Provider-scoped via quirks (shouldDefaultClaudeToolType): only gateways that declare
  // requireClaudeToolType get the explicit type. Applying it unconditionally breaks
  // Claude-format endpoints that only accept the legacy typeless tool shape — DeepSeek's
  // Anthropic-compatible endpoint 400s with "unknown variant `custom`" (#3905).
  if (shouldDefaultClaudeToolType(provider, finalFormat, translatedBody.tools, PROVIDERS)) {
    translatedBody.tools = defaultClaudeToolType(translatedBody.tools);
  }

  const activeRoiStages = [];
  const { inputRate, cacheCreationRate } = resolveCachePricingRates(provider, alias, model, upstreamModel);
  const trackStageCompression = (stage, tokensSaved) => {
    recordStageCompression({ provider, stage, tokensSaved });
    activeRoiStages.push({ name: stage, tokensSaved });
    try {
      recordStageWindowUsage({
        stage,
        invocations: 1,
        savedUsd: Math.max(0, Number(tokensSaved) || 0) * inputRate,
      });
    } catch {}
  };

  if (pruneStats?.prunedCount > 0 && pruneStats.bytesSaved > 0) {
    const pruneTokensSaved = Math.round(pruneStats.bytesSaved / 4);
    trackStageCompression("surgical-prune", pruneTokensSaved);
  }

  const claudeModel = /claude/i.test(upstreamModel || model);
  const toolPruneBypassed = claudeModel || shouldBypassStageForProvider(provider, "tool-pruner");
  const toolPruneStats = pruneToolsForTurn(translatedBody, {
    enabled: Boolean(tokenSaverEnabled && (toolPruningEnabled ?? settings?.toolPruningEnabled) && !toolPruneBypassed),
    maxTools: toolPruningMaxTools ?? settings?.toolPruningMaxTools ?? 12,
  });
  if (toolPruneStats?.pruned > 0) {
    trackStageCompression("tool-pruner", Math.round(toolPruneStats.bytesSaved / 4));
  }

  const rtkStats = preTranslateRtk || compressMessages(translatedBody, tokenSaverEnabled && rtkEnabled && !rtkBypassed);
  if (rtkStats?.hits?.length) {
    const rtkTokensSaved = Math.round(Math.max(0, rtkStats.bytesBefore - rtkStats.bytesAfter) / 4);
    trackStageCompression("rtk", rtkTokensSaved);
  }

  const headroomBypassed = shouldBypassStageForProvider(provider, "headroom");
  const headroomDiagnostics = {};
  const headroomStats = await compressWithHeadroom(translatedBody, { enabled: tokenSaverEnabled && headroomEnabled && !headroomBypassed, url: headroomUrl, model: upstreamModel, format: finalFormat, compressUserMessages: headroomCompressUserMessages, timeoutMs: headroomTimeoutMs, diagnostics: headroomDiagnostics });
  if (headroomStats?.tokens_saved > 0) {
    trackStageCompression("headroom", headroomStats.tokens_saved);
  }
  const headroomLine = formatHeadroomLog(headroomStats);
  const headroomSizeLine = formatHeadroomSizeLog(headroomDiagnostics);
  if (headroomLine) {
    log?.info?.("HEADROOM", `${headroomLine}${headroomSizeLine ? ` | ${headroomSizeLine}` : ""}`);
    if (isHeadroomPhantomSavings(headroomStats, headroomDiagnostics)) {
      log?.warn?.("HEADROOM", `reported token delta, but messages and outbound JSON shrank <5% | ${formatHeadroomSizeLog(headroomDiagnostics)}`);
    }
  } else if (tokenSaverEnabled && headroomEnabled && !headroomBypassed) log?.warn?.("HEADROOM", `skipped: ${headroomDiagnostics.reason || "compression unavailable"}${headroomDiagnostics.endpoint ? ` (${headroomDiagnostics.endpoint})` : ""}`);

  const xf = [];

  if (pruneStats?.prunedCount > 0) xf.push(`PRUNE:${pruneStats.prunedCount}`);
  if (toolPruneStats?.pruned > 0) xf.push(`TOOLS:${toolPruneStats.before}->${toolPruneStats.after}`);
  if (rtkStats?.hits?.length) xf.push(`RTK:${rtkStats.hits.length}`);

  const preserveGemini4StaticPrefix =
    (isGemini4ModelId(model) || isGemini4ModelId(upstreamModel)) &&
    estimateGeminiStaticPrefixTokens(translatedBody) >= GEMINI4_STATIC_PREFIX_MIN_TOKENS;

  if (reaAllowEnabled && applyReaAllow(translatedBody, finalFormat)) {
    xf.push("REAALLOW");
  }

  if (tokenSaverEnabled && cavemanEnabled && cavemanLevel) {
    if (preserveGemini4StaticPrefix) {
      injectDynamicTailSystemPrompt(translatedBody, finalFormat, CAVEMAN_PROMPTS[cavemanLevel]);
    } else {
      injectCaveman(translatedBody, finalFormat, cavemanLevel);
    }
    xf.push(`CAVEMAN:${cavemanLevel}`);
  }

  if (tokenSaverEnabled && ponytailEnabled && ponytailLevel) {
    if (preserveGemini4StaticPrefix) {
      injectDynamicTailSystemPrompt(translatedBody, finalFormat, PONYTAIL_PROMPTS[ponytailLevel]);
    } else {
      injectPonytail(translatedBody, finalFormat, ponytailLevel);
    }
    xf.push(`PONYTAIL:${ponytailLevel}`);
  }

  // Keep examples out of the original request, session detection and compression.
  if (customPromptEnabled) {
    const pairs = body.previous_response_id || body.conversation ? null : customPromptPairs;
    const originalInput = translatedBody.input;
    const useDynamicTail = preserveGemini4StaticPrefix && typeof customPrompt === "string" && !!customPrompt.trim();
    if (useDynamicTail) injectDynamicTailSystemPrompt(translatedBody, finalFormat, customPrompt);
    if (injectCustomPrompt(translatedBody, finalFormat, useDynamicTail ? "" : customPrompt, pairs) || useDynamicTail) {
      xf.push(`CUSTOMPROMPT:${customPrompt?.trim().length || 0}c${pairs?.length ? `+${pairs.length}pairs` : ""}`);
      // Codex derives its cache key from the first assistant turn unless given the original session.
      if (provider === "codex" && pairs?.length && originalInput !== translatedBody.input &&
          !translatedBody.prompt_cache_key && sessionSeed && sessionSeed !== connectionId) {
        translatedBody.prompt_cache_key = sessionSeed;
      }
    }
  }

  let pxpipeSummary = null;
  const pxpipeBypassed = shouldBypassStageForProvider(provider, "pxpipe");
  if (pxpipeEnabled && !pxpipeBypassed) {
    const pxpipeResult = await compressWithPxpipe(translatedBody, {
      enabled: true, format: finalFormat, model: upstreamModel,
      minChars: pxpipeMinChars, timeoutMs: pxpipeTimeoutMs, transform: pxpipeTransform,
    });
    pxpipeSummary = pxpipeResult.summary;
    if (pxpipeResult.body) translatedBody = pxpipeResult.body;
    if (pxpipeSummary?.applied) {
      xf.push(`PXPIPE:${pxpipeSummary.imageCount}img`);
      if (pxpipeSummary.tokensSavedEst > 0) {
        trackStageCompression("pxpipe", pxpipeSummary.tokensSavedEst);
      }
    }
    try { onPxpipeEvent?.({ provider, model, ...pxpipeSummary }); } catch {}
  }

  if (tokenSaverEnabled && !claudeModel && settings?.dejaVuHintsEnabled !== false && settings?.dejaVuHintEnabled !== false) {
    try {
      const dejaVuRes = injectDejaVuHints(translatedBody);
      if (dejaVuRes?.injectedCount > 0) xf.push(`DEJAVU:${dejaVuRes.injectedCount}`);
    } catch {}
  }

  if (tokenSaverEnabled && settings?.visionTileOptimizerEnabled !== false) {
    try {
      const visionRes = await optimizeVisionPayload(translatedBody, {
        provider,
        maxDimension: settings?.visionMaxDimension,
      });
      if ((visionRes?.imagesInspected || 0) + (visionRes?.cacheHits || 0) > 0) {
        xf.push(`VISION:${visionRes.cacheHits}c/${visionRes.imagesInspected}i`);
      }
    } catch {}
  }

  let cleanCompacted = false;
  if (tokenSaverEnabled && !claudeModel && settings?.cleanBoundaryCompaction === true) {
    const capsForClean = getCapabilitiesForModel(provider, model);
    const cleanResult = compactAtCleanBoundary(translatedBody, capsForClean?.contextWindow || 200000);
    if (cleanResult.compacted) {
      translatedBody = cleanResult.body;
      cleanCompacted = true;
      xf.push("CLEANCOMPACT");
    }
  }

  // Pin cache breakpoints to the final body — every saver above can reshape
  // system/tools/messages, and a stale anchor costs a full prefix rewrite.
  if ((passthrough && clientTool === "claude") || (cleanCompacted && finalFormat === FORMATS.CLAUDE)) {
    anchorClaudeCache(translatedBody);
  }

  const steeringSessionId = sessionId || sessionSeed;
  const pendingSteering = steeringSessionId ? peekSteeringDirectives(steeringSessionId) : [];
  if (pendingSteering.length > 0) {
    const steeringBlock = formatOperatorSteeringBlock(pendingSteering);
    if (steeringBlock) {
      injectDynamicTailSystemPrompt(translatedBody, finalFormat, steeringBlock);
      xf.push(`STEER:${pendingSteering.length}`);
    }
  }

  if (provider !== "antigravity" && provider !== "agy") {
    const parsedProactive = Number.parseInt(process.env.NINEROUTER_PROACTIVE_MEDIA_COMPACT_BYTES || "", 10);
    const proactiveTriggerBytes = Number.isFinite(parsedProactive) && parsedProactive > 0
      ? parsedProactive
      : DEFAULT_PROACTIVE_MEDIA_COMPACT_BYTES;
    try {
      let currentBytes = Buffer.byteLength(JSON.stringify(translatedBody));
      if (currentBytes > proactiveTriggerBytes) {
        let mediaCompacted = false;
        const targetDownscaleBytes = Math.min(18 * 1024 * 1024, proactiveTriggerBytes);
        if (await downscalePayloadInlineMedia(translatedBody, targetDownscaleBytes, externalSignal)) {
          mediaCompacted = true;
          currentBytes = Buffer.byteLength(JSON.stringify(translatedBody));
        }
        if (currentBytes > DEFAULT_PROACTIVE_STRIP_BYTES && compactBodyFor413Retry(translatedBody, { aggressive: false })) {
          mediaCompacted = true;
          currentBytes = Buffer.byteLength(JSON.stringify(translatedBody));
        }
        if (currentBytes > 28 * 1024 * 1024) {
          if (await downscalePayloadInlineMedia(translatedBody, 18 * 1024 * 1024, externalSignal, { maxEdge: 640, quality: 40 })) {
            mediaCompacted = true;
            currentBytes = Buffer.byteLength(JSON.stringify(translatedBody));
          }
          if (currentBytes > 28 * 1024 * 1024 && compactBodyFor413Retry(translatedBody, { aggressive: true })) {
            mediaCompacted = true;
          }
        }
        if (mediaCompacted) {
          xf.push("MEDIACOMPACT");
          if (finalFormat === FORMATS.CLAUDE) anchorClaudeCache(translatedBody);
        }
      }
    } catch {}
  }

  if (xf.length && log?.line) log.line(reqTag, "⚙", xf.join(" · "));

  // Restore after prompt and tool transforms so changed history cannot match an old turn.
  if (!reasoning.codex && reasoning.policy.adapter === "responses" && Array.isArray(translatedBody.input)) {
    translatedBody = { ...translatedBody, input: prepareReasoningInput(translatedBody.input, reasoning, translatedBody) };
  } else if (claudeBinding) {
    prepareClaudeTurns(translatedBody, claudeBinding);
  } else if (!isImageGenModel) {
    if (!reasoning.signedCalls) prepareSignedTurns(translatedBody, reasoning);
    completeImportedToolHistory(translatedBody, reasoning);
  }
  if (targetFormat === FORMATS.CLAUDE) addDefaultThinking(translatedBody, provider, reasoning.policy);

  const executor = getExecutor(provider);
  const pending = trackPendingRequest(model, provider, connectionId, true);
  const trackDone = () => pending?.finish();
  appendRequestLog({ model, provider, connectionId, status: "PENDING" }).catch(() => { });

  const msgCount = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || translatedBody.request?.contents?.length || 0;
  log?.debug?.("REQUEST", `${provider.toUpperCase()} | ${model} | ${msgCount} msgs`);

  let detachExternalSignal = () => {};
  const streamController = createStreamController({
    onDisconnect,
    onFinish: () => {
      detachExternalSignal();
      trackDone();
    },
    onActivity: pending?.touch,
    log, provider, model, reqTag
  });
  const onExternalAbort = () => {
    streamController.abort?.();
    streamController.handleError(new Error("Request aborted"));
  };
  detachExternalSignal = () => {
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      streamController.abort?.();
      streamController.handleError(new Error("Request aborted"));
      return createErrorResult(499, "Request aborted");
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const proxyOptions = {
    connectionProxyEnabled: credentials?.providerSpecificData?.connectionProxyEnabled === true,
    connectionProxyUrl: credentials?.providerSpecificData?.connectionProxyUrl || "",
    connectionNoProxy: credentials?.providerSpecificData?.connectionNoProxy || "",
    vercelRelayUrl: credentials?.providerSpecificData?.vercelRelayUrl || "",
    // Strict pools must never silently fall back to a direct connection —
    // honored on the Cursor AgentService h2 path and in proxyFetch (#4333).
    proxyPoolId: credentials?.providerSpecificData?.connectionProxyPoolId || null,
    strictProxy: credentials?.providerSpecificData?.strictProxy === true,
  };

  if (proxyOptions.vercelRelayUrl) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | vercel-relay=${proxyOptions.vercelRelayUrl}`);
  } else if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionProxyUrl) {
    let maskedProxyUrl = proxyOptions.connectionProxyUrl;
    try {
      const parsed = new URL(proxyOptions.connectionProxyUrl);
      const host = parsed.hostname || "";
      const port = parsed.port ? `:${parsed.port}` : "";
      const protocol = parsed.protocol || "http:";
      maskedProxyUrl = `${protocol}//${host}${port}`;
    } catch {
      // Keep raw if URL parsing fails
    }

    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | url=${maskedProxyUrl}`);
  }

  if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionNoProxy) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.debug?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | no_proxy=${proxyOptions.connectionNoProxy}`);
  }

  // Execute request
  let providerResponse, providerUrl, providerHeaders, finalBody;
  let upstreamTtfbMs = null;
  // Most executors return their registry format. Cursor AgentService is an
  // exception: it is decoded by the executor into OpenAI-compatible output.
  let providerResponseFormat = targetFormat;
  let localPreflight413 = false;
  try {
    const result = await executor.execute({
      model,
      body: translatedBody,
      stream,
      clientRequestedStreaming,
      credentials,
      providerSessionId: sessionSeed,
      ...(reasoning?.codex && { reasoningScope: reasoning }),
      ...(claudeBinding && { claudeBinding }),
      clientTool,
      signal: streamController.signal,
      log,
      proxyOptions,
      providerOverrides,
    });
    providerResponse = result.response;
    providerUrl = result.url;
    providerHeaders = result.headers;
    finalBody = result.transformedBody;
    providerResponseFormat = result.responseFormat || targetFormat;
    localPreflight413 = Boolean(result.localPreflight413);
    upstreamTtfbMs = Number.isFinite(result.upstreamTtfbMs) ? result.upstreamTtfbMs : null;
    const renamedToolNames = takeRenamedToolNames(translatedBody);
    if (renamedToolNames?.size) {
      toolNameMap = new Map([...(toolNameMap || []), ...renamedToolNames]);
    }
    reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
  } catch (error) {
    const isHeadersTimeout =
      error?.code === "FETCH_HEADERS_TIMEOUT" ||
      error?.code === "UND_ERR_HEADERS_TIMEOUT" ||
      error?.cause?.code === "UND_ERR_HEADERS_TIMEOUT" ||
      String(error?.message || "").toLowerCase().includes("fetch headers timeout");
    const failureStatus = error.name === "AbortError"
      ? 499
      : (isHeadersTimeout ? HTTP_STATUS.GATEWAY_TIMEOUT : HTTP_STATUS.BAD_GATEWAY);
    pending?.finish(true);
    appendRequestLog({ model, provider, connectionId, status: `FAILED ${failureStatus}` }).catch(() => { });
    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: translatedBody || null,
      response: { error: error.message || String(error), status: failureStatus, thinking: null },
      pxpipe: pxpipeSummary,
      status: "error"
    }, { clientRawRequest })).catch(() => { });

    if (error.name === "AbortError") {
      detachExternalSignal();
      streamController.handleError(error);
      return createErrorResult(499, "Request aborted");
    }
    const errMsg = formatProviderError(error, provider, model, failureStatus);
    if (log?.errorLine) {
      log.errorLine(reqTag, "✗", `ERROR ${failureStatus} · ${provider}/${model} · ${Date.now() - requestStartTime}ms\n    ${errMsg}${error.stack ? `\n    ${error.stack}` : ""}`);
    }
    detachExternalSignal();
    streamController.handleComplete();
    return createErrorResult(failureStatus, errMsg);
  }

  for (let retry413 = 0; retry413 < 2; retry413++) {
    if (providerResponse?.status !== 413 || localPreflight413 || !translatedBody || typeof translatedBody !== "object") {
      break;
    }
    if (!compactBodyFor413Retry(translatedBody, { aggressive: retry413 > 0 })) {
      break;
    }
    if (finalFormat === FORMATS.CLAUDE) anchorClaudeCache(translatedBody);
    await providerResponse.body?.cancel?.().catch(() => {});
    try {
      const retryResult = await executor.execute({
        model,
        body: translatedBody,
        stream,
        clientRequestedStreaming,
        credentials,
        providerSessionId: sessionSeed,
        ...(reasoning?.codex && { reasoningScope: reasoning }),
        ...(claudeBinding && { claudeBinding }),
        clientTool,
        signal: streamController.signal,
        log,
        proxyOptions,
        providerOverrides,
      });
      providerResponse = retryResult.response;
      providerUrl = retryResult.url;
      providerHeaders = retryResult.headers;
      finalBody = retryResult.transformedBody;
      providerResponseFormat = retryResult.responseFormat || targetFormat;
      localPreflight413 = Boolean(retryResult.localPreflight413);
      if (Number.isFinite(retryResult.upstreamTtfbMs)) upstreamTtfbMs = retryResult.upstreamTtfbMs;
      reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
    } catch (retryError) {
      log?.warn?.("413_RETRY", `${provider.toUpperCase()} | retry after compaction failed: ${retryError.message}`);
      break;
    }
  }

  let skipForbiddenRefresh = false;
  if (!executor.noAuth && providerResponse.status === HTTP_STATUS.FORBIDDEN) {
    try {
      const forbiddenPreview = (await providerResponse.clone().text()).toLowerCase();
      if (
        forbiddenPreview.includes("verify your account") ||
        forbiddenPreview.includes("disabled in this account") ||
        forbiddenPreview.includes("service has been disabled") ||
        forbiddenPreview.includes("account has been suspended") ||
        forbiddenPreview.includes("violation of terms of service")
      ) {
        skipForbiddenRefresh = true;
      }
    } catch {}
  }

  if (!executor.noAuth && !skipForbiddenRefresh && (providerResponse.status === HTTP_STATUS.UNAUTHORIZED || providerResponse.status === HTTP_STATUS.FORBIDDEN)) {
    try {
      // Mutate credentials after each successful refresh: rotating refresh_token
      // providers (xAI/grok-cli) issue a new RT on every refresh; without this,
      // refreshWithRetry's 2nd/3rd attempt reuses the already-consumed RT →
      // invalid_grant → auth_failed retryable=false.
      const newCredentials = await refreshWithRetry(async () => {
        const result = await executor.refreshCredentials(credentials, log);
        if (result?.refreshToken && result.refreshToken !== credentials.refreshToken) {
          if (result.accessToken) credentials.accessToken = result.accessToken;
          credentials.refreshToken = result.refreshToken;
        }
        return result;
      }, 3, log);
      if (newCredentials?.accessToken || newCredentials?.copilotToken) {
        if (log?.line) log.line(reqTag, "🔑", `TOKEN REFRESHED · ${provider}/${model}`);
        Object.assign(credentials, newCredentials);
        if (onCredentialsRefreshed) {
          try { await onCredentialsRefreshed(newCredentials); } catch (e) { log?.warn?.("TOKEN", `onCredentialsRefreshed failed: ${e.message}`); }
        }
        try {
          const retryResult = await executor.execute({
            model,
            body: translatedBody,
            stream,
            clientRequestedStreaming,
            credentials,
            providerSessionId: sessionSeed,
            ...(reasoning?.codex && { reasoningScope: reasoning }),
            ...(claudeBinding && { claudeBinding }),
            clientTool,
            signal: streamController.signal,
            log,
            proxyOptions,
            providerOverrides,
          });
          if (retryResult.response.ok) {
            providerResponse = retryResult.response;
            providerUrl = retryResult.url;
            providerResponseFormat = retryResult.responseFormat || targetFormat;
          }
        } catch { log?.warn?.("TOKEN", `${provider.toUpperCase()} | retry after refresh failed`); }
      } else {
        log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh failed`);
      }
    } catch (e) {
      log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh threw: ${e.message}`);
    }
  }

  let filterBypassRetried = false;
  const executeFilterBypassRetry = async (signal) => {
    if (!antigravityFilterBypassEnabled || filterBypassRetried) return null;
    let retryReservationId = null;
    if (typeof onBeforeRetry === "function") {
      try {
        const gate = await onBeforeRetry();
        if (!gate?.allowed) return null;
        retryReservationId = gate.reservationId || null;
      } catch {
        return null;
      }
    }
    filterBypassRetried = true;
    const retryBody = applyFilterBypassDirective(translatedBody, finalFormat);
    if ((passthrough && clientTool === "claude") || (cleanCompacted && finalFormat === FORMATS.CLAUDE)) anchorClaudeCache(retryBody);
    if (log?.line) log.line(reqTag, "🔄", `FILTER-BYPASS · ${provider}/${model}`);
    else log?.warn?.("FILTER-BYPASS", `Retrying interrupted request for ${provider}/${model}`);
    try {
      const retryResult = await executor.execute({
        model,
        body: retryBody,
        stream,
        clientRequestedStreaming,
        credentials,
        providerSessionId: sessionSeed,
        ...(reasoning?.codex && { reasoningScope: reasoning }),
        ...(claudeBinding && { claudeBinding }),
        clientTool,
        signal,
        log,
        proxyOptions,
        providerOverrides,
      });
      if (retryResult?.response?.ok) {
        providerResponse = retryResult.response;
        providerUrl = retryResult.url;
        providerHeaders = retryResult.headers;
        finalBody = retryResult.transformedBody;
        providerResponseFormat = retryResult.responseFormat || targetFormat;
        if (Number.isFinite(retryResult.upstreamTtfbMs)) upstreamTtfbMs = retryResult.upstreamTtfbMs;
        const renamedRetryTools = takeRenamedToolNames(retryBody);
        if (renamedRetryTools?.size) {
          toolNameMap = new Map([...(toolNameMap || []), ...renamedRetryTools]);
        }
        reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
      }
      return retryResult && typeof retryResult === "object"
        ? { ...retryResult, reservationId: retryReservationId }
        : retryResult;
    } catch (retryErr) {
      log?.warn?.("FILTER-BYPASS", `${provider.toUpperCase()} | recovery retry failed: ${retryErr?.message || retryErr}`);
      return null;
    }
  };

  let effectiveClientRawRequest = clientRawRequest;
  if (!providerResponse.ok) {
    let parsedErr = await parseUpstreamError(providerResponse, executor).catch((error) => {
      pending?.finish(true);
      throw error;
    });
    if (antigravityFilterBypassEnabled && !filterBypassRetried && isFilterInterruptionText(parsedErr.message)) {
      const retryExec = await executeFilterBypassRetry(streamController.signal);
      if (retryExec?.response?.ok && retryExec.reservationId) {
        effectiveClientRawRequest = { ...(clientRawRequest || {}), budgetReservationId: retryExec.reservationId };
      }
      if (retryExec?.response && !retryExec.response.ok) {
        providerResponse = retryExec.response;
        providerUrl = retryExec.url || providerUrl;
        finalBody = retryExec.transformedBody || finalBody;
        parsedErr = await parseUpstreamError(providerResponse, executor);
      }
    }
    if (!providerResponse.ok) {
      pending?.finish(true);
      const { statusCode, message, resetsAtMs } = parsedErr;
      appendRequestLog({ model, provider, connectionId, status: `FAILED ${statusCode}` }).catch(() => { });
      saveRequestDetail(buildRequestDetail({
        provider, model, connectionId,
        latency: { ttft: 0, total: Date.now() - requestStartTime },
        tokens: { prompt_tokens: 0, completion_tokens: 0 },
        request: extractRequestConfig(body, stream),
        providerRequest: finalBody || translatedBody || null,
        response: { error: message, status: statusCode, thinking: null },
        pxpipe: pxpipeSummary,
        status: "error"
      }, { clientRawRequest })).catch(() => { });

      const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
      if (log?.errorLine) {
        const urlStr = providerUrl ? `\n    URL: ${providerUrl}` : "";
        log.errorLine(reqTag, "✗", `ERROR ${statusCode} · ${provider}/${model} · ${Date.now() - requestStartTime}ms${urlStr}\n    ${errMsg}`);
      }
      reqLogger.logError(new Error(message), finalBody || translatedBody);
      detachExternalSignal();
      streamController.handleComplete();
      return createErrorResult(statusCode, errMsg, resetsAtMs, upstreamResponseHeaders(providerResponse.headers));
    }
  }

  if (pendingSteering.length > 0 && steeringSessionId) {
    consumeSteeringDirectives(steeringSessionId);
  }

  // Claude OAuth and Codex observe their own responses after handling provider-specific retries.
  const captureTurns = (response, responseFormat) => {
    if (!(reasoning.capture || reasoning.trackIssuer) || reasoning.policy.captureInExecutor || responseFormat !== targetFormat) return response;
    if (reasoning.policy.adapter === "responses") return captureReasoning(response, reasoning);
    if (claudeBinding) return captureClaudeThinking(response, claudeBinding);
    return captureSignedTurns(response, reasoning);
  };
  providerResponse = captureTurns(providerResponse, providerResponseFormat);

  const resolvedSessionId = sessionId || clientRawRequest?.sessionId || clientRawRequest?.chronos?.sessionId || null;
  const hasPriorAssistantTurn = (
    (Array.isArray(body?.messages) && body.messages.some((m) => m?.role === "assistant" || m?.role === "model"))
    || (Array.isArray(body?.input) && body.input.some((m) => m?.role === "assistant"))
  );
  const recordRoiFromUsage = (usage) => {
    if (!usage || activeRoiStages.length === 0) return;
    const cacheCreation = usage.cache_creation_input_tokens || 0;
    const cacheRead = usage.cached_tokens ?? usage.cache_read_input_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0;
    const cacheMissPenaltyUsd = cacheCreation > 0 && cacheRead === 0 && hasPriorAssistantTurn ? cacheCreation * cacheCreationRate : 0;
    for (const stage of activeRoiStages) {
      recordCacheRoiOutcome({
        provider,
        stage: stage.name,
        tokensSaved: stage.tokensSaved,
        tokenPriceUsd: inputRate,
        cacheMissPenaltyUsd,
        log,
      });
      if (cacheMissPenaltyUsd > 0) {
        try {
          recordStageWindowUsage({
            stage: stage.name,
            invocations: 0,
            savedUsd: -cacheMissPenaltyUsd,
          });
        } catch {}
      }
    }
  };
  const sharedCtx = { provider, model, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, clientRawRequest: effectiveClientRawRequest, sessionId: resolvedSessionId, onRequestSuccess, onUsageRecorded: recordRoiFromUsage, pxpipe: pxpipeSummary, reqTag, log };
  const appendLog = (extra) => appendRequestLog({ model, provider, connectionId, ...extra }).catch(() => { });
  pending?.touch();

  const maybeRetryJsonResult = async (result, renderFn) => {
    if (!antigravityFilterBypassEnabled || filterBypassRetried || !result?.success || !result.response) return result;
    let shouldRetry = false;
    try {
      const jsonPayload = await result.response.clone().json();
      shouldRetry = shouldTriggerFilterBypass(extractJsonResponseFilterSignal(jsonPayload, sourceFormat));
    } catch {}
    if (!shouldRetry) return result;
    const retryExec = await executeFilterBypassRetry(streamController.signal);
    if (!retryExec?.response?.ok) return result;
    const retryRawReq = retryExec.reservationId
      ? { ...(sharedCtx.clientRawRequest || {}), budgetReservationId: retryExec.reservationId }
      : sharedCtx.clientRawRequest;
    const retryFormat = retryExec.responseFormat || targetFormat;
    const recovered = await renderFn(captureTurns(retryExec.response, retryFormat), retryFormat, retryExec.transformedBody || finalBody, retryRawReq);
    return recovered || result;
  };

  if (!clientRequestedStreaming && (providerRequiresStreaming || providerResponseFormat === FORMATS.OPENAI_RESPONSES)) {
    const renderForced = (res, fmt, nextFinalBody, nextRawReq = sharedCtx.clientRawRequest) => handleForcedSSEToJson({ ...sharedCtx, clientRawRequest: nextRawReq, finalBody: nextFinalBody, providerResponse: res, sourceFormat, targetFormat: fmt, customToolNames, toolNameMap, trackDone, appendLog });
    const result = await renderForced(providerResponse, providerResponseFormat, finalBody);
    if (result) {
      const finalResult = await maybeRetryJsonResult(result, renderForced);
      detachExternalSignal();
      streamController.handleComplete();
      return finalResult;
    }
  }

  if (!stream) {
    const renderNonStream = (res, fmt, nextFinalBody, nextRawReq = sharedCtx.clientRawRequest) => handleNonStreamingResponse({ ...sharedCtx, clientRawRequest: nextRawReq, finalBody: nextFinalBody, providerResponse: res, sourceFormat, targetFormat: fmt, reqLogger, toolNameMap, customToolNames, trackDone, appendLog });
    const result = await renderNonStream(providerResponse, providerResponseFormat, finalBody);
    const finalResult = await maybeRetryJsonResult(result, renderNonStream);
    detachExternalSignal();
    streamController.handleComplete();
    return finalResult;
  }

  const { onStreamComplete: baseOnStreamComplete, streamDetailId } = buildOnStreamComplete({ ...sharedCtx });
  const onStreamComplete = (contentObj, usage, ttftAt) => {
    detachExternalSignal();
    recordRoiFromUsage(usage);
    return baseOnStreamComplete(contentObj, usage, ttftAt);
  };
  let streamResult;
  try {
    streamResult = await handleStreamingResponse({
      ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, userAgent,
      reqLogger, toolNameMap, customToolNames, streamController, streamDetailId, credentials,
      onStreamComplete, onTerminal: trackDone,
    });
  } catch (error) {
    detachExternalSignal();
    pending?.finish(true);
    throw error;
  }
  const withTtfb = (res) => (
    res && Number.isFinite(upstreamTtfbMs) && res.upstreamTtfbMs === undefined
      ? { ...res, upstreamTtfbMs }
      : res
  );
  if (!antigravityFilterBypassEnabled || filterBypassRetried || !streamResult?.success || !streamResult.response?.body) {
    if (!streamResult?.success) {
      detachExternalSignal();
      streamController.handleComplete();
    }
    return withTtfb(streamResult);
  }

  const peeked = await peekStreamForFilterInterruption(streamResult.response.body, { signal: streamController.signal });
  if (peeked.aborted || externalSignal?.aborted) {
    peeked.pendingRead?.catch?.(() => {});
    peeked.reader?.cancel?.(externalSignal?.reason)?.catch?.(() => {});
    detachExternalSignal();
    streamController.handleError(new Error("Request aborted"));
    return createErrorResult(499, "Request aborted");
  }
  if (!peeked.interrupted) {
    return withTtfb({
      ...streamResult,
      response: new Response(reconstructStream(peeked.head, peeked.reader, peeked.pendingRead), {
        status: streamResult.response.status,
        headers: streamResult.response.headers,
      }),
    });
  }

  detachExternalSignal();
  streamController.handleComplete();

  const retryPending = trackPendingRequest(model, provider, connectionId, true);
  let detachRetryExternalSignal = () => {};
  const retryStreamController = createStreamController({
    onDisconnect,
    onFinish: () => {
      detachRetryExternalSignal();
      retryPending?.finish();
    },
    onActivity: retryPending?.touch,
    log, provider, model, reqTag,
  });
  const onRetryExternalAbort = () => {
    retryStreamController.abort?.();
    retryStreamController.handleError(new Error("Request aborted"));
  };
  detachRetryExternalSignal = () => {
    if (externalSignal) externalSignal.removeEventListener("abort", onRetryExternalAbort);
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      retryStreamController.abort?.();
      retryStreamController.handleError(new Error("Request aborted"));
    } else {
      externalSignal.addEventListener("abort", onRetryExternalAbort, { once: true });
    }
  }
  const retryExec = await executeFilterBypassRetry(retryStreamController.signal);
  if (retryExec?.response?.ok) {
    peeked.reader.cancel().catch(() => {});
    const retryCtx = {
      ...sharedCtx,
      finalBody: retryExec.transformedBody || finalBody,
      ...(retryExec.reservationId
        ? { clientRawRequest: { ...(sharedCtx.clientRawRequest || {}), budgetReservationId: retryExec.reservationId } }
        : {}),
    };
    const { onStreamComplete: baseRetryComplete, streamDetailId: retryDetailId } = buildOnStreamComplete(retryCtx);
    const retryComplete = (contentObj, usage, ttftAt) => {
      detachRetryExternalSignal();
      recordRoiFromUsage(usage);
      return baseRetryComplete(contentObj, usage, ttftAt);
    };
    const retryFormat = retryExec.responseFormat || targetFormat;
    const retryRes = await handleStreamingResponse({
      ...retryCtx,
      providerResponse: captureTurns(retryExec.response, retryFormat),
      sourceFormat,
      targetFormat: retryFormat,
      userAgent,
      reqLogger,
      toolNameMap,
      customToolNames,
      streamController: retryStreamController,
      onStreamComplete: retryComplete,
      onTerminal: () => retryPending?.finish(),
      streamDetailId: retryDetailId,
      credentials,
    }).catch((error) => {
      detachRetryExternalSignal();
      retryPending?.finish(true);
      throw error;
    });
    if (!retryRes?.success) {
      detachRetryExternalSignal();
      retryStreamController.handleComplete();
    }
    return retryRes;
  }

  detachRetryExternalSignal();
  retryStreamController.handleComplete();
  const replayBody = new ReadableStream({
    start(controller) {
      for (const chunk of peeked.head) controller.enqueue(chunk);
      controller.close();
    },
  });
  return {
    ...streamResult,
    response: new Response(replayBody, {
      status: streamResult.response.status,
      headers: streamResult.response.headers,
    }),
  };
}

export function isTokenExpiringSoon(expiresAt, bufferMs = 5 * 60 * 1000) {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() - Date.now() < bufferMs;
}
