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
  hasFreshQuotaSlice,
  pruneExpiredQuotaCache,
} from "./reports";
import { PersistentClaudeBridge } from "./claudeBridge";
import { PersistentTerminalManager } from "./terminalManager";
import {
  isPrivateSender,
  isValidTelegramBotToken,
  sanitizeTelegramOutput,
  withTelegramSettingsLock,
} from "./security";

const PAIR_TTL_MS = 10 * 60 * 1000;
const PAIR_MAX_ATTEMPTS = 5;
const TERM_FIRST_FLUSH_MS = 150;
const TERM_STEADY_FLUSH_MS = 450;
const CLAUDE_STREAM_MS = 1000;
const IDLE_SESSION_TTL_MS = 20 * 60 * 1000;
const IDLE_REAP_INTERVAL_MS = 60 * 1000;
const MAX_CALLBACK_SEQ_ENTRIES = 500;

const BOT_COMMANDS = [
  { command: "menu", description: "Show control menu" },
  { command: "usage", description: "Usage overview (today|24h|7d|30d|all)" },
  { command: "details", description: "Account, key & endpoint breakdown" },
  { command: "quota", description: "Live provider quota" },
  { command: "req", description: "Request history & details" },
  { command: "logs", description: "Recent gateway log lines" },
  { command: "status", description: "Bot, Claude & Terminal status" },
  { command: "help", description: "Show all commands" },
  { command: "claude", description: "Switch to always-on Claude chat" },
  { command: "c", description: "Run single prompt in Claude" },
  { command: "claude_stop", description: "Interrupt active Claude turn" },
  { command: "claude_kill", description: "Stop Claude CLI process" },
  { command: "claude_reset", description: "Reset Claude session" },
  { command: "term", description: "Switch to persistent terminal" },
  { command: "sh", description: "Run shell command in terminal" },
  { command: "ctrlc", description: "Send Ctrl+C to terminal" },
  { command: "ctrld", description: "Send Ctrl+D to terminal" },
  { command: "term_stop", description: "Stop terminal process" },
  { command: "term_reset", description: "Restart terminal session" },
];

function getState() {
  if (!globalThis.__9routerTelegramBot) {
    globalThis.__9routerTelegramBot = {
      running: false,
      starting: false,
      startPromise: null,
      generation: 0,
      abortController: null,
      startAbortController: null,
      offset: 0,
      botInfo: null,
      lastError: null,
      startedAt: null,
      startedAtMs: 0,
      maintenance: false,
      chatModes: new Map(),
      pairing: null,
      claudeChats: new Map(),
      terminalChats: new Map(),
      chatQueues: new Map(),
      chatLanes: new Map(),
      claudeEpochs: new Map(),
      termEpochs: new Map(),
      callbackSeqs: new Map(),
      callbackEditQueues: new Map(),
      reaperTimer: null,
    };
  }
  const st = globalThis.__9routerTelegramBot;
  if (!st.claudeChats) st.claudeChats = new Map();
  if (!st.terminalChats) st.terminalChats = new Map();
  if (!st.chatModes) st.chatModes = new Map();
  if (!st.chatQueues) st.chatQueues = new Map();
  if (!st.chatLanes) st.chatLanes = new Map();
  if (!st.claudeEpochs) st.claudeEpochs = new Map();
  if (!st.termEpochs) st.termEpochs = new Map();
  if (!st.callbackSeqs) st.callbackSeqs = new Map();
  if (!st.callbackEditQueues) st.callbackEditQueues = new Map();
  return st;
}

function getEpoch(map, chatId) {
  return map.get(String(chatId)) || 0;
}

function bumpEpoch(map, chatId) {
  const key = String(chatId);
  const next = (map.get(key) || 0) + 1;
  map.set(key, next);
  return next;
}

function normalizeChatIdList(raw) {
  if (!Array.isArray(raw)) return [];
  return Array.from(new Set(raw.map((v) => String(v).trim()).filter((v) => /^\d+$/.test(v))));
}

function getAllowedChatIds(settings) {
  return new Set(normalizeChatIdList(settings?.telegramAllowedChatIds));
}

function resolveWorkDir(settings) {
  return settings?.telegramWorkDir && fs.existsSync(settings.telegramWorkDir)
    ? settings.telegramWorkDir
    : process.cwd();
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

async function isChatAuthorized(chatId, generation, { requireClaude = false, requireTerminal = false } = {}) {
  const st = getState();
  if (st.generation !== generation) return false;
  const current = await getSettings();
  if (st.generation !== generation) return false;
  if (!getAllowedChatIds(current).has(String(chatId))) return false;
  if (requireClaude && current.telegramClaudeEnabled === false) return false;
  if (requireTerminal && current.telegramTerminalEnabled === false) return false;
  return true;
}

export function generatePairingCode() {
  const st = getState();
  const code = crypto.randomBytes(16).toString("hex").toUpperCase();
  st.pairing = {
    code,
    attempts: 0,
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
        { text: "Logs", callback_data: "logs:15" },
        { text: "Status", callback_data: "sys:status" },
      ],
      [
        { text: mode === "claude" ? "[Claude: ON]" : "Claude Mode", callback_data: "mode:claude" },
        { text: mode === "terminal" ? "[Terminal: ON]" : "Terminal Mode", callback_data: "mode:terminal" },
      ],
      [
        { text: "Interrupt Claude", callback_data: "claude:stop" },
        { text: "Stop Claude CLI", callback_data: "claude:kill" },
      ],
      [
        { text: "Ctrl+C", callback_data: "term:ctrlc" },
        { text: "Stop Terminal", callback_data: "term:stop" },
        { text: "Reset Terminal", callback_data: "term:reset" },
      ],
    ],
  };
}

