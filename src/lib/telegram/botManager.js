import crypto from "node:crypto";
import fs from "node:fs";
import { getSettings, updateSettings } from "@/lib/localDb";
import { getRecentLogs } from "@/lib/usageDb";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";
import {
  callTelegramApi,
  sendMessageSafe,
  editMessageSafe,
  sendChatActionSafe,
  answerCallbackSafe,
  escapeHtml,
} from "./api";
import {
  formatUsageOverview,
  formatUsageDetails,
  formatRequestLogs,
  formatRequestById,
  formatQuotaReport,
} from "./reports";
import { PersistentClaudeBridge } from "./claudeBridge";
import { PersistentTerminalManager } from "./terminalManager";
import { withTelegramSettingsLock } from "./security";

const PAIR_TTL_MS = 10 * 60 * 1000;
const PAIR_MAX_ATTEMPTS = 5;
const TERM_FLUSH_MS = 700;
const CLAUDE_EDIT_MS = 1200;

function getState() {
  if (!globalThis.__9routerTelegramBot) {
    globalThis.__9routerTelegramBot = {
      running: false,
      starting: false,
      generation: 0,
      abortController: null,
      offset: 0,
      botInfo: null,
      lastError: null,
      startedAt: null,
      chatModes: new Map(),
      pairing: null,
      claude: new PersistentClaudeBridge(),
      terminal: new PersistentTerminalManager(),
      termUnsub: null,
      termFlushTimer: null,
      termPendingText: "",
      termActiveChatId: null,
      termOwnerChatId: null,
      termLiveMsgId: null,
      termLiveSnapshot: "",
    };
  }
  return globalThis.__9routerTelegramBot;
}

export function isPrivateSender(chat, sender) {
  return chat?.type === "private" && Boolean(chat.id) && String(sender?.id || "") === String(chat.id);
}

function normalizeChatIdList(raw) {
  if (!Array.isArray(raw)) return [];
  return Array.from(new Set(raw.map((v) => String(v).trim()).filter(Boolean)));
}

