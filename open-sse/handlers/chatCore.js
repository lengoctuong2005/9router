import { detectFormat, getTargetFormat, resolveTransport } from "../services/provider.js";
import { translateRequest } from "../translator/index.js";
import { applyThinking, extractThinking, parseSuffix, stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";
import { classifyTaskGravity, gearboxLevelToEffort } from "../services/gearbox.js";
import { FORMATS } from "../translator/formats.js";
import { normalizeClaudePassthrough, anchorClaudeCache } from "../translator/formats/claude.js";
import { createStreamController } from "../utils/streamHandler.js";
import { refreshWithRetry } from "../services/tokenRefresh.js";
import { createRequestLogger } from "../utils/requestLogger.js";
import { getModelTargetFormat, getModelSupportedFormats, getModelStrip, getModelUpstreamId, getModelType, PROVIDER_ID_TO_ALIAS } from "../config/providerModels.js";
import { PROVIDERS } from "../config/providers.js";
import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";

function truncateHistoricalText(value, limit = 3000) {
  if (typeof value !== "string" || value.length <= limit) return value;
  const head = Math.floor(limit * 0.65);
  const tail = Math.floor(limit * 0.25);
  return `${value.slice(0, head)}\n...[truncated]...\n${value.slice(-tail)}`;
}

export function compactBodyFor413Retry(body) {
  if (!body || typeof body !== "object") return false;
  let mutated = false;

  if (Array.isArray(body.messages)) {
    const keepCutoff = Math.max(0, body.messages.length - 2);
    for (let i = 0; i < keepCutoff; i++) {
      const msg = body.messages[i];
      if (!msg || typeof msg !== "object") continue;
      if (typeof msg.content === "string") {
        if (msg.content.length > 3000 && (msg.role === "tool" || msg.content.length > 3000)) {
          msg.content = truncateHistoricalText(msg.content, 3000);
          mutated = true;
        }
      } else if (Array.isArray(msg.content)) {
        for (let j = 0; j < msg.content.length; j++) {
          const block = msg.content[j];
          if (!block || typeof block !== "object") continue;
          if (block.type === "image_url" && typeof block.image_url?.url === "string" && block.image_url.url.startsWith("data:")) {
            msg.content[j] = { type: "text", text: "[omitted historical image]" };
            mutated = true;
          } else if ((block.type === "image" || block.type === "document") && block.source?.type === "base64") {
            msg.content[j] = { type: "text", text: `[omitted historical ${block.type}]` };
            mutated = true;
          } else if (block.type === "tool_result") {
            if (typeof block.content === "string" && block.content.length > 3000) {
              block.content = truncateHistoricalText(block.content, 3000);
              mutated = true;
            } else if (Array.isArray(block.content)) {
              for (let k = 0; k < block.content.length; k++) {
                const sub = block.content[k];
                if (!sub || typeof sub !== "object") continue;
                if ((sub.type === "image" || sub.type === "document") && sub.source?.type === "base64") {
                  block.content[k] = { type: "text", text: `[omitted historical ${sub.type}]` };
                  mutated = true;
                } else if (sub.type === "text" && typeof sub.text === "string" && sub.text.length > 3000) {
                  sub.text = truncateHistoricalText(sub.text, 3000);
                  mutated = true;
                }
              }
            }
          } else if (block.type === "text" && typeof block.text === "string" && block.text.length > 3000) {
            block.text = truncateHistoricalText(block.text, 3000);
            mutated = true;
          }
        }
      }
    }
    if (!mutated && body.messages.length > 4) {
      body.messages.splice(1, body.messages.length - 4);
      mutated = true;
    }
  }

  const contents = Array.isArray(body.contents)
    ? body.contents
    : (Array.isArray(body.request?.contents) ? body.request.contents : null);
  if (contents) {
    const keepCutoff = Math.max(0, contents.length - 2);
    for (let i = 0; i < keepCutoff; i++) {
      const parts = contents[i]?.parts;
      if (!Array.isArray(parts)) continue;
      for (let j = 0; j < parts.length; j++) {
        const part = parts[j];
        if (!part || typeof part !== "object") continue;
        if (part.inlineData) {
          parts[j] = { text: "[omitted historical media]" };
          mutated = true;
        } else if (typeof part.text === "string" && part.text.length > 3000) {
          part.text = truncateHistoricalText(part.text, 3000);
          mutated = true;
        } else if (part.functionResponse?.response != null) {
          if (typeof part.functionResponse.response === "string" && part.functionResponse.response.length > 3000) {
            part.functionResponse.response = truncateHistoricalText(part.functionResponse.response, 3000);
            mutated = true;
          } else if (typeof part.functionResponse.response === "object") {
            const serialized = JSON.stringify(part.functionResponse.response);
            if (serialized.length > 3000) {
              part.functionResponse.response = { result: truncateHistoricalText(serialized, 3000) };
              mutated = true;
            }
          }
        }
      }
    }
    if (!mutated && contents.length > 4) {
      contents.splice(1, contents.length - 4);
      mutated = true;
    }
  }

  return mutated;
}
import { upstreamResponseHeaders } from "../utils/upstreamHeaders.js";
import { HTTP_STATUS, TOKEN_SAVER_HEADER } from "../config/runtimeConfig.js";
import { handleBypassRequest } from "../utils/bypassHandler.js";
import { trackPendingRequest, appendRequestLog, saveRequestDetail } from "@/lib/usageDb.js";
import { getExecutor } from "../executors/index.js";
import { supportsGrokCliReasoningEffort } from "../config/grokCli.js";
import { buildRequestDetail, extractRequestConfig } from "./chatCore/requestDetail.js";
import { handleForcedSSEToJson } from "./chatCore/sseToJsonHandler.js";
import { handleNonStreamingResponse } from "./chatCore/nonStreamingHandler.js";
import { handleStreamingResponse, buildOnStreamComplete } from "./chatCore/streamingHandler.js";
import { detectClientTool, isNativePassthrough } from "../utils/clientDetector.js";
import { dedupeTools } from "../utils/toolDeduper.js";
import { takeRenamedToolNames } from "../utils/opencodeFingerprint.js";
import { injectCaveman } from "../rtk/caveman.js";
import { injectPonytail } from "../rtk/ponytail.js";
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
import { optimizeVisionPayload } from "../rtk/visionTileOptimizer.js";
import { injectDejaVuHints } from "../rtk/dejaVuHint.js";
import { compressWithHeadroom, formatHeadroomLog, formatHeadroomSizeLog, isHeadroomPhantomSavings } from "../rtk/headroom.js";
import { compressWithPxpipe } from "../rtk/pxpipe.js";
import { recordStageCompression, recordCacheRoiOutcome, shouldBypassStageForProvider } from "../rtk/cacheRoi.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { detectUnsupportedMediaBlocks, runCrossModalCoprocessor } from "../services/capacityAdapter.js";
import { compactAtCleanBoundary } from "../services/cleanBoundaryCompact.js";
import { injectDynamicTailSystemPrompt } from "../rtk/systemInject.js";
import { consumeSteeringDirectives, formatOperatorSteeringBlock, peekSteeringDirectives } from "../services/runtimeSteering.js";
import { stripUnsupportedModalities } from "../translator/concerns/modality.js";
import { prefetchRemoteImages } from "../translator/concerns/prefetch.js";
import { defaultClaudeToolType, shouldDefaultClaudeToolType } from "../translator/concerns/toolCall.js";
import { resolveSessionId } from "../utils/sessionManager.js";

/**
 * Core chat handler - shared between SSE and Worker
 * @param {object} options.body - Request body
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {string} options.sourceFormatOverride - Override detected source format (e.g. "openai-responses")
 */
/**
 * Remove translator-internal continuity fields from the outbound upstream
 * body. The Responses→Chat request translator stashes reasoning
 * `encrypted_content` on assistant messages so a later openai→responses
 * round-trip can restore the store=false continuity blob; that stash must
 * never reach an upstream provider. Chat-native proxies reject the unknown
 * assistant-message field and answer every turn with a literal "400" body
 * (observed with multi-turn Codex sessions via OpenAI-compatible nodes).
 */
export function stripContinuityFields(body) {
  if (!body || !Array.isArray(body.messages)) return body;
  for (const msg of body.messages) {
    if (msg && typeof msg === "object") {
      delete msg.encrypted_content;
      delete msg.reasoning_encrypted_content;
    }
  }
  return body;
}

export async function handleChatCore({ body, modelInfo, credentials, log, onCredentialsRefreshed, onRequestSuccess, onDisconnect, onBeforeRetry, clientRawRequest, sessionId, connectionId, userAgent, apiKey, ccFilterNaming, rtkEnabled, headroomEnabled, headroomUrl, headroomCompressUserMessages, headroomTimeoutMs, cavemanEnabled, cavemanLevel, ponytailEnabled, ponytailLevel, customPromptEnabled, customPrompt, reaAllowEnabled, antigravityFilterBypassEnabled, pxpipeEnabled, pxpipeMinChars, pxpipeTimeoutMs, pxpipeTransform, onPxpipeEvent, sourceFormatOverride, providerThinking, providerOverrides, settings = {}, signal: externalSignal }) {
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
    if (clientTool === "claude") normalizeClaudePassthrough(translatedBody, translatedBody.model);
  } else {
    translatedBody = translateRequest(sourceFormat, targetFormat, upstreamModel, body, stream, credentials, provider, reqLogger, stripList, connectionId, clientTool);
    if (!translatedBody) {
      trackPendingRequest(model, provider, connectionId, false, true);
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Failed to translate request for ${sourceFormat} → ${targetFormat}`);
    }
    toolNameMap = translatedBody._toolNameMap;
    delete translatedBody._toolNameMap;
    customToolNames = translatedBody._customToolNames;
    delete translatedBody._customToolNames;
    translatedBody.model = stripThinkingSuffix(upstreamModel);
    stripContinuityFields(translatedBody);
  }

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

  if (pruneStats?.prunedCount > 0 && pruneStats.bytesSaved > 0) {
    const pruneTokensSaved = Math.round(pruneStats.bytesSaved / 4);
    recordStageCompression({ provider, stage: "surgical-prune", tokensSaved: pruneTokensSaved });
    activeRoiStages.push({ name: "surgical-prune", tokensSaved: pruneTokensSaved });
  }

  // RTK: compress tool_result content. Skipped when already done pre-translate.
  const rtkStats = preTranslateRtk || compressMessages(translatedBody, tokenSaverEnabled && rtkEnabled && !rtkBypassed);
  if (rtkStats?.hits?.length) {
    const rtkTokensSaved = Math.round(Math.max(0, rtkStats.bytesBefore - rtkStats.bytesAfter) / 4);
    recordStageCompression({ provider, stage: "rtk", tokensSaved: rtkTokensSaved });
    activeRoiStages.push({ name: "rtk", tokensSaved: rtkTokensSaved });
  }

  // Headroom: optional external proxy compression; fail open if proxy is absent.
  const headroomBypassed = shouldBypassStageForProvider(provider, "headroom");
  const headroomDiagnostics = {};
  const headroomStats = await compressWithHeadroom(translatedBody, { enabled: tokenSaverEnabled && headroomEnabled && !headroomBypassed, url: headroomUrl, model: upstreamModel, format: finalFormat, compressUserMessages: headroomCompressUserMessages, timeoutMs: headroomTimeoutMs, diagnostics: headroomDiagnostics });
  if (headroomStats?.tokens_saved > 0) {
    recordStageCompression({ provider, stage: "headroom", tokensSaved: headroomStats.tokens_saved });
    activeRoiStages.push({ name: "headroom", tokensSaved: headroomStats.tokens_saved });
  }
  const headroomLine = formatHeadroomLog(headroomStats);
  const headroomSizeLine = formatHeadroomSizeLog(headroomDiagnostics);
  if (headroomLine) {
    log?.info?.("HEADROOM", `${headroomLine}${headroomSizeLine ? ` | ${headroomSizeLine}` : ""}`);
    if (isHeadroomPhantomSavings(headroomStats, headroomDiagnostics)) {
      log?.warn?.("HEADROOM", `reported token delta, but messages and outbound JSON shrank <5% | ${formatHeadroomSizeLog(headroomDiagnostics)}`);
    }
  } else if (tokenSaverEnabled && headroomEnabled && !headroomBypassed) log?.warn?.("HEADROOM", `skipped: ${headroomDiagnostics.reason || "compression unavailable"}${headroomDiagnostics.endpoint ? ` (${headroomDiagnostics.endpoint})` : ""}`);

  // Token-saver flags accumulator for the single "⚙" log line below.
  const xf = [];

  if (pruneStats?.prunedCount > 0) xf.push(`PRUNE:${pruneStats.prunedCount}`);
  if (rtkStats?.hits?.length) xf.push(`RTK:${rtkStats.hits.length}`);

  // REA allow: strip built-in security-policy paragraphs, then inject REA guidance for every client.
  if (reaAllowEnabled && applyReaAllow(translatedBody, finalFormat)) {
    xf.push("REAALLOW");
  }

  // Caveman: inject terse-style system prompt
  if (tokenSaverEnabled && cavemanEnabled && cavemanLevel) {
    injectCaveman(translatedBody, finalFormat, cavemanLevel);
    xf.push(`CAVEMAN:${cavemanLevel}`);
  }

  // Ponytail: inject lazy-senior-dev system prompt
  if (tokenSaverEnabled && ponytailEnabled && ponytailLevel) {
    injectPonytail(translatedBody, finalFormat, ponytailLevel);
    xf.push(`PONYTAIL:${ponytailLevel}`);
  }

  // Custom prompt: user-authored instruction, independent of the savers above
  if (customPromptEnabled && injectCustomPrompt(translatedBody, finalFormat, customPrompt)) {
    xf.push(`CUSTOMPROMPT:${customPrompt.trim().length}c`);
  }

  // PXPIPE: image bulky context (Claude-format bodies only), last saver before dispatch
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
        recordStageCompression({ provider, stage: "pxpipe", tokensSaved: pxpipeSummary.tokensSavedEst });
        activeRoiStages.push({ name: "pxpipe", tokensSaved: pxpipeSummary.tokensSavedEst });
      }
    }
    try { onPxpipeEvent?.({ provider, model, ...pxpipeSummary }); } catch { /* stats must not break requests */ }
  }

  if (tokenSaverEnabled && settings?.dejaVuHintsEnabled !== false && settings?.dejaVuHintEnabled !== false) {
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
  if (tokenSaverEnabled && settings?.cleanBoundaryCompaction === true) {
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

  if (xf.length && log?.line) log.line(reqTag, "⚙", xf.join(" · "));

  const executor = getExecutor(provider);
  trackPendingRequest(model, provider, connectionId, true);
  appendRequestLog({ model, provider, connectionId, status: "PENDING" }).catch(() => { });

  const msgCount = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || translatedBody.request?.contents?.length || 0;
  log?.debug?.("REQUEST", `${provider.toUpperCase()} | ${model} | ${msgCount} msgs`);

  let detachExternalSignal = () => {};
  const streamController = createStreamController({
    onDisconnect: (reason) => {
      detachExternalSignal();
      trackPendingRequest(model, provider, connectionId, false);
      if (onDisconnect) onDisconnect(reason);
    },
    onError: () => {
      detachExternalSignal();
      trackPendingRequest(model, provider, connectionId, false);
    },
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
      credentials,
      providerSessionId: sessionSeed,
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
    trackPendingRequest(model, provider, connectionId, false, true);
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

  if (providerResponse?.status === 413 && !localPreflight413 && translatedBody && typeof translatedBody === "object") {
    if (compactBodyFor413Retry(translatedBody)) {
      await providerResponse.body?.cancel?.().catch(() => {});
      try {
        const retryResult = await executor.execute({
          model,
          body: translatedBody,
          stream,
          credentials,
          providerSessionId: sessionSeed,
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
        if (Number.isFinite(retryResult.upstreamTtfbMs)) upstreamTtfbMs = retryResult.upstreamTtfbMs;
        reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
      } catch (retryError) {
        log?.warn?.("413_RETRY", `${provider.toUpperCase()} | retry after compaction failed: ${retryError.message}`);
      }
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
            credentials,
            providerSessionId: sessionSeed,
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
        credentials,
        providerSessionId: sessionSeed,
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
    let parsedErr = await parseUpstreamError(providerResponse, executor);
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
      trackPendingRequest(model, provider, connectionId, false, true);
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

  let pendingDone = false;
  const resolvedSessionId = sessionId || clientRawRequest?.sessionId || clientRawRequest?.chronos?.sessionId || null;
  const hasPriorAssistantTurn = (
    (Array.isArray(body?.messages) && body.messages.some((m) => m?.role === "assistant" || m?.role === "model"))
    || (Array.isArray(body?.input) && body.input.some((m) => m?.role === "assistant"))
  );
  const recordRoiFromUsage = (usage) => {
    if (!usage || activeRoiStages.length === 0) return;
    const cacheCreation = usage.cache_creation_input_tokens || 0;
    const cacheMissPenaltyUsd = cacheCreation > 0 && hasPriorAssistantTurn ? cacheCreation * 0.00000375 : 0;
    for (const stage of activeRoiStages) {
      recordCacheRoiOutcome({
        provider,
        stage: stage.name,
        tokensSaved: stage.tokensSaved,
        cacheMissPenaltyUsd,
        log,
      });
    }
  };
  const sharedCtx = { provider, model, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, clientRawRequest: effectiveClientRawRequest, sessionId: resolvedSessionId, onRequestSuccess, onUsageRecorded: recordRoiFromUsage, pxpipe: pxpipeSummary, reqTag, log };
  const appendLog = (extra) => appendRequestLog({ model, provider, connectionId, ...extra }).catch(() => { });
  const trackDone = () => {
    if (pendingDone) return;
    pendingDone = true;
    trackPendingRequest(model, provider, connectionId, false);
  };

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
    const recovered = await renderFn(retryExec.response, retryExec.responseFormat || targetFormat, retryExec.transformedBody || finalBody, retryRawReq);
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
  const streamResult = await handleStreamingResponse({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, userAgent, reqLogger, toolNameMap, customToolNames, streamController, onStreamComplete, streamDetailId, credentials });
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

  let detachRetryExternalSignal = () => {};
  const retryStreamController = createStreamController({
    onDisconnect: (reason) => {
      detachRetryExternalSignal();
      trackDone();
      if (onDisconnect) onDisconnect(reason);
    },
    onError: () => {
      detachRetryExternalSignal();
      trackDone();
    },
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
    const retryRes = await handleStreamingResponse({
      ...retryCtx,
      providerResponse: retryExec.response,
      sourceFormat,
      targetFormat: retryExec.responseFormat || targetFormat,
      userAgent,
      reqLogger,
      toolNameMap,
      customToolNames,
      streamController: retryStreamController,
      onStreamComplete: retryComplete,
      streamDetailId: retryDetailId,
      credentials,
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