function buildHelpText(mode) {
  return [
    "<b>9Router Telegram Control</b>",
    `Active mode: <b>${escapeHtml(mode.toUpperCase())}</b> (quick menu available at left of chat bar)`,
    "",
    "<b>Monitoring:</b>",
    "<code>/usage [today|24h|7d|30d|all]</code> - Usage overview",
    "<code>/details [today|7d|30d]</code> - Account, key &amp; endpoint breakdown",
    "<code>/quota [provider]</code> - Live provider quota",
    "<code>/req [page|id]</code> - Request history &amp; single request detail",
    "<code>/logs [n]</code> - Recent gateway log lines",
    "<code>/status</code> - Bot, Claude &amp; Terminal status",
    "",
    "<b>Always-On Claude:</b>",
    "<code>/claude [prompt]</code> - Switch to Claude chat mode (or run prompt)",
    "<code>/c &lt;prompt&gt;</code> - Send prompt to persistent Claude",
    "<code>/claude_stop</code> | <code>/claude_kill</code> | <code>/claude_reset</code> | <code>/claude_status</code>",
    "",
    "<b>Persistent Terminal:</b>",
    "<code>/term [cmd]</code> - Switch to Terminal mode (or run command)",
    "<code>/sh &lt;cmd&gt;</code> - Send command to persistent shell",
    "<code>/ctrlc</code> | <code>/ctrld</code> | <code>/term_stop</code> | <code>/term_reset</code>",
  ].join("\n");
}

function getChatClaude(chatId, settings) {
  const st = getState();
  const key = String(chatId);
  const workDir = resolveWorkDir(settings);
  if (!st.claudeChats.has(key)) {
    st.claudeChats.set(key, new PersistentClaudeBridge({
      workDir,
      model: settings.telegramClaudeModel,
      permissionMode: settings.telegramClaudePermissionMode,
    }));
  } else {
    const existing = st.claudeChats.get(key);
    if (typeof existing?.configure === "function") {
      existing.configure({
        workDir,
        model: settings.telegramClaudeModel,
        permissionMode: settings.telegramClaudePermissionMode,
      });
    }
  }
  return st.claudeChats.get(key);
}

export function stopChatClaude(chatId) {
  const st = getState();
  const key = String(chatId);
  bumpEpoch(st.claudeEpochs, key);
  const bridge = st.claudeChats.get(key);
  if (bridge) {
    st.claudeChats.delete(key);
    bridge.stop();
  }
}

export function stopChatTerminal(chatId) {
  const st = getState();
  const key = String(chatId);
  bumpEpoch(st.termEpochs, key);
  const entry = st.terminalChats.get(key);
  if (!entry) return;
  st.terminalChats.delete(key);
  if (entry.flushTimer) {
    clearTimeout(entry.flushTimer);
    entry.flushTimer = null;
  }
  if (entry.unsub) {
    try { entry.unsub(); } catch {}
    entry.unsub = null;
  }
  entry.pendingText = "";
  entry.dirty = false;
  entry.terminal?.stop?.();
}

export function stopChatSessions(chatId) {
  const st = getState();
  const key = String(chatId);
  stopChatClaude(key);
  stopChatTerminal(key);
  st.chatModes.delete(key);
}

function scheduleTerminalFlush(token, chatId, entry, generation) {
  const st = getState();
  if (entry.flushTimer || entry.inFlight) return;
  if (st.terminalChats.get(String(chatId)) !== entry || st.generation !== generation) return;
  const now = Date.now();
  let delayMs;
  if (entry.backoffUntil > now) {
    delayMs = entry.backoffUntil - now;
  } else if (entry.isFirstFlush || now - entry.lastFlushAt > 1500) {
    delayMs = TERM_FIRST_FLUSH_MS;
  } else {
    delayMs = TERM_STEADY_FLUSH_MS;
  }
  entry.flushTimer = setTimeout(() => {
    flushTerminalOutput(token, String(chatId), entry, generation).catch(() => {});
  }, delayMs);
}

async function flushTerminalOutput(token, chatId, entry, generation) {
  const st = getState();
  entry.flushTimer = null;
  if (entry.inFlight) {
    entry.dirty = true;
    return;
  }
  const chunk = entry.pendingText;
  entry.pendingText = "";
  entry.dirty = false;
  if (!chunk) return;

  const authorized = async () => {
    const ok = st.terminalChats.get(String(chatId)) === entry &&
      await isChatAuthorized(chatId, generation, { requireTerminal: true });
    if (!ok && st.terminalChats.get(String(chatId)) === entry) stopChatTerminal(chatId);
    return ok;
  };
  if (!await authorized()) return;

  entry.inFlight = true;
  try {
    const safeChunk = sanitizeTelegramOutput(chunk, token);
    const nextSnapshot = sanitizeTelegramOutput((entry.liveSnapshot + safeChunk).slice(-3200), token);
    entry.liveSnapshot = nextSnapshot;
    const body = `<b>Terminal</b>\n<pre>${escapeHtml(nextSnapshot)}</pre>`;

    try {
      if (entry.liveMsgId) {
        await editMessageSafe(token, chatId, entry.liveMsgId, body, { authorize: authorized, skipRetryOn429: true });
      } else {
        const sent = await sendMessageSafe(token, chatId, body, { authorize: authorized });
        if (sent?.message_id) entry.liveMsgId = sent.message_id;
      }
      entry.lastFlushAt = Date.now();
      entry.isFirstFlush = false;
    } catch (err) {
      if (err?.status === 429 && err?.retryAfter) {
        const waitMs = Math.min(30, Math.max(1, Number(err.retryAfter) || 1)) * 1000;
        entry.backoffUntil = Date.now() + waitMs;
        entry.pendingText = (chunk + entry.pendingText).slice(-3500);
        entry.dirty = true;
      } else if (await authorized()) {
        const sent = await sendMessageSafe(token, chatId, body, { authorize: authorized }).catch(() => null);
        if (sent?.message_id) entry.liveMsgId = sent.message_id;
        entry.lastFlushAt = Date.now();
        entry.isFirstFlush = false;
      }
    }
  } finally {
    entry.inFlight = false;
    if ((entry.dirty || entry.pendingText) && st.terminalChats.get(String(chatId)) === entry && st.generation === generation) {
      scheduleTerminalFlush(token, chatId, entry, generation);
    }
  }
}

function getChatTerminal(token, chatId, settings, generation) {
  const st = getState();
  const key = String(chatId);
  const workDir = resolveWorkDir(settings);
  let entry = st.terminalChats.get(key);
  if (!entry) {
    const terminal = new PersistentTerminalManager({ workDir });
    entry = {
      terminal,
      unsub: null,
      flushTimer: null,
      pendingText: "",
      liveMsgId: null,
      liveSnapshot: "",
      inFlight: false,
      dirty: false,
      lastFlushAt: 0,
      backoffUntil: 0,
      isFirstFlush: true,
    };
    entry.unsub = terminal.onOutput((chunk) => {
      if (st.terminalChats.get(key) !== entry || st.generation !== generation) return;
      entry.pendingText += chunk;
      if (entry.pendingText.length > 3500) {
        entry.pendingText = entry.pendingText.slice(-3500);
      }
      if (entry.inFlight) {
        entry.dirty = true;
      } else {
        scheduleTerminalFlush(token, key, entry, generation);
      }
    });
    st.terminalChats.set(key, entry);
  } else {
    entry.terminal.configure({ workDir });
  }
  return entry;
}