function getAllowedChatIds(settings) {
  const fromDb = normalizeChatIdList(settings?.telegramAllowedChatIds);
  const fromEnv = String(process.env.TELEGRAM_ALLOWED_CHAT_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return new Set([...fromDb, ...fromEnv]);
}

function resolveBotToken(settings) {
  const dbToken = typeof settings?.telegramBotToken === "string" ? settings.telegramBotToken.trim() : "";
  if (dbToken) return dbToken;
  return String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
}

function timingSafeMatch(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function generatePairingCode() {
  const st = getState();
  const code = crypto.randomBytes(16).toString("hex").toUpperCase();
  st.pairing = {
    code,
    expiresAt: Date.now() + PAIR_TTL_MS,
  };
  return st.pairing;
}

export function getActivePairingCode() {
  const st = getState();
  if (!st.pairing) return null;
  if (Date.now() > st.pairing.expiresAt) {
    st.pairing = null;
    return null;
  }
  return st.pairing;
}

function buildMainMenuMarkup(mode) {
  return {
    inline_keyboard: [
      [
        { text: "Usage", callback_data: "usage:today" },
        { text: "Details", callback_data: "details:7d" },
        { text: "Quota", callback_data: "quota:all:1" },
      ],
      [
        { text: "Requests", callback_data: "req:1" },
        { text: "Status", callback_data: "sys:status" },
      ],
      [
        { text: mode === "claude" ? "[Claude: ON]" : "Claude Mode", callback_data: "mode:claude" },
        { text: mode === "terminal" ? "[Terminal: ON]" : "Terminal Mode", callback_data: "mode:terminal" },
      ],
    ],
  };
}

function buildHelpText(mode) {
  return [
    `<b>9Router Telegram Control</b>`,
    `Active mode: <b>${escapeHtml(mode.toUpperCase())}</b>`,
    "",
    "<b>Monitoring:</b>",
    "<code>/usage [today|24h|7d|30d|all]</code> — Usage overview",
    "<code>/details [today|7d|30d]</code> — Account, key &amp; endpoint breakdown",
    "<code>/quota [provider]</code> — Live provider quota",
    "<code>/req [page|id]</code> — Request history &amp; single request detail",
    "<code>/logs [n]</code> — Recent gateway log lines",
    "<code>/status</code> — Bot, Claude &amp; Terminal status",
    "",
    "<b>Always-On Claude:</b>",
    "<code>/claude [prompt]</code> — Switch to Claude chat mode (or run prompt)",
    "<code>/c &lt;prompt&gt;</code> — Send prompt to persistent Claude",
    "<code>/claude_stop</code> | <code>/claude_reset</code> | <code>/claude_status</code>",
    "",
    "<b>Interactive Terminal:</b>",
    "<code>/term [cmd]</code> — Switch to Terminal input mode (or run command)",
    "<code>/sh &lt;cmd&gt;</code> — Run command in persistent terminal",
    "<code>/ctrlc</code> | <code>/ctrld</code> | <code>/term_reset</code> | <code>/term_status</code>",
  ].join("\n");
}

function ensureTerminalListener(token) {
  const st = getState();
  if (st.termUnsub) return;
  st.termUnsub = st.terminal.onOutput((chunk) => {
    if (!st.termActiveChatId) return;
    st.termPendingText += chunk;
    if (st.termFlushTimer) return;
    st.termFlushTimer = setTimeout(() => {
      flushTerminalOutput(token).catch(() => {});
    }, TERM_FLUSH_MS);
  });
}

async function flushTerminalOutput(token) {
  const st = getState();
  st.termFlushTimer = null;
  const chatId = st.termActiveChatId;
  const generation = st.generation;
  if (!chatId || !st.termPendingText) return;
  const settings = await getSettings();
  if (!st.running || st.generation !== generation || st.termActiveChatId !== chatId || settings.telegramTerminalEnabled === false || !getAllowedChatIds(settings).has(chatId)) {
    st.termPendingText = "";
    return;
  }
  const tail = st.terminal.getTail(3300);
  st.termPendingText = "";
  const formatted = `<b>Terminal</b>\n<pre>${escapeHtml(tail || "(empty)")}</pre>`;
  if (formatted === st.termLiveSnapshot) return;
  st.termLiveSnapshot = formatted;

  const markup = {
    inline_keyboard: [[
      { text: "Ctrl+C", callback_data: "term:ctrlc" },
      { text: "Reset", callback_data: "term:reset" },
      { text: "Claude Mode", callback_data: "mode:claude" },
    ]],
  };

  if (st.termLiveMsgId) {
    try {
      await editMessageSafe(token, chatId, st.termLiveMsgId, formatted, { replyMarkup: markup });
      return;
    } catch {
      st.termLiveMsgId = null;
    }
  }
  const sent = await sendMessageSafe(token, chatId, formatted, { replyMarkup: markup });
  if (sent?.message_id) st.termLiveMsgId = sent.message_id;
}

async function handleClaudePrompt(token, chatId, promptText) {
  const st = getState();
  const generation = st.generation;
  const settings = await getSettings();
  if (settings.telegramClaudeEnabled === false) {
    await sendMessageSafe(token, chatId, "Claude bridge is disabled in settings.");
    return;
  }

  await sendChatActionSafe(token, chatId, "typing");
  const placeholder = await sendMessageSafe(token, chatId, "<i>Claude is thinking...</i>");
  const msgId = placeholder?.message_id || null;

  let lastEditAt = 0;
  let latestPreview = "";
  let editTimer = null;

  const pushPreview = async (force = false) => {
    if (!msgId || !latestPreview) return;
    const now = Date.now();
    if (!force && now - lastEditAt < CLAUDE_EDIT_MS) {
      if (!editTimer) {
        editTimer = setTimeout(() => {
          editTimer = null;
          pushPreview(true).catch(() => {});
        }, CLAUDE_EDIT_MS);
      }
      return;
    }
    lastEditAt = now;
    const clipped = latestPreview.length > 3600 ? `${latestPreview.slice(0, 3600)}...` : latestPreview;
    await editMessageSafe(token, chatId, msgId, `<b>Claude</b>\n${escapeHtml(clipped)}`).catch(() => {});
  };

  try {
    const currentSettings = await getSettings();
    if (!st.running || st.generation !== generation || currentSettings.telegramClaudeEnabled === false || !getAllowedChatIds(currentSettings).has(chatId)) return;
    const result = await st.claude.sendPrompt(promptText, (partial) => {
      latestPreview = partial;
      pushPreview(false).catch(() => {});
    });
    if (editTimer) { clearTimeout(editTimer); editTimer = null; }
    const costPart = typeof result.costUsd === "number" ? ` • $${result.costUsd.toFixed(4)}` : "";
    const secPart = typeof result.durationMs === "number" ? ` • ${(result.durationMs / 1000).toFixed(1)}s` : "";
    const header = `<b>Claude</b><code>${escapeHtml(costPart + secPart)}</code>\n`;
    const body = escapeHtml(result.text);

    if (msgId && (header.length + body.length) <= 3850) {
      await editMessageSafe(token, chatId, msgId, header + body);
    } else {
      if (msgId) {
        await editMessageSafe(token, chatId, msgId, `${header}<i>Streaming long output below...</i>`).catch(() => {});
      }
      await sendMessageSafe(token, chatId, header + body);
    }
  } catch (err) {
    if (editTimer) { clearTimeout(editTimer); editTimer = null; }
    const errText = `<b>Claude Error:</b>\n<pre>${escapeHtml(redactSecretText(err?.message || "Unknown error"))}</pre>`;
    if (msgId) {
      await editMessageSafe(token, chatId, msgId, errText).catch(() => sendMessageSafe(token, chatId, errText));
    } else {
      await sendMessageSafe(token, chatId, errText);
    }
  }
}

export async function handleTerminalInput(token, chatId, input, settings) {
  const st = getState();
  const generation = st.generation;
  if (settings.telegramTerminalEnabled === false) {
    await sendMessageSafe(token, chatId, "Terminal is disabled in settings.");
    return;
  }
  if (st.termOwnerChatId && st.termOwnerChatId !== chatId) {
    await sendMessageSafe(token, chatId, "Terminal is owned by another chat. Stop the bot before changing owners.");
    return;
  }
  st.termOwnerChatId = chatId;
  ensureTerminalListener(token);
  st.termActiveChatId = chatId;
  st.termLiveMsgId = null;
  st.termLiveSnapshot = "";
  const sent = await sendMessageSafe(token, chatId, `<b>Terminal</b>\n<pre>$ ${escapeHtml(input)}\n...</pre>`);
  const currentSettings = await getSettings();
  if (!st.running || st.generation !== generation || currentSettings.telegramTerminalEnabled === false || !getAllowedChatIds(currentSettings).has(chatId)) return;
  if (sent?.message_id) st.termLiveMsgId = sent.message_id;
  st.terminal.writeLine(input);
}

async function handlePairCommand(token, chatId, codeArg) {
  const st = getState();
  const generation = st.generation;
  const pairing = getActivePairingCode();
  if (!pairing) {
    await sendMessageSafe(token, chatId, "No active pairing code. Generate one in the 9Router dashboard.");
    return;
  }
  if (!timingSafeMatch(codeArg.trim().toUpperCase(), pairing.code)) {
    pairing.attempts = (pairing.attempts || 0) + 1;
    if (pairing.attempts >= PAIR_MAX_ATTEMPTS) st.pairing = null;
    await sendMessageSafe(token, chatId, "Invalid pairing code.");
    return;
  }
  st.pairing = null;
  const added = await withTelegramSettingsLock(async () => {
    const settings = await getSettings();
    if (!st.running || st.generation !== generation) return false;
    const nextIds = normalizeChatIdList([...(settings.telegramAllowedChatIds || []), String(chatId)]);
    await updateSettings({ telegramAllowedChatIds: nextIds });
    return true;
  });
  if (!added) return;
  await sendMessageSafe(
    token,
    chatId,
    `Paired successfully. Chat ID <code>${escapeHtml(String(chatId))}</code> is now authorized.`,
    { replyMarkup: buildMainMenuMarkup("menu") }
  );
}

async function formatSystemStatus() {
  const st = getState();
  const claude = st.claude.getStatus();
  const term = st.terminal.getStatus();
  return [
    `<b>System Status</b>`,
    `Bot: @${escapeHtml(st.botInfo?.username || "unknown")} (running since ${escapeHtml(st.startedAt || "-")})`,
    `Claude: ${claude.running ? `🟢 PID ${claude.pid}` : "⚪ stopped (auto-starts on prompt)"} | Busy: ${claude.busy ? "yes" : "no"} | Turns: ${claude.turnCount}`,
    `Claude CWD: <code>${escapeHtml(claude.workDir)}</code> | Mode: <code>${escapeHtml(claude.permissionMode)}</code>`,
    `Terminal: ${term.running ? `🟢 PID ${term.pid} (${term.mode})` : "⚪ stopped (auto-starts on input)"} | CWD: <code>${escapeHtml(term.workDir)}</code>`,
  ].join("\n");
}

async function handleAuthorizedText(token, chatId, text, settings) {
  const st = getState();
  const trimmed = String(text || "").trim();
  if (!trimmed) return;

  const mode = st.chatModes.get(chatId) || "menu";

  if (!trimmed.startsWith("/")) {
    if (mode === "claude") {
      await handleClaudePrompt(token, chatId, trimmed);
      return;
    }
    if (mode === "terminal") {
      await handleTerminalInput(token, chatId, trimmed, settings);
      return;
    }
    await sendMessageSafe(token, chatId, buildHelpText(mode), { replyMarkup: buildMainMenuMarkup(mode) });
    return;
  }

  const spaceIdx = trimmed.search(/\s/);
  const rawCmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const cmd = rawCmd.split("@")[0];
  const arg = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  if (["/term", "/sh", "/ctrlc", "/ctrld", "/term_reset"].includes(cmd) && st.termOwnerChatId && st.termOwnerChatId !== chatId) {
    await sendMessageSafe(token, chatId, "Terminal is owned by another chat.");
    return;
  }

  switch (cmd) {
    case "/start":
    case "/help":
    case "/menu":
      st.chatModes.set(chatId, "menu");
      await sendMessageSafe(token, chatId, buildHelpText("menu"), { replyMarkup: buildMainMenuMarkup("menu") });
      break;

    case "/usage": {
      const report = await formatUsageOverview(arg || "today");
      await sendMessageSafe(token, chatId, report.text, { replyMarkup: report.replyMarkup });
      break;
    }

    case "/details": {
      const report = await formatUsageDetails(arg || "7d");
      await sendMessageSafe(token, chatId, report.text, { replyMarkup: report.replyMarkup });
      break;
    }

    case "/quota": {
      await sendChatActionSafe(token, chatId, "typing");
      const report = await formatQuotaReport({ providerFilter: arg || "all", page: 1 });
      await sendMessageSafe(token, chatId, report.text, { replyMarkup: report.replyMarkup });
      break;
    }

    case "/requests":
    case "/req": {
      if (arg && !/^\d+$/.test(arg)) {
        const detail = await formatRequestById(arg);
        await sendMessageSafe(token, chatId, detail.text, { replyMarkup: detail.replyMarkup });
      } else {
        const page = arg ? parseInt(arg, 10) : 1;
        const report = await formatRequestLogs({ page });
        await sendMessageSafe(token, chatId, report.text, { replyMarkup: report.replyMarkup });
      }
      break;
    }

    case "/logs": {
      const count = Math.min(30, Math.max(1, parseInt(arg, 10) || 15));
      const logs = await getRecentLogs(count);
      const body = logs.length
        ? `<b>Recent Logs (${logs.length})</b>\n<pre>${escapeHtml(logs.join("\n"))}</pre>`
        : "No recent logs.";
      await sendMessageSafe(token, chatId, body);
      break;
    }

    case "/status":
    case "/claude_status":
    case "/term_status":
      await sendMessageSafe(token, chatId, await formatSystemStatus(), { replyMarkup: buildMainMenuMarkup(mode) });
      break;

    case "/claude":
      st.chatModes.set(chatId, "claude");
      if (arg) {
        await handleClaudePrompt(token, chatId, arg);
      } else {
        if (settings.telegramClaudeEnabled !== false && !st.claude.isRunning()) {
          st.claude.start({ resume: !!st.claude.sessionId });
        }
        await sendMessageSafe(
          token,
          chatId,
          "Switched to <b>Claude Mode</b>. Every message you send now goes directly to the persistent Claude session.",
          { replyMarkup: buildMainMenuMarkup("claude") }
        );
      }
      break;

    case "/c":
      if (!arg) {
        await sendMessageSafe(token, chatId, "Usage: <code>/c &lt;prompt&gt;</code>");
      } else {
        await handleClaudePrompt(token, chatId, arg);
      }
      break;

    case "/claude_stop": {
      const interrupted = st.claude.interrupt();
      await sendMessageSafe(token, chatId, interrupted ? "Sent interrupt to Claude." : "Claude is not currently running a turn.");
      break;
    }

    case "/claude_reset":
      if (settings.telegramClaudeEnabled === false) {
        await sendMessageSafe(token, chatId, "Claude bridge is disabled in settings.");
        break;
      }
      st.claude.restart({ resume: false });
      await sendMessageSafe(token, chatId, "Claude session reset and restarted fresh.");
      break;

    case "/term":
      st.chatModes.set(chatId, "terminal");
      if (settings.telegramTerminalEnabled !== false && !st.terminal.isRunning()) {
        ensureTerminalListener(token);
        st.terminal.start();
      }
      if (arg) {
        await handleTerminalInput(token, chatId, arg, settings);
      } else {
        await sendMessageSafe(
          token,
          chatId,
          `Switched to <b>Terminal Mode</b> (${escapeHtml(st.terminal.workDir)}). Every message you type is sent to the shell stdin.`,
          { replyMarkup: buildMainMenuMarkup("terminal") }
        );
      }
      break;

    case "/sh":
      if (!arg) {
        await sendMessageSafe(token, chatId, "Usage: <code>/sh &lt;command&gt;</code>");
      } else {
        await handleTerminalInput(token, chatId, arg, settings);
      }
      break;

    case "/ctrlc":
      if (!st.termOwnerChatId) break;
      st.termActiveChatId = chatId;
      await sendMessageSafe(token, chatId, st.terminal.sendCtrlC() ? "Sent Ctrl+C to terminal." : "Terminal is not running.");
      break;

    case "/ctrld":
      if (!st.termOwnerChatId) break;
      st.termActiveChatId = chatId;
      await sendMessageSafe(token, chatId, st.terminal.sendCtrlD() ? "Sent Ctrl+D to terminal." : "Terminal is not running.");
      break;

    case "/term_reset":
      if (settings.telegramTerminalEnabled === false) {
        await sendMessageSafe(token, chatId, "Terminal is disabled in settings.");
        break;
      }
      st.termLiveMsgId = null;
      st.termLiveSnapshot = "";
      st.terminal.restart();
      await sendMessageSafe(token, chatId, "Terminal restarted.");
      break;

    default:
      await sendMessageSafe(token, chatId, `Unknown command: <code>${escapeHtml(cmd)}</code>\nSend /help for commands.`);
  }
}

async function handleCallbackQuery(token, query, settings) {
  const st = getState();
  const chatId = String(query.message?.chat?.id || "");
  const messageId = query.message?.message_id;
  const data = String(query.data || "");
  const allowed = getAllowedChatIds(settings);

  if (!isPrivateSender(query.message?.chat, query.from) || !allowed.has(chatId)) {
    await answerCallbackSafe(token, query.id, "Unauthorized");
    return;
  }

  await answerCallbackSafe(token, query.id);

  if (data.startsWith("usage:")) {
    const period = data.split(":")[1] || "today";
    const report = await formatUsageOverview(period);
    await editMessageSafe(token, chatId, messageId, report.text, { replyMarkup: report.replyMarkup });
    return;
  }

  if (data.startsWith("details:")) {
    const period = data.split(":")[1] || "7d";
    const report = await formatUsageDetails(period);
    await editMessageSafe(token, chatId, messageId, report.text, { replyMarkup: report.replyMarkup });
    return;
  }

  if (data.startsWith("req:")) {
    const page = parseInt(data.split(":")[1], 10) || 1;
    const report = await formatRequestLogs({ page });
    await editMessageSafe(token, chatId, messageId, report.text, { replyMarkup: report.replyMarkup });
    return;
  }

  if (data.startsWith("reqid:")) {
    const idPrefix = data.slice("reqid:".length);
    const detail = await formatRequestById(idPrefix);
    await editMessageSafe(token, chatId, messageId, detail.text, { replyMarkup: detail.replyMarkup });
    return;
  }

  if (data.startsWith("quota:")) {
    const parts = data.split(":");
    const provider = parts[1] || "all";
    const page = parseInt(parts[2], 10) || 1;
    const force = parts[3] === "force";
    const report = await formatQuotaReport({ providerFilter: provider, page, force });
    await editMessageSafe(token, chatId, messageId, report.text, { replyMarkup: report.replyMarkup });
    return;
  }

  if (data === "sys:status") {
    const mode = st.chatModes.get(chatId) || "menu";
    await editMessageSafe(token, chatId, messageId, await formatSystemStatus(), { replyMarkup: buildMainMenuMarkup(mode) });
    return;
  }

  if (data === "mode:claude") {
    st.chatModes.set(chatId, "claude");
    if (settings.telegramClaudeEnabled !== false && !st.claude.isRunning()) {
      st.claude.start({ resume: !!st.claude.sessionId });
    }
    await sendMessageSafe(
      token,
      chatId,
      "<b>Claude Mode ON</b> — send any message to talk to the always-open Claude session.",
      { replyMarkup: buildMainMenuMarkup("claude") }
    );
    return;
  }

  if (data === "mode:terminal") {
    if (st.termOwnerChatId && st.termOwnerChatId !== chatId) return;
    st.chatModes.set(chatId, "terminal");
    if (settings.telegramTerminalEnabled !== false && !st.terminal.isRunning()) {
      ensureTerminalListener(token);
      st.terminal.start();
    }
    await sendMessageSafe(
      token,
      chatId,
      `<b>Terminal Mode ON</b> (${escapeHtml(st.terminal.workDir)}) — type commands or interactive input.`,
      { replyMarkup: buildMainMenuMarkup("terminal") }
    );
    return;
  }

  if (data.startsWith("term:") && st.termOwnerChatId && st.termOwnerChatId !== chatId) return;

  if (data === "term:ctrlc") {
    if (!st.termOwnerChatId) return;
    st.termActiveChatId = chatId;
    st.terminal.sendCtrlC();
    return;
  }

  if (data === "term:reset") {
    if (settings.telegramTerminalEnabled === false) return;
    st.termLiveMsgId = null;
    st.termLiveSnapshot = "";
    st.terminal.restart();
    await sendMessageSafe(token, chatId, "Terminal restarted.");
  }
}

async function processUpdate(token, update) {
  const settings = await getSettings();
  if (update.callback_query) {
    await handleCallbackQuery(token, update.callback_query, settings);
    return;
  }

  const msg = update.message;
  if (!msg || typeof msg.text !== "string") return;

  const chatId = String(msg.chat?.id || "");
  if (!isPrivateSender(msg.chat, msg.from)) return;

  const text = msg.text.trim();
  if (text.toLowerCase().startsWith("/pair")) {
    const codeArg = text.slice(5).trim();
    await handlePairCommand(token, chatId, codeArg);
    return;
  }

  const allowed = getAllowedChatIds(settings);
  if (!allowed.has(chatId)) {
    await sendMessageSafe(
      token,
      chatId,
      "Unauthorized chat. Generate a pairing code in the 9Router dashboard and send <code>/pair &lt;CODE&gt;</code>."
    );
    return;
  }

  await handleAuthorizedText(token, chatId, text, settings);
}

async function pollLoop(token, generation) {
  const st = getState();
  let backoffMs = 1000;

  while (st.running && st.generation === generation) {
    const ac = new AbortController();
    st.abortController = ac;
    try {
      const updates = await callTelegramApi(
        token,
        "getUpdates",
        {
          offset: st.offset,
          timeout: 25,
          allowed_updates: ["message", "callback_query"],
        },
        { signal: ac.signal }
      );
      backoffMs = 1000;
      st.lastError = null;
      for (const update of updates || []) {
        if (!st.running || st.generation !== generation) break;
        if (typeof update.update_id === "number") {
          st.offset = Math.max(st.offset, update.update_id + 1);
        }
        processUpdate(token, update).catch((err) => {
          st.lastError = redactSecretText(err?.message || "Update processing failed");
        });
      }
    } catch (err) {
      if (!st.running || err?.name === "AbortError") break;
      st.lastError = redactSecretText(err?.message || "Polling failed");
      const waitMs = err?.retryAfter ? err.retryAfter * 1000 : backoffMs;
      await new Promise((r) => setTimeout(r, waitMs));
      backoffMs = Math.min(30000, backoffMs * 2);
    } finally {
      if (st.abortController === ac) st.abortController = null;
    }
  }
}

export async function startTelegramBot() {
  const st = getState();
  if (st.running || st.starting) return getTelegramStatus();
  st.starting = true;
  st.lastError = null;
  const generation = st.generation;

  try {
    const settings = await getSettings();
    const token = resolveBotToken(settings);
    if (!token) {
      throw new Error("Telegram bot token is not configured");
    }

    const workDir = settings.telegramWorkDir && fs.existsSync(settings.telegramWorkDir)
      ? settings.telegramWorkDir
      : process.cwd();

    st.claude.configure({
      workDir,
      model: settings.telegramClaudeModel || "",
      permissionMode: settings.telegramClaudePermissionMode || "acceptEdits",
    });
    st.terminal.configure({ workDir });

    const me = await callTelegramApi(token, "getMe");
    st.botInfo = { id: me.id, username: me.username, firstName: me.first_name };

    await callTelegramApi(token, "setMyCommands", {
      commands: [
        { command: "menu", description: "Show control menu" },
        { command: "usage", description: "View usage overview" },
        { command: "details", description: "View detailed usage breakdown" },
        { command: "quota", description: "Check provider quotas" },
        { command: "req", description: "View request history & details" },
        { command: "claude", description: "Switch to always-on Claude chat" },
        { command: "term", description: "Switch to interactive terminal" },
        { command: "status", description: "System, Claude & Terminal status" },
      ],
    }).catch(() => {});

    if (st.generation !== generation) throw new Error("Telegram startup cancelled");
    st.running = true;
    st.startedAt = new Date().toISOString();

    if (settings.telegramClaudeEnabled !== false) {
      try { st.claude.start({ resume: false }); } catch {}
    }
    if (settings.telegramTerminalEnabled !== false) {
      try {
        ensureTerminalListener(token);
        st.terminal.start();
      } catch {}
    }

    pollLoop(token, generation).catch((err) => {
      if (st.generation !== generation) return;
      st.lastError = redactSecretText(err?.message || "Bot loop crashed");
      st.running = false;
    });

    return getTelegramStatus();
  } catch (err) {
    st.lastError = redactSecretText(err?.message || "Failed to start Telegram bot");
    st.running = false;
    throw err;
  } finally {
    st.starting = false;
  }
}

export function stopTelegramBot() {
  const st = getState();
  st.running = false;
  st.generation = (st.generation || 0) + 1;
  if (st.abortController) {
    try { st.abortController.abort(); } catch {}
    st.abortController = null;
  }
  if (st.termFlushTimer) {
    clearTimeout(st.termFlushTimer);
    st.termFlushTimer = null;
  }
  if (st.termUnsub) {
    st.termUnsub();
    st.termUnsub = null;
  }
  st.claude.stop();
  st.terminal.stop();
  st.termOwnerChatId = null;
  st.termActiveChatId = null;
  st.termLiveMsgId = null;
  st.termPendingText = "";
  st.terminal.outputBuffer = "";
  return getTelegramStatus();
}

export async function restartTelegramBot() {
  stopTelegramBot();
  return await startTelegramBot();
}

export function getTelegramStatus() {
  const st = getState();
  return {
    running: st.running,
    starting: st.starting,
    startedAt: st.startedAt,
    botInfo: st.botInfo,
    lastError: st.lastError,
    activePairing: getActivePairingCode(),
    claude: st.claude.getStatus(),
    terminal: st.terminal.getStatus(),
  };
}
