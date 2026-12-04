import { NextResponse } from "next/server";
import { hasValidApiKey, hasValidCliToken, hasValidToken, isLocalRequest } from "@/dashboardGuard";
import { getAccountConcurrencySnapshot } from "@/sse/services/accountConcurrency";
import { getSettings } from "@/lib/localDb";
import * as usageRepo from "@/lib/db/repos/usageRepo";

const METRICS_USAGE_CACHE_TTL_MS = 5000;

function sanitizeMetricValue(value, nonNegative = true) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  if (nonNegative && num < 0) return 0;
  return num;
}

function formatPrometheusMetric(name, type, help, value) {
  return `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n${name} ${sanitizeMetricValue(value)}`;
}

function resolveUsageReader() {
  try {
    if (typeof usageRepo.getUsageTotals === "function") {
      return { fn: usageRepo.getUsageTotals, mode: "totals" };
    }
  } catch {
  }
  return { fn: usageRepo.getUsageStats, mode: "stats" };
}

async function fetchUsageTotals(reader) {
  const usage = reader.mode === "totals" ? await reader.fn() : await reader.fn("all");
  const computedTokens =
    sanitizeMetricValue(usage?.totalPromptTokens) + sanitizeMetricValue(usage?.totalCompletionTokens);
  return {
    requestsTotal: sanitizeMetricValue(usage?.totalRequests ?? usage?.requestsTotal),
    tokensTotal: sanitizeMetricValue(computedTokens > 0 ? computedTokens : usage?.tokensTotal),
    costUsdTotal: sanitizeMetricValue(usage?.totalCost ?? usage?.costUsdTotal),
  };
}

async function getCachedUsageTotals() {
  const now = Date.now();
  const reader = resolveUsageReader();
  const activeFn = reader.fn;
  const cached = globalThis._9routerMetricsUsageCache;
  if (cached && now - cached.ts < METRICS_USAGE_CACHE_TTL_MS && cached.fn === activeFn) {
    return cached.value;
  }

  if (!globalThis._9routerMetricsUsageInFlight) {
    globalThis._9routerMetricsUsageInFlight = (async () => {
      try {
        const value = await fetchUsageTotals(reader);
        globalThis._9routerMetricsUsageCache = { ts: Date.now(), fn: activeFn, value };
        return value;
      } catch (err) {
        if (cached && cached.fn === activeFn && cached.value) {
          return cached.value;
        }
        throw err;
      } finally {
        globalThis._9routerMetricsUsageInFlight = null;
      }
    })();
  }

  return await globalThis._9routerMetricsUsageInFlight;
}

export async function GET(request) {
  const isPrivileged =
    isLocalRequest(request) ||
    (await hasValidToken(request)) ||
    (await hasValidCliToken(request));
  const isApiKeyOnly = !isPrivileged && (await hasValidApiKey(request));

  if (!isPrivileged && !isApiKeyOnly) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const settings = await getSettings().catch(() => null);
  const concurrency = getAccountConcurrencySnapshot(Date.now(), settings);
  const totalActive = sanitizeMetricValue(concurrency?.totalActive);
  const openCircuitCount = sanitizeMetricValue(concurrency?.openCircuitCount);
  const mem = process.memoryUsage();
  const rssBytes = sanitizeMetricValue(mem?.rss);
  const heapUsedBytes = sanitizeMetricValue(mem?.heapUsed);
  const uptimeSeconds = sanitizeMetricValue(Math.floor(process.uptime()));

  let requestsTotal = 0;
  let tokensTotal = 0;
  let costUsdTotal = 0;
  try {
    const totals = await getCachedUsageTotals();
    requestsTotal = sanitizeMetricValue(totals.requestsTotal);
    tokensTotal = sanitizeMetricValue(totals.tokensTotal);
    costUsdTotal = sanitizeMetricValue(totals.costUsdTotal);
  } catch {
  }

  const url = new URL(request.url);
  if (url.searchParams.get("format") === "json") {
    const safeConcurrency = isApiKeyOnly
      ? {
          totalActive,
          openCircuitCount,
          accounts: [],
          openCircuits: [],
        }
      : {
          ...concurrency,
          totalActive,
          openCircuitCount,
        };
    return NextResponse.json({
      concurrency: safeConcurrency,
      process: {
        rssBytes,
        heapUsedBytes,
        uptimeSeconds,
      },
      usage: {
        requestsTotal,
        tokensTotal,
        costUsdTotal,
      },
    });
  }

  const body = [
    formatPrometheusMetric(
      "ninerouter_inflight_requests",
      "gauge",
      "Total active in-flight requests across all accounts",
      totalActive
    ),
    formatPrometheusMetric(
      "ninerouter_account_circuit_open",
      "gauge",
      "Number of currently open per-account circuit breakers",
      openCircuitCount
    ),
    formatPrometheusMetric(
      "ninerouter_process_rss_bytes",
      "gauge",
      "Resident set size memory in bytes",
      rssBytes
    ),
    formatPrometheusMetric(
      "ninerouter_process_heap_used_bytes",
      "gauge",
      "V8 heap used memory in bytes",
      heapUsedBytes
    ),
    formatPrometheusMetric(
      "ninerouter_process_uptime_seconds",
      "gauge",
      "Process uptime in seconds",
      uptimeSeconds
    ),
    formatPrometheusMetric(
      "ninerouter_requests_total",
      "counter",
      "Total recorded requests",
      requestsTotal
    ),
    formatPrometheusMetric(
      "ninerouter_tokens_total",
      "counter",
      "Total recorded prompt and completion tokens",
      tokensTotal
    ),
    formatPrometheusMetric(
      "ninerouter_cost_usd_total",
      "counter",
      "Total recorded cost in USD",
      costUsdTotal
    ),
  ].join("\n") + "\n";

  return new NextResponse(body, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