function formatStreamPreview(header, rawText, token) {
  const clean = sanitizeTelegramOutput(rawText, token).trim();
  if (!clean) return `${header}<i>Claude is thinking...</i>`;
  const clipped = clean.length > 3100 ? `...\n${clean.slice(-3100)}` : clean;
  return `${header}<pre>${escapeHtml(clipped)}</pre>\n<i>Streaming...</i>`;
}

async function handleClaudePrompt(token, chatId, promptText) {
  const st = getState();
  const generation = st.generation;
  const entryEpoch = getEpoch(st.claudeEpochs, chatId);
  const settings = await getSettings();
  if (settings.telegramClaudeEnabled === false) {
    await sendMessageSafe(token, chatId, "Claude bridge is disabled in settings.", {
      authorize: () => isChatAuthorized(chatId, generation),
    });
    return;
  }

  const bridge = getChatClaude(chatId, settings);
  const authorized = async () => {
    const ok = st.claudeChats.get(String(chatId)) === bridge &&
      getEpoch(st.claudeEpochs, chatId) === entryEpoch &&
      await isChatAuthorized(chatId, generation, { requireClaude: true });
    if (!ok && st.claudeChats.get(String(chatId)) === bridge) stopChatClaude(chatId);
    return ok;
  };
  if (!await authorized()) return;
  void sendChatActionSafe(token, chatId, "typing");
  const placeholder = await sendMessageSafe(token, chatId, "<i>Claude is thinking...</i>", { authorize: authorized });
  const msgId = placeholder?.message_id || null;

  let finished = false;
  let streamTimer = null;
  let streamInFlight = Promise.resolve();
  let latestPartial = "";
  let lastRendered = "";
  let lastEditAt = 0;

  const flushProgress = () => {
    streamTimer = null;
    if (finished || !msgId) return;
    const body = formatStreamPreview("<b>Claude</b>\n", latestPartial, token);
    if (body === lastRendered) return;
    lastRendered = body;
    lastEditAt = Date.now();
    streamInFlight = streamInFlight.then(async () => {
      if (finished || !await authorized()) return;
      await editMessageSafe(token, chatId, msgId, body, { authorize: authorized, skipRetryOn429: true }).catch(() => {});
    });
  };

  const onProgress = (partial) => {
    if (finished || !msgId || !partial) return;
    latestPartial = partial;
    const elapsed = Date.now() - lastEditAt;
    if (elapsed >= CLAUDE_STREAM_MS && !streamTimer) {
      flushProgress();
    } else if (!streamTimer) {
      streamTimer = setTimeout(flushProgress, Math.max(80, CLAUDE_STREAM_MS - elapsed));
    }
  };

  try {
    if (!await authorized()) return;
    const result = await bridge.sendPrompt(promptText, onProgress);
    finished = true;
    if (streamTimer) {
      clearTimeout(streamTimer);
      streamTimer = null;
    }
    await streamInFlight;

    const costPart = typeof result.costUsd === "number" ? ` | $${result.costUsd.toFixed(4)}` : "";
    const secPart = typeof result.durationMs === "number" ? ` | ${(result.durationMs / 1000).toFixed(1)}s` : "";
    const header = `<b>Claude</b><code>${escapeHtml(costPart + secPart)}</code>\n`;
    const body = escapeHtml(sanitizeTelegramOutput(result.text, token));

    if (!await authorized()) return;
    if (msgId && (header.length + body.length) <= 3850) {
      await editMessageSafe(token, chatId, msgId, header + body, { authorize: authorized });
    } else {
      if (msgId) {
        await editMessageSafe(token, chatId, msgId, `${header}<i>Streaming long output below...</i>`, { authorize: authorized }).catch(() => {});
      }
      if (await authorized()) await sendMessageSafe(token, chatId, header + body, { authorize: authorized });
    }
  } catch (err) {
    finished = true;
    if (streamTimer) {
      clearTimeout(streamTimer);
      streamTimer = null;
    }
    await streamInFlight;
    if (!await authorized()) return;
    const errText = `<b>Claude Error</b>\n<pre>${escapeHtml(sanitizeTelegramOutput(err?.message || "Claude request failed", token))}</pre>`;
    if (msgId) {
      await editMessageSafe(token, chatId, msgId, errText, { authorize: authorized }).catch(async () => {
        if (await authorized()) await sendMessageSafe(token, chatId, errText, { authorize: authorized });
      });
    } else {
      await sendMessageSafe(token, chatId, errText, { authorize: authorized });
    }
  }
}

async function handleTerminalInput(token, chatId, input, generation) {
  const st = getState();
  const entryEpoch = getEpoch(st.termEpochs, chatId);
  const settings = await getSettings();
  if (settings.telegramTerminalEnabled === false) {
    await sendMessageSafe(token, chatId, "Terminal is disabled in settings.", {
      authorize: () => isChatAuthorized(chatId, generation),
    });
    return;
  }
  const entry = getChatTerminal(token, chatId, settings, generation);
  const authorized = async () => {
    const ok = st.terminalChats.get(String(chatId)) === entry &&
      getEpoch(st.termEpochs, chatId) === entryEpoch &&
      await isChatAuthorized(chatId, generation, { requireTerminal: true });
    if (!ok && st.terminalChats.get(String(chatId)) === entry) stopChatTerminal(chatId);
    return ok;
  };
  if (!await authorized()) return;
  entry.liveMsgId = null;
  entry.liveSnapshot = "";
  entry.isFirstFlush = true;
  const safeInput = sanitizeTelegramOutput(input, token);
  const sent = await sendMessageSafe(token, chatId, `<b>Terminal</b>\n<pre>$ ${escapeHtml(safeInput)}\n...</pre>`, {
    authorize: authorized,
  });
  if (!await authorized()) return;
  if (sent?.message_id) entry.liveMsgId = sent.message_id;
  try {
    entry.terminal.writeLine(input);
  } catch (err) {
    if (await authorized()) {
      await sendMessageSafe(
        token,
        chatId,
        `<b>Terminal Error</b>\n<pre>${escapeHtml(sanitizeTelegramOutput(err?.message || "Terminal write failed", token))}</pre>`,
        { authorize: authorized }
      ).catch(() => {});
    }
  }
}

