import { createHash } from "node:crypto";

export const ANTIGRAVITY_429_ATTEMPTS_DEFAULT = 2;
const ANTIGRAVITY_429_ATTEMPTS_MAX = 12;
export const REFUSAL_BLOCK_BASE_MS = 2 * 60 * 1000;
export const REFUSAL_BLOCK_MAX_MS = 30 * 60 * 1000;
export const ANTIGRAVITY_REFUSAL_REPLAY_MARKER = "9Router is not resending this content-refused request to Antigravity";

const MAX_ENTRIES = 500;
const BASE_BLOCK_MS = REFUSAL_BLOCK_BASE_MS;
const MAX_BLOCK_MS = 15 * 60 * 1000;
const STRIKE_WINDOW_MS = 60 * 60 * 1000;

const DETAIL_FREE_429_REGEX = /resource\s+has\s+been\s+exhausted|resource_exhausted/i;
const RESET_HINT_REGEX = /quotaresettimestamp|retrydelay|reset\s+(?:after|in)\s+\d|quota_exhausted|daily\s+limit|exhausted\s+your\s+capacity|free\s+tier|individual\s+quota/i;

const requestBudgets = new WeakMap();
const refusals = new Map();

export function getAntigravity429AttemptBudget(env = process.env) {
  const raw = Number.parseInt(String(env.ANTIGRAVITY_MAX_429_ATTEMPTS ?? ""), 10);
  if (!Number.isFinite(raw) || raw < 1) return ANTIGRAVITY_429_ATTEMPTS_DEFAULT;
  return Math.min(raw, ANTIGRAVITY_429_ATTEMPTS_MAX);
}

export function getAntigravity429RequestBudget(body) {
  if (!body || typeof body !== "object") {
    return { max: getAntigravity429AttemptBudget(), count: 0 };
  }
  let budget = requestBudgets.get(body);
  if (!budget) {
    budget = { max: getAntigravity429AttemptBudget(), count: 0 };
    requestBudgets.set(body, budget);
  }
  return budget;
}

export function isDetailFreeAntigravity429(status, errorText, resetsAtMs = null) {
  if (Number(status) !== 429 || resetsAtMs) return false;
  const text = typeof errorText === "string"
    ? errorText
    : (errorText ? JSON.stringify(errorText) : "");
  if (!text || !DETAIL_FREE_429_REGEX.test(text)) return false;
  return !RESET_HINT_REGEX.test(text);
}

export function fingerprintAntigravityRequest(accountId, envelope) {
  if (!envelope || typeof envelope !== "object") return null;
  const request = envelope.request && typeof envelope.request === "object" ? envelope.request : {};
  const material = JSON.stringify([
    accountId || null,
    envelope.model ?? null,
    request.systemInstruction ?? null,
    request.contents ?? null,
    request.tools ?? null,
    request.toolConfig ?? null,
    request.generationConfig ?? null,
  ]);
  return createHash("sha256").update(material).digest("hex");
}

export function fingerprintAntigravityRequestBody(provider, model, body) {
  const providerFamily = provider === "antigravity" || provider === "agy"
    ? "antigravity"
    : String(provider || "");
  const src = body && typeof body === "object" ? body : {};
  const nested = src.request && typeof src.request === "object" ? src.request : null;
  const system = src.system
    ?? src.systemInstruction
    ?? src.system_instruction
    ?? src.instructions
    ?? nested?.systemInstruction
    ?? nested?.system_instruction
    ?? null;
  const messages = src.messages ?? src.contents ?? src.input ?? nested?.contents ?? null;
  const tools = src.tools ?? nested?.tools ?? null;
  const toolChoice = src.tool_choice ?? src.toolConfig ?? nested?.toolConfig ?? null;
  const material = JSON.stringify([providerFamily, model ?? null, system, messages, tools, toolChoice]);
  return createHash("sha256").update(material).digest("hex");
}

export function fingerprintAntigravityFamilyBody(provider, body) {
  return fingerprintAntigravityRequestBody(provider, null, body);
}

function pruneRefusals(now) {
  for (const [key, entry] of refusals) {
    if (entry.blockedUntil + STRIKE_WINDOW_MS < now) refusals.delete(key);
  }
  while (refusals.size > MAX_ENTRIES) {
    const oldest = refusals.keys().next().value;
    if (oldest === undefined) break;
    refusals.delete(oldest);
  }
}

export function getActiveAntigravityRefusal(fingerprint, now = Date.now()) {
  if (!fingerprint) return null;
  const entry = refusals.get(fingerprint);
  if (!entry || entry.blockedUntil <= now) return null;
  return {
    remainingMs: entry.blockedUntil - now,
    strikes: entry.strikes,
    blockedUntil: entry.blockedUntil,
  };
}

export function rememberAntigravity429Refusal(key, upstreamHintMs, now = Date.now()) {
  if (!key) return null;
  const previous = refusals.get(key);
  const strikes = previous && previous.blockedUntil + STRIKE_WINDOW_MS >= now
    ? previous.strikes + 1
    : 1;
  const blockMs = typeof upstreamHintMs === "number" && Number.isFinite(upstreamHintMs) && upstreamHintMs > 0
    ? Math.min(upstreamHintMs, REFUSAL_BLOCK_MAX_MS)
    : Math.min(REFUSAL_BLOCK_BASE_MS * (2 ** (strikes - 1)), REFUSAL_BLOCK_MAX_MS);
  const blockedUntil = now + blockMs;
  refusals.delete(key);
  refusals.set(key, { blockedUntil, strikes });
  pruneRefusals(now);
  return { blockMs, strikes, blockedUntil };
}

export function rememberAntigravityContentRefusal(fingerprint, now = Date.now()) {
  if (!fingerprint) return null;
  const previous = refusals.get(fingerprint);
  const strikes = previous && previous.blockedUntil + STRIKE_WINDOW_MS >= now
    ? previous.strikes + 1
    : 1;
  const blockMs = Math.min(BASE_BLOCK_MS * (2 ** (strikes - 1)), MAX_BLOCK_MS);
  const blockedUntil = now + blockMs;
  refusals.delete(fingerprint);
  refusals.set(fingerprint, { blockedUntil, strikes });
  pruneRefusals(now);
  return { blockMs, strikes, blockedUntil };
}

export function buildAntigravityRefusalReplayResponse(refusal) {
  const seconds = Math.max(1, Math.ceil((refusal?.remainingMs || 0) / 1000));
  const strikes = refusal?.strikes || 1;
  const message = `Antigravity refused this request with 429 RESOURCE_EXHAUSTED; ${ANTIGRAVITY_REFUSAL_REPLAY_MARKER} for another ${seconds}s (repeat ${strikes}). Adjust the request or use another provider.`;
  return new Response(
    JSON.stringify({
      error: {
        message,
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
        status: "RESOURCE_EXHAUSTED",
      },
    }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Retry-After": String(seconds),
      },
    }
  );
}

export function isAntigravityRefusalReplay(status, errorMessage) {
  return status === 429 && typeof errorMessage === "string" && errorMessage.includes(ANTIGRAVITY_REFUSAL_REPLAY_MARKER);
}

export function resetAntigravity429GuardForTests() {
  refusals.clear();
}
