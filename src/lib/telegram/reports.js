import { getUsageStats, getRequestDetails, getRequestDetailById, getRecentLogs } from "@/lib/usageDb";
import { getProviderConnections } from "@/lib/localDb";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";
import { USAGE_APIKEY_PROVIDERS, USAGE_SUPPORTED_PROVIDERS, AI_PROVIDERS } from "@/shared/constants/providers";
import { isLeaseConnection } from "open-sse/services/minimaxCodeLease.js";
import {
  parseQuotaData,
  getRemainingPercentage,
  formatResetTime,
  getStatusEmoji,
  getConnectionLabel,
} from "@/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";
import { escapeHtml } from "./api";

const VALID_PERIODS = ["today", "24h", "7d", "30d", "all"];

function fmtNum(n) {
  const num = Number(n || 0);
  if (num >= 1e9) return `${(num / 1e9).toFixed(2)}B`;
  if (num >= 1e6) return `${(num / 1e6).toFixed(2)}M`;
  if (num >= 1e3) return `${(num / 1e3).toFixed(1)}K`;
  return String(Math.round(num));
}

function fmtUsd(n) {
  const num = Number(n || 0);
  return `$${num.toFixed(num >= 1 ? 2 : 4)}`;
}

function fmtTimeShort(ts) {
  if (!ts) return "-";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleString("en-GB", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function progressBar(pct, width = 10) {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  const filled = Math.round((clamped / 100) * width);
  return `${"█".repeat(filled)}${"░".repeat(width - filled)} ${clamped}%`;
}

function mapEntriesSorted(mapObj, limit = 8) {
  return Object.entries(mapObj || {})
    .map(([key, v]) => ({ key, ...(v || {}) }))
    .sort((a, b) => (b.requests || 0) - (a.requests || 0) || (b.cost || 0) - (a.cost || 0))
    .slice(0, limit);
}

export function buildUsageKeyboard(activePeriod) {
  return {
    inline_keyboard: [
      VALID_PERIODS.map((p) => ({
        text: p === activePeriod ? `[${p.toUpperCase()}]` : p.toUpperCase(),
        callback_data: `usage:${p}`,
      })),
      [
        { text: "Details", callback_data: `details:${activePeriod}` },
        { text: "Requests", callback_data: "req:1" },
        { text: "Quota", callback_data: "quota:all:1" },
        { text: "Menu", callback_data: "menu:main" },
      ],
    ],
  };
}

export async function formatUsageOverview(period = "today") {
  const safePeriod = VALID_PERIODS.includes(period) ? period : "today";
  const stats = await getUsageStats(safePeriod);

  const lines = [
    `<b>9Router Usage (${escapeHtml(safePeriod.toUpperCase())})</b>`,
    `Requests: <b>${fmtNum(stats.totalRequests)}</b> | Cost: <b>${fmtUsd(stats.totalCost)}</b>`,
    `Tokens: In <b>${fmtNum(stats.totalPromptTokens)}</b> | Cached <b>${fmtNum(stats.totalCachedTokens)}</b> | Out <b>${fmtNum(stats.totalCompletionTokens)}</b>`,
  ];

  if (stats.activeRequests?.length > 0) {
    lines.push("");
    lines.push(`<b>Active (${stats.activeRequests.length}):</b>`);
    for (const req of stats.activeRequests.slice(0, 5)) {
      lines.push(`• ${escapeHtml(req.model)} (${escapeHtml(req.provider)}) ×${req.count}`);
    }
  }

  const topProviders = mapEntriesSorted(stats.byProvider, 6);
  if (topProviders.length > 0) {
    lines.push("");
    lines.push("<b>By Provider:</b>");
    for (const p of topProviders) {
      const tok = (p.promptTokens || 0) + (p.completionTokens || 0);
      lines.push(`• <code>${escapeHtml(p.key)}</code>: ${p.requests || 0} rq | ${fmtNum(tok)} tok | ${fmtUsd(p.cost)}`);
    }
  }

  const topModels = mapEntriesSorted(stats.byModel, 6);
  if (topModels.length > 0) {
    lines.push("");
    lines.push("<b>Top Models:</b>");
    for (const m of topModels) {
      const label = m.rawModel || m.key;
      const tok = (m.promptTokens || 0) + (m.completionTokens || 0);
      lines.push(`• <code>${escapeHtml(label)}</code>: ${m.requests || 0} rq | ${fmtNum(tok)} tok`);
    }
  }

  const recent = (stats.recentRequests || []).slice(0, 5);
  if (recent.length > 0) {
    lines.push("");
    lines.push("<b>Recent Requests:</b>");
    for (const r of recent) {
      const ok = !r.status || r.status === "ok" || r.status === "success" ? "🟢" : "🔴";
      lines.push(`${ok} <code>${escapeHtml(r.model || "-")}</code> (${fmtNum(r.promptTokens)}↑/${fmtNum(r.completionTokens)}↓) • ${fmtTimeShort(r.timestamp)}`);
    }
  }

  return { text: lines.join("\n"), replyMarkup: buildUsageKeyboard(safePeriod) };
}

export async function formatUsageDetails(period = "7d") {
  const safePeriod = VALID_PERIODS.includes(period) ? period : "7d";
  const stats = await getUsageStats(safePeriod);
  const lines = [`<b>Usage Details (${escapeHtml(safePeriod.toUpperCase())})</b>`];

  const byAccount = mapEntriesSorted(stats.byAccount, 8);
  if (byAccount.length > 0) {
    lines.push("");
    lines.push("<b>By Account:</b>");
    for (const a of byAccount) {
      const label = a.accountName || a.key;
      const tok = (a.promptTokens || 0) + (a.completionTokens || 0);
      lines.push(`• ${escapeHtml(label)}: ${a.requests || 0} rq | ${fmtNum(tok)} tok | ${fmtUsd(a.cost)}`);
    }
  }

  const byApiKey = mapEntriesSorted(stats.byApiKey, 6);
  if (byApiKey.length > 0) {
    lines.push("");
    lines.push("<b>By API Key:</b>");
    for (const k of byApiKey) {
      const label = k.keyName || k.apiKeyMasked || "API key";
      lines.push(`• ${escapeHtml(label)}: ${k.requests || 0} rq | ${fmtUsd(k.cost)}`);
    }
  }

  const byEndpoint = mapEntriesSorted(stats.byEndpoint, 6);
  if (byEndpoint.length > 0) {
    lines.push("");
    lines.push("<b>By Endpoint:</b>");
    for (const ep of byEndpoint) {
      lines.push(`• <code>${escapeHtml(ep.endpoint || ep.key)}</code>: ${ep.requests || 0} rq`);
    }
  }

  const last10 = (stats.last10Minutes || []).reduce(
    (acc, b) => ({ rq: acc.rq + (b.requests || 0), tok: acc.tok + (b.promptTokens || 0) + (b.completionTokens || 0) }),
    { rq: 0, tok: 0 }
  );
  lines.push("");
  lines.push(`Last 10m burn: <b>${last10.rq}</b> rq | <b>${fmtNum(last10.tok)}</b> tok`);

  return { text: lines.join("\n"), replyMarkup: buildUsageKeyboard(safePeriod) };
}

export async function formatRequestLogs({ page = 1, pageSize = 8, provider = "", status = "" } = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const filter = { page: safePage, pageSize };
  if (provider) filter.provider = provider;
  if (status) filter.status = status;

  const res = await getRequestDetails(filter);
  const details = res?.details || [];
  const pagination = res?.pagination || { page: safePage, totalPages: 1, totalItems: details.length };

  if (details.length === 0 && safePage === 1 && !provider && !status) {
    const logs = await getRecentLogs(15);
    if (!logs.length) {
      return {
        text: "<b>Request History</b>\nNo requests recorded yet.",
        replyMarkup: { inline_keyboard: [[{ text: "Usage", callback_data: "usage:today" }, { text: "Refresh", callback_data: "req:1" }, { text: "Menu", callback_data: "menu:main" }]] },
      };
    }
    const lines = ["<b>Recent Gateway Logs:</b>", "<pre>"];
    for (const line of logs.slice(0, 15)) lines.push(escapeHtml(redactSecretText(line)));
    lines.push("</pre>");
    return {
      text: lines.join("\n"),
      replyMarkup: { inline_keyboard: [[{ text: "Usage", callback_data: "usage:today" }, { text: "Refresh", callback_data: "req:1" }, { text: "Menu", callback_data: "menu:main" }]] },
    };
  }

  const lines = [
    `<b>Requests (Page ${pagination.page}/${Math.max(1, pagination.totalPages)} • Total ${pagination.totalItems})</b>`,
  ];
  const detailButtons = [];

  for (let i = 0; i < details.length; i += 1) {
    const d = details[i];
    const ok = !d.error && (!d.status || d.status === "ok" || d.status === "success" || d.status === 200);
    const icon = ok ? "🟢" : "🔴";
    const tokens = d.tokens || {};
    const inTok = tokens.prompt_tokens || tokens.input_tokens || 0;
    const outTok = tokens.completion_tokens || tokens.output_tokens || 0;
    const cachedTok = tokens.cached_tokens || tokens.cache_read_input_tokens || 0;
    const latency = d.latency?.total ?? d.duration ?? d.latencyMs ?? null;
    const latencyStr = latency !== null ? `${Math.round(latency)}ms` : "-";
    const detailId = String(d.id || "");
    lines.push(
      `${icon} <b>${i + 1}.</b> <code>${escapeHtml(d.model || "-")}</code> [${escapeHtml(d.provider || "-")}]\n` +
      `   ${fmtTimeShort(d.timestamp)} | ${fmtNum(inTok)}↑ ${fmtNum(cachedTok)}⚡ ${fmtNum(outTok)}↓ | ${latencyStr} | ${fmtUsd(d.cost)}`
    );
    if (detailId) {
      const cb = Buffer.byteLength(`reqid:${detailId}`, "utf8") <= 64 ? `reqid:${detailId}` : `reqid:${detailId.slice(0, 22)}`;
      detailButtons.push({ text: `#${i + 1}`, callback_data: cb });
    }
  }

  lines.push("");
  lines.push("Tap a number button or run <code>/req &lt;id&gt;</code> for details.");

  const navRow = [];
  if (pagination.hasPrev) navRow.push({ text: "Prev", callback_data: `req:${pagination.page - 1}` });
  navRow.push({ text: "Refresh", callback_data: `req:${pagination.page}` });
  if (pagination.hasNext) navRow.push({ text: "Next", callback_data: `req:${pagination.page + 1}` });
  navRow.push({ text: "Menu", callback_data: "menu:main" });

  const keyboard = [];
  if (detailButtons.length > 0) keyboard.push(detailButtons.slice(0, 4));
  if (detailButtons.length > 4) keyboard.push(detailButtons.slice(4, 8));
  keyboard.push(navRow);

  return { text: lines.join("\n"), replyMarkup: { inline_keyboard: keyboard } };
}

export async function formatRequestById(idOrPrefix) {
  const needle = String(idOrPrefix || "").trim();
  if (!needle) return { text: "Usage: <code>/req &lt;id&gt;</code>" };

  let detail = await getRequestDetailById(needle);
  if (!detail) {
    const recent = await getRequestDetails({ page: 1, pageSize: 50 });
    detail = (recent.details || []).find((d) => String(d.id || "").startsWith(needle)) || null;
  }
  if (!detail) {
    return { text: `Request not found: <code>${escapeHtml(needle)}</code>` };
  }

  const tokens = detail.tokens || {};
  const inTok = tokens.prompt_tokens || tokens.input_tokens || 0;
  const outTok = tokens.completion_tokens || tokens.output_tokens || 0;
  const cachedTok = tokens.cached_tokens || tokens.cache_read_input_tokens || 0;
  const lines = [
    `<b>Request Detail</b>`,
    `ID: <code>${escapeHtml(detail.id || "-")}</code>`,
    `Time: ${escapeHtml(fmtTimeShort(detail.timestamp))}`,
    `Provider: <b>${escapeHtml(detail.provider || "-")}</b> | Model: <code>${escapeHtml(detail.model || "-")}</code>`,
    `Status: <b>${escapeHtml(String(detail.status || "ok"))}</b> | Endpoint: <code>${escapeHtml(detail.endpoint || "-")}</code>`,
    `Tokens: In <b>${fmtNum(inTok)}</b> | Cached <b>${fmtNum(cachedTok)}</b> | Out <b>${fmtNum(outTok)}</b>`,
    `Cost: <b>${fmtUsd(detail.cost)}</b>`,
  ];
  if (detail.latency && typeof detail.latency === "object") {
    const ttft = detail.latency.ttft ?? detail.latency.firstToken ?? "-";
    const total = detail.latency.total ?? "-";
    lines.push(`Latency: TTFT ${escapeHtml(String(ttft))}ms | Total ${escapeHtml(String(total))}ms`);
  }
  if (detail.connectionId) lines.push(`Connection: <code>${escapeHtml(detail.connectionId)}</code>`);
  if (detail.error) lines.push(`Error: <pre>${escapeHtml(redactSecretText(String(detail.error)).slice(0, 600))}</pre>`);

  return {
    text: lines.join("\n"),
    replyMarkup: { inline_keyboard: [[{ text: "Back to Requests", callback_data: "req:1" }, { text: "Menu", callback_data: "menu:main" }]] },
  };
}

const QUOTA_CACHE_TTL_MS = 20000;
const QUOTA_ERROR_CACHE_TTL_MS = 5000;
const QUOTA_TIMEOUT_MS = 5000;
const quotaCache = new Map();
const quotaInFlight = new Map();

export function pruneExpiredQuotaCache(now = Date.now()) {
  for (const [key, entry] of quotaCache.entries()) {
    if (!entry || entry.expiresAt <= now) quotaCache.delete(key);
  }
}

function isQuotaEligible(connection) {
  return USAGE_SUPPORTED_PROVIDERS.includes(connection.provider) && (
    connection.authType === "oauth" ||
    isLeaseConnection(connection) ||
    USAGE_APIKEY_PROVIDERS.includes(connection.provider)
  );
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchSingleConnectionQuota(conn, force) {
  const proxyConfig = await resolveConnectionProxyConfig(conn.providerSpecificData);
  const proxyOptions = {
    connectionProxyEnabled: proxyConfig.connectionProxyEnabled === true,
    connectionProxyUrl: proxyConfig.connectionProxyUrl || "",
    connectionNoProxy: proxyConfig.connectionNoProxy || "",
    vercelRelayUrl: proxyConfig.vercelRelayUrl || "",
    strictProxy: false,
  };

  let current = conn;
  if (current.authType === "oauth") {
    const refreshed = await refreshAndUpdateCredentials(current, false, proxyOptions);
    current = refreshed.connection;
  }

  const usage = await getUsageForProvider(current, proxyOptions, { force });
  const parsed = parseQuotaData(current.provider, usage);
  return { usage, parsed };
}

async function fetchSingleConnectionQuotaCached(conn, force) {
  const cacheKey = String(conn.id || "");
  if (!force && cacheKey) {
    const cached = quotaCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
  }
  if (cacheKey && quotaInFlight.has(cacheKey)) {
    return await quotaInFlight.get(cacheKey);
  }
  const run = (async () => {
    try {
      const value = { ok: true, ...(await withTimeout(fetchSingleConnectionQuota(conn, force), QUOTA_TIMEOUT_MS, "Quota")) };
      if (cacheKey) {
        quotaCache.set(cacheKey, { expiresAt: Date.now() + QUOTA_CACHE_TTL_MS, value });
      }
      return value;
    } catch (err) {
      const value = { ok: false, error: err?.message || "Quota fetch failed" };
      if (cacheKey) {
        quotaCache.set(cacheKey, { expiresAt: Date.now() + QUOTA_ERROR_CACHE_TTL_MS, value });
      }
      return value;
    } finally {
      if (cacheKey && quotaInFlight.get(cacheKey) === run) {
        quotaInFlight.delete(cacheKey);
      }
    }
  })();
  if (cacheKey) quotaInFlight.set(cacheKey, run);
  return await run;
}

async function resolveQuotaSelection(providerFilter = "all", page = 1) {
  const allConnections = await getProviderConnections();
  const eligible = allConnections
    .filter(isQuotaEligible)
    .sort((a, b) => (a.priority ?? 9999) - (b.priority ?? 9999) || (a.provider || "").localeCompare(b.provider || ""));
  const providers = Array.from(new Set(eligible.map((c) => c.provider))).sort();
  const activeFilter = providerFilter !== "all" && providers.includes(providerFilter) ? providerFilter : "all";
  const filtered = activeFilter === "all" ? eligible : eligible.filter((c) => c.provider === activeFilter);
  const pageSize = 6;
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.max(1, Math.min(Number(page) || 1, totalPages));
  const slice = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);
  return { eligible, providers, activeFilter, totalPages, safePage, slice };
}

export async function hasFreshQuotaSlice(providerFilter = "all", page = 1) {
  const { slice } = await resolveQuotaSelection(providerFilter, page);
  if (slice.length === 0) return true;
  const now = Date.now();
  return slice.every((conn) => {
    const cached = quotaCache.get(String(conn.id || ""));
    return Boolean(cached && cached.expiresAt > now);
  });
}

export async function formatQuotaReport({ providerFilter = "all", page = 1, force = false } = {}) {
  const { eligible, providers, activeFilter, totalPages, safePage, slice } = await resolveQuotaSelection(providerFilter, page);

  if (eligible.length === 0) {
    return {
      text: "<b>Quota Tracker</b>\nNo OAuth or quota-supported providers connected.",
      replyMarkup: { inline_keyboard: [[{ text: "Usage", callback_data: "usage:today" }, { text: "Menu", callback_data: "menu:main" }]] },
    };
  }

  const results = new Array(slice.length);
  let cursor = 0;
  const workerCount = Math.min(6, slice.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < slice.length) {
        const idx = cursor++;
        results[idx] = await fetchSingleConnectionQuotaCached(slice[idx], force);
      }
    })
  );

  const lines = [
    `<b>Quota Tracker (${escapeHtml(activeFilter.toUpperCase())} • Page ${safePage}/${totalPages})</b>`,
  ];

  for (let i = 0; i < slice.length; i += 1) {
    const conn = slice[i];
    const res = results[i];
    const pName = AI_PROVIDERS[conn.provider]?.name || conn.provider;
    const label = getConnectionLabel(conn) || conn.id.slice(0, 8);
    const activeBadge = conn.isActive === false ? " [OFF]" : "";
    lines.push("");
    lines.push(`<b>${escapeHtml(pName)}</b> — ${escapeHtml(label)}${activeBadge}`);

    if (!res.ok) {
      lines.push(`  🔴 ${escapeHtml(redactSecretText(String(res.error)).slice(0, 140))}`);
      continue;
    }

    if (res.parsed.length === 0) {
      const msg = res.usage?.message ? redactSecretText(String(res.usage.message)) : (res.usage?.plan ? `Plan: ${res.usage.plan}` : "No quota windows");
      lines.push(`  ℹ️ ${escapeHtml(msg)}`);
      continue;
    }

    for (const q of res.parsed.slice(0, 5)) {
      if (q.unlimited) {
        lines.push(`  🟢 ${escapeHtml(q.name)}: Unlimited`);
        continue;
      }
      const pct = getRemainingPercentage(q);
      const emoji = getStatusEmoji(pct);
      const reset = q.resetAt ? ` (${formatResetTime(q.resetAt)})` : "";
      lines.push(`  ${emoji} ${escapeHtml(q.name)}: <code>${progressBar(pct)}</code>${escapeHtml(reset)}`);
    }
  }

  const keyboard = [];
  const filterButtons = [
    { text: activeFilter === "all" ? "[All]" : "All", callback_data: "quota:all:1" },
    ...providers.slice(0, 3).map((p) => ({
      text: activeFilter === p ? `[${p}]` : p,
      callback_data: `quota:${p}:1`,
    })),
  ];
  keyboard.push(filterButtons);

  const navRow = [];
  if (safePage > 1) navRow.push({ text: "Prev", callback_data: `quota:${activeFilter}:${safePage - 1}` });
  navRow.push({ text: "Refresh", callback_data: `quota:${activeFilter}:${safePage}:force` });
  if (safePage < totalPages) navRow.push({ text: "Next", callback_data: `quota:${activeFilter}:${safePage + 1}` });
  navRow.push({ text: "Menu", callback_data: "menu:main" });
  keyboard.push(navRow);

  return { text: lines.join("\n"), replyMarkup: { inline_keyboard: keyboard } };
}