async function handlePairCommand(token, chatId, codeArg) {
  const st = getState();
  const pairing = getActivePairingCode();
  if (!pairing) {
    await sendMessageSafe(token, chatId, "No active pairing code. Generate one in the 9Router dashboard.");
    return;
  }
  const candidate = String(codeArg || "").trim().toUpperCase();
  if (!candidate || !timingSafeMatch(candidate, pairing.code)) {
    pairing.attempts = (pairing.attempts || 0) + 1;
    if (pairing.attempts >= PAIR_MAX_ATTEMPTS) st.pairing = null;
    await sendMessageSafe(token, chatId, "Invalid pairing code.");
    return;
  }

  st.pairing = null;
  const added = await withTelegramSettingsLock(async () => {
    const settings = await getSettings();
    const nextIds = normalizeChatIdList([...(settings.telegramAllowedChatIds || []), String(chatId)]);
    await updateSettings({ telegramAllowedChatIds: nextIds });
    return true;
  });

  if (added) {
    await sendMessageSafe(
      token,
      chatId,
      `Paired successfully. Chat ID <code>${escapeHtml(chatId)}</code> is now authorized.`,
      { replyMarkup: buildMainMenuMarkup("menu") }
    );
  }
}

async function formatSystemStatus(chatId, settings) {
  const st = getState();
  const existingClaude = st.claudeChats.get(String(chatId));
  const claude = existingClaude
    ? existingClaude.getStatus()
    : {
        running: false,
        pid: null,
        busy: false,
        turnCount: 0,
        workDir: resolveWorkDir(settings),
        permissionMode: settings?.telegramClaudePermissionMode || "acceptEdits",
      };
  const termEntry = st.terminalChats.get(String(chatId));
  const terminal = termEntry
    ? termEntry.terminal.getStatus()
    : { running: false, pid: null, mode: "pty", workDir: resolveWorkDir(settings) };
  return [
    "<b>System Status</b>",
    `Bot: @${escapeHtml(st.botInfo?.username || "unknown")} (running since ${escapeHtml(st.startedAt || "-")})`,
    `Claude: ${claude.running ? `🟢 PID ${claude.pid}` : "⚪ stopped (auto-starts on prompt)"} | Busy: ${claude.busy ? "yes" : "no"} | Turns: ${claude.turnCount}`,
    `Claude CWD: <code>${escapeHtml(claude.workDir)}</code> | Mode: <code>${escapeHtml(claude.permissionMode)}</code>`,
    `Terminal: ${terminal.running ? `🟢 PID ${terminal.pid} (${escapeHtml(terminal.mode)})` : "⚪ stopped (auto-starts on cmd)"}`,
    `Terminal CWD: <code>${escapeHtml(terminal.workDir)}</code>`,
  ].join("\n");
}

