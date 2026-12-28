import { redactSecretText } from "open-sse/utils/secretRedactor.js";
import { sanitizeTelegramOutput } from "./security";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const MAX_MESSAGE_LEN = 3900;

export function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function chunkMessage(text, maxLen = MAX_MESSAGE_LEN) {
  const str = String(text ?? "");
  if (str.length <= maxLen) return [str];
  const chunks = [];
  let remaining = str;
  while (remaining.length > maxLen) {
    let splitAt = remaining.lastIndexOf("\n", maxLen);
    if (splitAt < maxLen * 0.4) splitAt = maxLen;
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n/, "");
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

export async function callTelegramApi(token, method, payload = {}, opts = {}) {
  const url = `${TELEGRAM_API_BASE}/bot${token}/${method}`;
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
  const chunks = chunkMessage(sanitizeTelegramOutput(text, token));
  let lastResult = null;
  for (let i = 0; i < chunks.length; i += 1) {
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
      if (parseMode && /can't parse entities|parse/i.test(err.message)) {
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
  const safeText = sanitizeTelegramOutput(text, token).slice(0, MAX_MESSAGE_LEN);
  const body = {
    chat_id: chatId,
    message_id: messageId,
    text: safeText,
    disable_web_page_preview: true,
    ...(parseMode ? { parse_mode: parseMode } : {}),
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  };
  try {
    return await callTelegramApi(token, "editMessageText", body);
  } catch (err) {
    if (/message is not modified/i.test(err.message)) return null;
    if (parseMode && /can't parse entities|parse/i.test(err.message)) {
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
