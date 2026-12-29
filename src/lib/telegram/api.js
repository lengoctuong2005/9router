import { redactSecretText } from "open-sse/utils/secretRedactor.js";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const MAX_MESSAGE_LEN = 3900;
const MAX_RETRY_AFTER_SEC = 30;
const SAFE_TOKEN_SEGMENT_RE = /^[A-Za-z0-9:_-]+$/;
const SAFE_METHOD_RE = /^[A-Za-z0-9_]+$/;

export function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function trimSafeHtml(html, maxLen = MAX_MESSAGE_LEN) {
  const str = String(html ?? "");
  if (str.length <= maxLen) return str;
  const reserve = Math.min(32, Math.floor(maxLen / 4));
  let cut = str.slice(0, Math.max(1, maxLen - reserve));
  cut = cut.replace(/<[^>]*$/, "").replace(/&[A-Za-z0-9#]*$/, "");
  const stack = [];
  const tagRe = /<\/?([a-zA-Z0-9]+)(?:\s[^>]*)?>/g;
  let match;
  while ((match = tagRe.exec(cut)) !== null) {
    const full = match[0];
    const tag = match[1].toLowerCase();
    if (full.startsWith("</")) {
      const idx = stack.lastIndexOf(tag);
      if (idx !== -1) stack.splice(idx, 1);
    } else if (!full.endsWith("/>")) {
      stack.push(tag);
    }
  }
  const closing = stack.reverse().map((t) => `</${t}>`).join("");
  return (cut + closing).slice(0, maxLen);
}

function rebalancePreTags(chunks) {
  let insidePre = false;
  return chunks.map((chunk) => {
    let text = insidePre ? `<pre>${chunk}` : chunk;
    const opens = (text.match(/<pre>/g) || []).length;
    const closes = (text.match(/<\/pre>/g) || []).length;
    insidePre = opens > closes;
    if (insidePre) text += "</pre>";
    return text;
  });
}

export function chunkMessage(text, maxLen = MAX_MESSAGE_LEN) {
  const str = String(text ?? "");
  if (str.length <= maxLen) return [str];
  const rawChunks = [];
  const stepLimit = Math.max(64, maxLen - 16);
  let remaining = str;
  while (remaining.length > stepLimit) {
    let splitAt = remaining.lastIndexOf("\n", stepLimit);
    if (splitAt < stepLimit * 0.4) splitAt = stepLimit;
    rawChunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n/, "");
  }
  if (remaining.length > 0) rawChunks.push(remaining);
  return rebalancePreTags(rawChunks);
}

export async function callTelegramApi(token, method, payload = {}, opts = {}) {
  const trimmedToken = String(token || "").trim();
  const trimmedMethod = String(method || "").trim();
  if (!SAFE_TOKEN_SEGMENT_RE.test(trimmedToken) || !SAFE_METHOD_RE.test(trimmedMethod)) {
    throw new Error("Invalid Telegram API parameters");
  }
  const url = `${TELEGRAM_API_BASE}/bot${trimmedToken}/${trimmedMethod}`;
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: opts.signal,
    });
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    const wrapped = new Error(redactSecretText(err?.message || "Telegram API request failed"));
    wrapped.name = err?.name || "Error";
    wrapped.code = err?.code;
    throw wrapped;
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    const err = new Error(redactSecretText(data?.description || `Telegram HTTP ${res.status}`));
    err.status = res.status;
    err.errorCode = data?.error_code;
    err.retryAfter = data?.parameters?.retry_after;
    throw err;
  }
  return data.result;
}

export async function sendMessageSafe(token, chatId, text, options = {}) {
  const parseMode = options.parseMode ?? "HTML";
  const replyMarkup = options.replyMarkup;
  const chunks = chunkMessage(text);
  let lastResult = null;
  for (let i = 0; i < chunks.length; i += 1) {
    if (options.authorize && !await options.authorize()) return lastResult;
    const isLast = i === chunks.length - 1;
    const body = {
      chat_id: chatId,
      text: chunks[i],
      disable_web_page_preview: true,
      ...(parseMode ? { parse_mode: parseMode } : {}),
      ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
    };
    try {
      lastResult = await callTelegramApi(token, "sendMessage", body);
    } catch (err) {
      if (err?.status === 429 && err?.retryAfter) {
        const waitMs = Math.min(MAX_RETRY_AFTER_SEC, Math.max(1, Number(err.retryAfter) || 1)) * 1000;
        await new Promise((r) => setTimeout(r, waitMs));
        if (options.authorize && !await options.authorize()) return lastResult;
        lastResult = await callTelegramApi(token, "sendMessage", body);
      } else if (parseMode && /can't parse entities|parse/i.test(err.message)) {
        if (options.authorize && !await options.authorize()) return lastResult;
        const plainBody = {
          chat_id: chatId,
          text: chunks[i].replace(/<[^>]+>/g, ""),
          disable_web_page_preview: true,
          ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
        };
        lastResult = await callTelegramApi(token, "sendMessage", plainBody);
      } else {
        throw err;
      }
    }
  }
  return lastResult;
}

export async function editMessageSafe(token, chatId, messageId, text, options = {}) {
  const parseMode = options.parseMode ?? "HTML";
  const replyMarkup = options.replyMarkup;
  const safeText = parseMode ? trimSafeHtml(text, MAX_MESSAGE_LEN) : String(text ?? "").slice(0, MAX_MESSAGE_LEN);
  const body = {
    chat_id: chatId,
    message_id: messageId,
    text: safeText,
    disable_web_page_preview: true,
    ...(parseMode ? { parse_mode: parseMode } : {}),
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  };
  if (options.authorize && !await options.authorize()) return null;
  try {
    return await callTelegramApi(token, "editMessageText", body);
  } catch (err) {
    if (/message is not modified/i.test(err.message)) return null;
    if (err?.status === 429 && err?.retryAfter) {
      if (options.skipRetryOn429) throw err;
      const waitMs = Math.min(MAX_RETRY_AFTER_SEC, Math.max(1, Number(err.retryAfter) || 1)) * 1000;
      await new Promise((r) => setTimeout(r, waitMs));
      if (options.authorize && !await options.authorize()) return null;
      return await callTelegramApi(token, "editMessageText", body);
    }
    if (parseMode && /can't parse entities|parse/i.test(err.message)) {
      if (options.authorize && !await options.authorize()) return null;
      return await callTelegramApi(token, "editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: safeText.replace(/<[^>]+>/g, ""),
        disable_web_page_preview: true,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }).catch(() => null);
    }
    throw err;
  }
}

export async function sendChatActionSafe(token, chatId, action = "typing") {
  return callTelegramApi(token, "sendChatAction", { chat_id: chatId, action }).catch(() => null);
}

export async function answerCallbackSafe(token, callbackQueryId, text = "") {
  return callTelegramApi(token, "answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text: text.slice(0, 180) } : {}),
  }).catch(() => null);
}