async function handleAuthorizedText(token, chatId, text, settings, generation, options = {}) {
  const st = getState();
  const trimmed = String(text || "").trim();
  if (!trimmed || st.generation !== generation) return;

  const authorize = () => isChatAuthorized(chatId, generation);
  const mode = options.capturedMode || st.chatModes.get(chatId) || "menu";

  if (!trimmed.startsWith("/")) {
    if (mode === "claude") {
      await handleClaudePrompt(token, chatId, trimmed);
      return;
    }
    if (mode === "terminal") {
      await handleTerminalInput(token, chatId, trimmed, generation);
      return;
    }
    await sendMessageSafe(token, chatId, buildHelpText(mode), { replyMarkup: buildMainMenuMarkup(mode), authorize });
    return;
  }

  const spaceIdx = trimmed.search(/\s/);
  const rawCmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const cmd = rawCmd.split("@")[0];
  const arg = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  switch (cmd) {
    case "/start":
    case "/help":
    case "/menu":
      st.chatModes.set(chatId, "menu");
      await sendMessageSafe(token, chatId, buildHelpText("menu"), { replyMarkup: buildMainMenuMarkup("menu"), authorize });
      break;

    case "/usage": {
      const report = await formatUsageOverview(arg || "today");
      await sendMessageSafe(token, chatId, report.text, { replyMarkup: report.replyMarkup, authorize });
      break;
    }

    case "/details": {
      const report = await formatUsageDetails(arg || "7d");
      await sendMessageSafe(token, chatId, report.text, { replyMarkup: report.replyMarkup, authorize });
      break;
    }

    case "/quota": {
      const providerFilter = arg || "all";
      const warm = await hasFreshQuotaSlice(providerFilter, 1);
      let placeholderId = null;
      if (!warm) {
        void sendChatActionSafe(token, chatId, "typing");
        const sent = await sendMessageSafe(token, chatId, "<i>Fetching quota...</i>", { authorize });
        placeholderId = sent?.message_id || null;
      }
      const report = await formatQuotaReport({ providerFilter, page: 1 });
      if (placeholderId && report.text.length <= 3850) {
        await editMessageSafe(token, chatId, placeholderId, report.text, { replyMarkup: report.replyMarkup, authorize });
      } else {
        await sendMessageSafe(token, chatId, report.text, { replyMarkup: report.replyMarkup, authorize });
      }
      break;
    }

    case "/requests":
    case "/req": {
      if (arg && !/^\d+$/.test(arg)) {
        const detail = await formatRequestById(arg);
        await sendMessageSafe(token, chatId, detail.text, { replyMarkup: detail.replyMarkup, authorize });
      } else {
        const page = arg ? parseInt(arg, 10) : 1;
        const report = await formatRequestLogs({ page });
        await sendMessageSafe(token, chatId, report.text, { replyMarkup: report.replyMarkup, authorize });
      }
      break;
    }

    case "/logs": {
      const count = Math.min(30, Math.max(1, parseInt(arg, 10) || 15));
      const logs = await getRecentLogs(count);
      const body = logs.length
        ? `<b>Recent Logs (${logs.length})</b>\n<pre>${escapeHtml(sanitizeTelegramOutput(logs.join("\n"), token))}</pre>`
        : "No recent logs.";
      await sendMessageSafe(token, chatId, body, { authorize });
      break;
    }

    case "/status":
    case "/claude_status":
    case "/term_status": {
      const statusHtml = await formatSystemStatus(chatId, settings);
      await sendMessageSafe(token, chatId, statusHtml, { replyMarkup: buildMainMenuMarkup(mode), authorize });
      break;
    }

    case "/claude": {
      const current = await getSettings();
      if (st.generation !== generation || !getAllowedChatIds(current).has(chatId)) return;
      if (current.telegramClaudeEnabled === false) {
        await sendMessageSafe(token, chatId, "Claude bridge is disabled in settings.", { authorize });
        return;
      }
      st.chatModes.set(chatId, "claude");
      if (arg) {
        await handleClaudePrompt(token, chatId, arg);
      } else {
        const bridge = getChatClaude(chatId, current);
        if (!bridge.isRunning()) bridge.start({ resume: !!bridge.sessionId });
        await sendMessageSafe(
          token,
          chatId,
          "Switched to <b>Claude Mode</b>. Every message you send now goes directly to your persistent Claude session.",
          { replyMarkup: buildMainMenuMarkup("claude"), authorize }
        );
      }
      break;
    }

    case "/c":
      if (!arg) {
        await sendMessageSafe(token, chatId, "Usage: <code>/c &lt;prompt&gt;</code>", { authorize });
      } else {
        await handleClaudePrompt(token, chatId, arg);
      }
      break;

    case "/claude_stop": {
      const current = await getSettings();
      if (st.generation !== generation || !getAllowedChatIds(current).has(chatId)) return;
      if (current.telegramClaudeEnabled === false) {
        await sendMessageSafe(token, chatId, "Claude bridge is disabled in settings.", { authorize });
        return;
      }
      bumpEpoch(st.claudeEpochs, chatId);
      const interrupted = st.claudeChats.get(chatId)?.interrupt() || false;
      await sendMessageSafe(token, chatId, interrupted ? "Sent interrupt to Claude." : "Claude is not currently running a turn.", { authorize });
      break;
    }

    case "/claude_kill": {
      const current = await getSettings();
      if (st.generation !== generation || !getAllowedChatIds(current).has(chatId)) return;
      const hadClaude = st.claudeChats.has(chatId);
      stopChatClaude(chatId);
      if (st.chatModes.get(chatId) === "claude") st.chatModes.set(chatId, "menu");
      await sendMessageSafe(token, chatId, hadClaude ? "Stopped Claude CLI session." : "Claude CLI is not running.", { authorize });
      break;
    }

    case "/claude_reset": {
      const current = await getSettings();
      if (st.generation !== generation || !getAllowedChatIds(current).has(chatId)) return;
      if (current.telegramClaudeEnabled === false) {
        await sendMessageSafe(token, chatId, "Claude bridge is disabled in settings.", { authorize });
        return;
      }
      bumpEpoch(st.claudeEpochs, chatId);
      getChatClaude(chatId, current).restart({ resume: false });
      await sendMessageSafe(token, chatId, "Claude session reset and restarted fresh.", { authorize });
      break;
    }

    case "/term": {
      const current = await getSettings();
      if (st.generation !== generation || !getAllowedChatIds(current).has(chatId)) return;
      if (current.telegramTerminalEnabled === false) {
        await sendMessageSafe(token, chatId, "Terminal is disabled in settings.", { authorize });
        return;
      }
      st.chatModes.set(chatId, "terminal");
      const entry = getChatTerminal(token, chatId, current, generation);
      if (!entry.terminal.isRunning()) entry.terminal.start();
      if (arg) {
        await handleTerminalInput(token, chatId, arg, generation);
      } else {
        await sendMessageSafe(
          token,
          chatId,
          `Switched to <b>Terminal Mode</b> (<code>${escapeHtml(entry.terminal.workDir)}</code>). Every message you type is sent to your shell stdin.`,
          { replyMarkup: buildMainMenuMarkup("terminal"), authorize }
        );
      }
      break;
    }

    case "/sh":
      if (!arg) {
        await sendMessageSafe(token, chatId, "Usage: <code>/sh &lt;command&gt;</code>", { authorize });
      } else {
        await handleTerminalInput(token, chatId, arg, generation);
      }
      break;

    case "/ctrlc": {
      const current = await getSettings();
      if (st.generation !== generation || !getAllowedChatIds(current).has(chatId)) return;
      if (current.telegramTerminalEnabled === false) {
        await sendMessageSafe(token, chatId, "Terminal is disabled in settings.", { authorize });
        return;
      }
      bumpEpoch(st.termEpochs, chatId);
      const entry = st.terminalChats.get(chatId);
      await sendMessageSafe(token, chatId, entry?.terminal?.sendCtrlC() ? "Sent Ctrl+C to terminal." : "Terminal is not running.", { authorize });
      break;
    }

    case "/ctrld": {
      const current = await getSettings();
      if (st.generation !== generation || !getAllowedChatIds(current).has(chatId)) return;
      if (current.telegramTerminalEnabled === false) {
        await sendMessageSafe(token, chatId, "Terminal is disabled in settings.", { authorize });
        return;
      }
      const entry = st.terminalChats.get(chatId);
      await sendMessageSafe(token, chatId, entry?.terminal?.sendCtrlD() ? "Sent Ctrl+D to terminal." : "Terminal is not running.", { authorize });
      break;
    }

    case "/term_stop": {
      const current = await getSettings();
      if (st.generation !== generation || !getAllowedChatIds(current).has(chatId)) return;
      const hadTerm = st.terminalChats.has(chatId);
      stopChatTerminal(chatId);
      if (st.chatModes.get(chatId) === "terminal") st.chatModes.set(chatId, "menu");
      await sendMessageSafe(token, chatId, hadTerm ? "Stopped terminal session." : "Terminal is not running.", { authorize });
      break;
    }

    case "/term_reset": {
      const current = await getSettings();
      if (st.generation !== generation || !getAllowedChatIds(current).has(chatId)) return;
      if (current.telegramTerminalEnabled === false) {
        await sendMessageSafe(token, chatId, "Terminal is disabled in settings.", { authorize });
        return;
      }
      stopChatTerminal(chatId);
      const entry = getChatTerminal(token, chatId, current, generation);
      entry.terminal.start();
      await sendMessageSafe(token, chatId, "Terminal restarted.", { authorize });
      break;
    }

    default:
      await sendMessageSafe(token, chatId, `Unknown command: <code>${escapeHtml(cmd)}</code>\nSend /help for commands.`, { authorize });
  }
}

async function handleCallbackQuery(token, query, settings, generation) {
  const st = getState();
  if (st.generation !== generation || st.maintenance) return;
  if (!query.message || query.message.date === 0) {
    await answerCallbackSafe(token, query.id, "Message expired");
    return;
  }
  const chatId = String(query.message?.chat?.id || "");
  const messageId = query.message?.message_id;
  const data = String(query.data || "");
  const allowed = getAllowedChatIds(settings);

  if (!isPrivateSender(query.message?.chat, query.from) || !allowed.has(chatId)) {
    await answerCallbackSafe(token, query.id, "Unauthorized");
    return;
  }

  const authorize = () => isChatAuthorized(chatId, generation);
  void answerCallbackSafe(token, query.id);

  const msgKey = `${chatId}:${messageId}`;
  const seq = (st.callbackSeqs.get(msgKey) || 0) + 1;
  if (st.callbackSeqs.has(msgKey)) st.callbackSeqs.delete(msgKey);
  while (st.callbackSeqs.size >= MAX_CALLBACK_SEQ_ENTRIES) {
    const oldestKey = st.callbackSeqs.keys().next().value;
    if (oldestKey === undefined) break;
    st.callbackSeqs.delete(oldestKey);
  }
  st.callbackSeqs.set(msgKey, seq);

  const editCallbackMessage = (text, replyMarkup) => {
    if (st.callbackSeqs.get(msgKey) !== seq) return Promise.resolve();
    const prev = st.callbackEditQueues.get(msgKey) || Promise.resolve();
    const next = prev
      .then(async () => {
        if (st.callbackSeqs.get(msgKey) !== seq || st.generation !== generation) return;
        if (text.length > 3850) {
          await sendMessageSafe(token, chatId, text, { replyMarkup, authorize });
        } else {
          await editMessageSafe(token, chatId, messageId, text, { replyMarkup, authorize });
        }
      })
      .finally(() => {
        if (st.callbackEditQueues.get(msgKey) === next) st.callbackEditQueues.delete(msgKey);
      });
    st.callbackEditQueues.set(msgKey, next);
    return next;
  };

  if (data === "menu:main") {
    const mode = st.chatModes.get(chatId) || "menu";
    await editCallbackMessage(buildHelpText(mode), buildMainMenuMarkup(mode));
    return;
  }

  if (data.startsWith("usage:")) {
    const period = data.split(":")[1] || "today";
    const report = await formatUsageOverview(period);
    await editCallbackMessage(report.text, report.replyMarkup);
    return;
  }

  if (data.startsWith("details:")) {
    const period = data.split(":")[1] || "7d";
    const report = await formatUsageDetails(period);
    await editCallbackMessage(report.text, report.replyMarkup);
    return;
  }

  if (data.startsWith("req:")) {
    const page = parseInt(data.split(":")[1], 10) || 1;
    const report = await formatRequestLogs({ page });
    await editCallbackMessage(report.text, report.replyMarkup);
    return;
  }

  if (data.startsWith("reqid:")) {
    const idPrefix = data.slice("reqid:".length);
    const detail = await formatRequestById(idPrefix);
    await editCallbackMessage(detail.text, detail.replyMarkup);
    return;
  }

  if (data.startsWith("logs:")) {
    const count = Math.min(30, Math.max(1, parseInt(data.split(":")[1], 10) || 15));
    const logs = await getRecentLogs(count);
    const body = logs.length
      ? `<b>Recent Logs (${logs.length})</b>\n<pre>${escapeHtml(sanitizeTelegramOutput(logs.join("\n"), token))}</pre>`
      : "No recent logs.";
    await editCallbackMessage(body, { inline_keyboard: [[{ text: "Refresh", callback_data: `logs:${count}` }, { text: "Menu", callback_data: "menu:main" }]] });
    return;
  }

  if (data.startsWith("quota:")) {
    const parts = data.split(":");
    const provider = parts[1] || "all";
    const page = parseInt(parts[2], 10) || 1;
    const force = parts[3] === "force";
    const warm = !force && await hasFreshQuotaSlice(provider, page);
    if (!warm) {
      void editCallbackMessage("<i>Fetching quota...</i>");
    }
    const report = await formatQuotaReport({ providerFilter: provider, page, force });
    await editCallbackMessage(report.text, report.replyMarkup);
    return;
  }

  if (data === "sys:status") {
    const mode = st.chatModes.get(chatId) || "menu";
    const statusHtml = await formatSystemStatus(chatId, settings);
    await editCallbackMessage(statusHtml, buildMainMenuMarkup(mode));
    return;
  }

  if (data === "claude:stop") {
    const current = await getSettings();
    if (st.generation !== generation || current.telegramClaudeEnabled === false || !getAllowedChatIds(current).has(chatId)) return;
    bumpEpoch(st.claudeEpochs, chatId);
    const interrupted = st.claudeChats.get(chatId)?.interrupt() || false;
    await sendMessageSafe(token, chatId, interrupted ? "Sent interrupt to Claude." : "Claude is not currently running a turn.", { authorize });
    return;
  }

  if (data === "claude:kill") {
    const current = await getSettings();
    if (st.generation !== generation || !getAllowedChatIds(current).has(chatId)) return;
    const hadClaude = st.claudeChats.has(chatId);
    stopChatClaude(chatId);
    if (st.chatModes.get(chatId) === "claude") st.chatModes.set(chatId, "menu");
    await sendMessageSafe(token, chatId, hadClaude ? "Stopped Claude CLI session." : "Claude CLI is not running.", { authorize });
    return;
  }

  if (data === "mode:claude") {
    const current = await getSettings();
    if (st.generation !== generation || !getAllowedChatIds(current).has(chatId)) return;
    if (current.telegramClaudeEnabled === false) {
      await sendMessageSafe(token, chatId, "Claude bridge is disabled in settings.", { authorize });
      return;
    }
    st.chatModes.set(chatId, "claude");
    const bridge = getChatClaude(chatId, current);
    if (!bridge.isRunning()) bridge.start({ resume: !!bridge.sessionId });
    await sendMessageSafe(
      token,
      chatId,
      "<b>Claude Mode ON</b> — send any message to talk to your always-open Claude session.",
      { replyMarkup: buildMainMenuMarkup("claude"), authorize }
    );
    return;
  }

  if (data === "mode:terminal") {
    const current = await getSettings();
    if (st.generation !== generation || !getAllowedChatIds(current).has(chatId)) return;
    if (current.telegramTerminalEnabled === false) {
      await sendMessageSafe(token, chatId, "Terminal is disabled in settings.", { authorize });
      return;
    }
    st.chatModes.set(chatId, "terminal");
    const entry = getChatTerminal(token, chatId, current, generation);
    if (!entry.terminal.isRunning()) entry.terminal.start();
    await sendMessageSafe(
      token,
      chatId,
      `<b>Terminal Mode ON</b> (<code>${escapeHtml(entry.terminal.workDir)}</code>) — type commands or interactive input.`,
      { replyMarkup: buildMainMenuMarkup("terminal"), authorize }
    );
    return;
  }

  if (data === "term:ctrlc") {
    const current = await getSettings();
    if (st.generation !== generation || current.telegramTerminalEnabled === false || !getAllowedChatIds(current).has(chatId)) return;
    bumpEpoch(st.termEpochs, chatId);
    st.terminalChats.get(chatId)?.terminal?.sendCtrlC();
    return;
  }

  if (data === "term:stop") {
    const current = await getSettings();
    if (st.generation !== generation || !getAllowedChatIds(current).has(chatId)) return;
    const hadTerm = st.terminalChats.has(chatId);
    stopChatTerminal(chatId);
    if (st.chatModes.get(chatId) === "terminal") st.chatModes.set(chatId, "menu");
    await sendMessageSafe(token, chatId, hadTerm ? "Stopped terminal session." : "Terminal is not running.", { authorize });
    return;
  }

  if (data === "term:reset") {
    const current = await getSettings();
    if (st.generation !== generation || current.telegramTerminalEnabled === false || !getAllowedChatIds(current).has(chatId)) return;
    stopChatTerminal(chatId);
    const entry = getChatTerminal(token, chatId, current, generation);
    entry.terminal.start();
    await sendMessageSafe(token, chatId, "Terminal restarted.", { authorize });
  }
}

export async function processUpdate(token, update, expectedGeneration = null, options = {}) {
  const st = getState();
  if (st.maintenance) return;
  const generation = expectedGeneration ?? st.generation;
  const settings = await getSettings();
  if (st.generation !== generation || st.maintenance) return;
  if (update.callback_query) {
    await handleCallbackQuery(token, update.callback_query, settings, generation);
    return;
  }

  const msg = update.message;
  if (!msg || typeof msg.text !== "string" || !isPrivateSender(msg.chat, msg.from)) return;
  if (typeof msg.date === "number" && st.startedAtMs && (msg.date * 1000) < (st.startedAtMs - 60000)) return;

  const chatId = String(msg.chat?.id || "");
  if (!chatId) return;

  const text = msg.text.trim();
  if (/^\/pair(?:@\S+)?(?:\s|$)/i.test(text)) {
    const spaceIdx = text.search(/\s/);
    const codeArg = spaceIdx === -1 ? "" : text.slice(spaceIdx + 1).trim();
    await handlePairCommand(token, chatId, codeArg);
    return;
  }

  const allowed = getAllowedChatIds(settings);
  if (!allowed.has(chatId)) {
    await sendMessageSafe(
      token,
      chatId,
      `Unauthorized chat (<code>${escapeHtml(chatId)}</code>). Add it in the dashboard or send <code>/pair &lt;code&gt;</code>.`
    );
    return;
  }

  await handleAuthorizedText(token, chatId, text, settings, generation, options);
}

function classifyUpdateRoute(update) {
  const st = getState();
  const cbData = update.callback_query?.data;
  if (cbData) {
    const chatId = String(update.callback_query?.message?.chat?.id || "global");
    if (cbData === "mode:claude") return { chatId, lane: "claude", capturedMode: "claude" };
    if (cbData === "mode:terminal" || cbData === "term:reset") return { chatId, lane: "terminal", capturedMode: "terminal" };
    return { chatId, lane: "fast", capturedMode: st.chatModes.get(chatId) || "menu" };
  }
  const chatId = String(update.message?.chat?.id || "global");
  const capturedMode = st.chatModes.get(chatId) || "menu";
  const text = typeof update.message?.text === "string" ? update.message.text.trim() : "";
  if (!text.startsWith("/")) {
    if (capturedMode === "claude") return { chatId, lane: "claude", capturedMode };
    if (capturedMode === "terminal") return { chatId, lane: "terminal", capturedMode };
    return { chatId, lane: "fast", capturedMode };
  }
  const spaceIdx = text.search(/\s/);
  const cmd = (spaceIdx === -1 ? text : text.slice(0, spaceIdx)).toLowerCase().split("@")[0];
  if (cmd === "/pair") return { chatId, lane: "pair", capturedMode };
  if (cmd === "/claude" || cmd === "/c" || cmd === "/claude_reset") return { chatId, lane: "claude", capturedMode };
  if (cmd === "/term" || cmd === "/sh" || cmd === "/term_reset") return { chatId, lane: "terminal", capturedMode };
  return { chatId, lane: "fast", capturedMode };
}

function enqueueChatLane(chatId, lane, task) {
  const st = getState();
  const key = `${String(chatId || "global")}:${lane}`;
  if (lane === "fast") {
    const pairPending = st.chatLanes.get(`${String(chatId || "global")}:pair`);
    if (pairPending) return pairPending.then(task, task);
    return Promise.resolve().then(task);
  }
  const prev = st.chatLanes.get(key) || Promise.resolve();
  const next = prev.then(task, task).finally(() => {
    if (st.chatLanes.get(key) === next) st.chatLanes.delete(key);
  });
  st.chatLanes.set(key, next);
  return next;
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
        const { chatId, lane, capturedMode } = classifyUpdateRoute(update);
        enqueueChatLane(chatId, lane, () => processUpdate(token, update, generation, { capturedMode })).catch((err) => {
          if (st.generation === generation) {
            st.lastError = sanitizeTelegramOutput(err?.message || "Update processing failed", token);
          }
        });
      }
    } catch (err) {
      if (!st.running || err?.name === "AbortError") break;
      st.lastError = sanitizeTelegramOutput(err?.message || "Polling failed", token);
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
  if (st.running) return getTelegramStatus();
  if (st.startPromise) return st.startPromise;

  const generation = st.generation || 0;
  st.generation = generation;
  st.starting = true;
  st.lastError = null;
  const startAc = new AbortController();
  st.startAbortController = startAc;

  const run = (async () => {
    let token = "";
    try {
      const settings = await getSettings();
      if (st.generation !== generation) throw new Error("Telegram startup cancelled");

      token = resolveBotToken(settings);
      if (!token) {
        throw new Error("Telegram bot token is not configured");
      }
      if (!isValidTelegramBotToken(token)) {
        throw new Error("Invalid Telegram bot token format");
      }

      const me = await callTelegramApi(token, "getMe", {}, { signal: startAc.signal });
      if (st.generation !== generation) throw new Error("Telegram startup cancelled");
      st.botInfo = { id: me.id, username: me.username, firstName: me.first_name };

      await Promise.all([
        callTelegramApi(
          token,
          "setMyCommands",
          { commands: BOT_COMMANDS },
          { signal: startAc.signal }
        ).catch(() => {}),
        callTelegramApi(
          token,
          "setChatMenuButton",
          { menu_button: { type: "commands" } },
          { signal: startAc.signal }
        ).catch(() => {}),
        callTelegramApi(
          token,
          "deleteWebhook",
          { drop_pending_updates: false },
          { signal: startAc.signal }
        ).catch(() => {}),
      ]);

      if (st.generation !== generation) throw new Error("Telegram startup cancelled");
      st.running = true;
      st.startedAtMs = Date.now();
      st.startedAt = new Date(st.startedAtMs).toISOString();

      if (st.reaperTimer) clearInterval(st.reaperTimer);
      st.reaperTimer = setInterval(() => {
        try { reapIdleSessions(); } catch {}
      }, IDLE_REAP_INTERVAL_MS);
      st.reaperTimer.unref?.();

      pollLoop(token, generation).catch((err) => {
        if (st.generation !== generation) return;
        st.lastError = sanitizeTelegramOutput(err?.message || "Bot loop crashed", token);
        st.running = false;
      });

      return getTelegramStatus();
    } catch (err) {
      const rawMsg = err?.name === "AbortError" ? "Telegram startup cancelled" : (err?.message || "Failed to start Telegram bot");
      const safeMsg = sanitizeTelegramOutput(rawMsg, token);
      if (st.generation === generation) {
        st.lastError = safeMsg;
        st.running = false;
      }
      throw new Error(safeMsg);
    } finally {
      if (st.startAbortController === startAc) st.startAbortController = null;
      if (st.generation === generation) st.starting = false;
      if (st.startPromise === run) st.startPromise = null;
    }
  })();

  st.startPromise = run;
  return run;
}

export function reapIdleSessions({ maxIdleMs = IDLE_SESSION_TTL_MS, now = Date.now() } = {}) {
  const st = getState();
  const reaped = { claude: [], terminal: [] };

  for (const [chatId, bridge] of Array.from(st.claudeChats.entries())) {
    const status = bridge?.getStatus?.() || {};
    if (status.busy || (status.queued || 0) > 0) continue;
    const ts = Date.parse(status.lastActivityAt || status.startedAt || "");
    if (!Number.isFinite(ts) || (now - ts) < maxIdleMs) continue;
    stopChatClaude(chatId);
    if (st.chatModes.get(chatId) === "claude") st.chatModes.set(chatId, "menu");
    reaped.claude.push(chatId);
  }

  for (const [chatId, entry] of Array.from(st.terminalChats.entries())) {
    if (entry?.inFlight || entry?.pendingText) continue;
    const status = entry?.terminal?.getStatus?.() || {};
    const ts = Date.parse(status.lastActivityAt || status.startedAt || "");
    if (!Number.isFinite(ts) || (now - ts) < maxIdleMs) continue;
    stopChatTerminal(chatId);
    if (st.chatModes.get(chatId) === "terminal") st.chatModes.set(chatId, "menu");
    reaped.terminal.push(chatId);
  }

  pruneExpiredQuotaCache(now);
  return reaped;
}

export function stopTelegramBot() {
  const st = getState();
  st.running = false;
  st.starting = false;
  st.startPromise = null;
  st.pairing = null;
  st.offset = 0;
  st.botInfo = null;
  st.startedAt = null;
  st.startedAtMs = 0;
  st.generation = (st.generation || 0) + 1;
  if (st.reaperTimer) {
    clearInterval(st.reaperTimer);
    st.reaperTimer = null;
  }
  if (st.startAbortController) {
    try { st.startAbortController.abort(); } catch {}
    st.startAbortController = null;
  }
  if (st.abortController) {
    try { st.abortController.abort(); } catch {}
    st.abortController = null;
  }
  for (const chatId of Array.from(st.claudeChats.keys())) stopChatClaude(chatId);
  for (const chatId of Array.from(st.terminalChats.keys())) stopChatTerminal(chatId);
  st.chatModes.clear();
  st.chatQueues.clear();
  st.chatLanes.clear();
  st.claudeEpochs.clear();
  st.termEpochs.clear();
  st.callbackSeqs.clear();
  st.callbackEditQueues.clear();
  return getTelegramStatus();
}

export async function restartTelegramBot() {
  stopTelegramBot();
  return await startTelegramBot();
}

export function getTelegramStatus() {
  const st = getState();
  const claudeStatuses = Array.from(st.claudeChats.values()).map((b) => b.getStatus());
  const runningClaude = claudeStatuses.filter((c) => c.running);
  const firstClaude = runningClaude[0] || claudeStatuses[0] || {
    running: false,
    pid: null,
    busy: false,
    turnCount: 0,
    workDir: process.cwd(),
    permissionMode: "acceptEdits",
  };
  const claudeSummary = {
    ...firstClaude,
    running: runningClaude.length > 0,
    busy: claudeStatuses.some((c) => c.busy),
    turnCount: claudeStatuses.reduce((sum, c) => sum + (c.turnCount || 0), 0),
    activeChats: runningClaude.length,
    totalChats: claudeStatuses.length,
  };

  const termStatuses = Array.from(st.terminalChats.values()).map((e) => e.terminal.getStatus());
  const runningTerms = termStatuses.filter((t) => t.running);
  const firstTerm = runningTerms[0] || termStatuses[0] || {
    running: false,
    pid: null,
    mode: "pty",
    workDir: process.cwd(),
  };
  const terminalSummary = {
    ...firstTerm,
    running: runningTerms.length > 0,
    activeChats: runningTerms.length,
    totalChats: termStatuses.length,
  };

  return {
    running: st.running,
    starting: st.starting,
    startedAt: st.startedAt,
    botInfo: st.botInfo,
    lastError: st.lastError || null,
    activePairing: getActivePairingCode(),
    claude: claudeSummary,
    terminal: terminalSummary,
  };
}
