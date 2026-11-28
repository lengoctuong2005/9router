export const DEFAULT_EVENT_LIMIT = 50;
export const MAX_EVENT_LIMIT = 100;

export const SENSITIVE_FIELD_KEYS = new Set([
  "prompt",
  "promptBody",
  "messages",
  "headers",
  "requestHeaders",
  "responseHeaders",
  "toolTranscript",
  "toolOutput",
  "reasoning",
  "thinking",
  "rawBody",
  "fileBody",
  "authorization",
  "cookie",
  "apiKey",
  "token",
  "secret",
]);

export const OBSERVED_SESSION_FIELDS = [
  "sessionId",
  "id",
  "title",
  "status",
  "source",
  "client",
  "harness",
  "provider",
  "model",
  "startedAt",
  "createdAt",
  "updatedAt",
  "endedAt",
  "eventCount",
  "redacted",
  "partial",
];

export const OBSERVED_EVENT_FIELDS = [
  "id",
  "eventId",
  "seq",
  "timestamp",
  "ts",
  "createdAt",
  "type",
  "kind",
  "eventType",
  "stage",
  "provider",
  "model",
  "status",
  "statusCode",
  "durationMs",
  "latencyMs",
  "redacted",
  "summary",
  "toolName",
  "error",
];

export function clampEventLimit(limit) {
  const num = Number(limit);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_EVENT_LIMIT;
  return Math.min(MAX_EVENT_LIMIT, Math.floor(num));
}

export function buildSessionsUrl() {
  return "/api/flight-recorder";
}

export function buildEventsUrl(sessionId, options = {}) {
  const safeId = encodeURIComponent(String(sessionId || ""));
  const limit = clampEventLimit(options.limit);
  const offsetNum = Number(options.offset);
  const offset = Number.isFinite(offsetNum) && offsetNum > 0 ? Math.floor(offsetNum) : 0;
  return `/api/flight-recorder?sessionId=${safeId}&limit=${limit}&offset=${offset}`;
}

export function buildBundleUrl(sessionId) {
  if (!sessionId) return "/api/flight-recorder/bundle";
  return `/api/flight-recorder/bundle?sessionId=${encodeURIComponent(String(sessionId))}`;
}

export function getSessionId(session) {
  if (!session || typeof session !== "object") return "";
  return String(session.sessionId || session.id || "");
}

export function pickObservedFields(record, allowedKeys) {
  if (!record || typeof record !== "object") return {};
  const result = {};
  for (const key of allowedKeys) {
    if (SENSITIVE_FIELD_KEYS.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    const val = record[key];
    if (val === undefined || val === null || val === "") continue;
    if (typeof val === "object") continue;
    result[key] = val;
  }
  return result;
}

export function parseSessionsResponse(status, payload) {
  if (status === 403) {
    return {
      state: "forbidden",
      sessions: [],
      partial: false,
      enabled: false,
      error: "Không có quyền truy cập (403). Cần xác thực hoặc quyền quản trị.",
      warning: "",
      arena: null,
      providers: [],
    };
  }
  if (status === 503 || payload?.enabled === false || payload?.disabled === true) {
    return {
      state: "disabled",
      sessions: [],
      partial: false,
      enabled: false,
      error: "",
      warning: payload?.reason || payload?.message || "",
      arena: null,
      providers: [],
    };
  }
  if (status >= 400 || status === 0) {
    return {
      state: "error",
      sessions: [],
      partial: false,
      enabled: true,
      error: payload?.error || payload?.message || `Không thể tải danh sách phiên (${status}).`,
      warning: "",
      arena: null,
      providers: [],
    };
  }

  const sessions = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.sessions)
      ? payload.sessions
      : [];
  const partial = Boolean(payload?.partial || payload?.truncated || payload?.warning);
  const warning = typeof payload?.warning === "string" ? payload.warning : "";
  const arena = payload?.arena && typeof payload.arena === "object" ? payload.arena : null;
  const providers = Array.isArray(payload?.providers) ? payload.providers : [];

  if (sessions.length === 0) {
    return {
      state: "empty",
      sessions: [],
      partial,
      enabled: true,
      error: "",
      warning,
      arena,
      providers,
    };
  }

  return {
    state: partial ? "partial" : "ready",
    sessions,
    partial,
    enabled: true,
    error: "",
    warning,
    arena,
    providers,
  };
}

export function parseEventsResponse(status, payload) {
  if (status === 403) {
    return {
      state: "forbidden",
      events: [],
      partial: false,
      hasMore: false,
      total: null,
      error: "Không có quyền truy cập sự kiện của phiên này (403).",
      warning: "",
    };
  }
  if (status === 503 || payload?.enabled === false || payload?.disabled === true) {
    return {
      state: "disabled",
      events: [],
      partial: false,
      hasMore: false,
      total: null,
      error: "",
      warning: payload?.reason || payload?.message || "Chronos đang tắt.",
    };
  }
  if (status >= 400 || status === 0) {
    return {
      state: "error",
      events: [],
      partial: false,
      hasMore: false,
      total: null,
      error: payload?.error || payload?.message || `Không thể tải sự kiện (${status}).`,
      warning: "",
    };
  }

  const events = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.events)
      ? payload.events
      : [];
  const partial = Boolean(payload?.partial || payload?.truncated || payload?.warning);
  const hasMore = Boolean(payload?.hasMore);
  const total = typeof payload?.total === "number" ? payload.total : null;
  const warning = typeof payload?.warning === "string" ? payload.warning : "";

  if (events.length === 0) {
    return {
      state: "empty",
      events: [],
      partial,
      hasMore: false,
      total,
      error: "",
      warning,
    };
  }

  return {
    state: partial ? "partial" : "ready",
    events,
    partial,
    hasMore,
    total,
    error: "",
    warning,
  };
}

export function getNextKeyboardIndex(currentIndex, key, totalCount) {
  if (!Number.isFinite(totalCount) || totalCount <= 0) return null;
  const safeCurrent = Number.isFinite(currentIndex) ? currentIndex : -1;
  if (key === "ArrowDown" || key === "ArrowRight") {
    return safeCurrent < 0 ? 0 : Math.min(totalCount - 1, safeCurrent + 1);
  }
  if (key === "ArrowUp" || key === "ArrowLeft") {
    return safeCurrent <= 0 ? 0 : safeCurrent - 1;
  }
  if (key === "Home") {
    return 0;
  }
  if (key === "End") {
    return totalCount - 1;
  }
  return null;
}

export function evaluateArenaState({
  enabled,
  arenaBackend,
  egressConsent,
  selectedProviders,
}) {
  if (!enabled) {
    return {
      backendUsable: false,
      canRun: false,
      reason: "Chronos đang tắt. Arena không khả dụng.",
    };
  }
  const backendUsable = Boolean(
    arenaBackend &&
      arenaBackend.available === true &&
      typeof arenaBackend.endpoint === "string" &&
      arenaBackend.endpoint.length > 0
  );
  if (!backendUsable) {
    return {
      backendUsable: false,
      canRun: false,
      reason: "Arena chưa sẵn sàng. Kiểm tra danh sách model được phép trong CHRONOS_ARENA_ALLOWLIST.",
    };
  }
  if (!egressConsent) {
    return {
      backendUsable: true,
      canRun: false,
      reason: "Cần xác nhận đồng ý gửi dữ liệu ra ngoài (egress) trước khi chạy.",
    };
  }
  const count = Array.isArray(selectedProviders) ? new Set(selectedProviders).size : 0;
  if (count < 2 || count > 4 || count !== selectedProviders.length) {
    return {
      backendUsable: true,
      canRun: false,
      reason: "Chọn từ 2 đến 4 model khác nhau để so sánh.",
    };
  }
  return {
    backendUsable: true,
    canRun: true,
    reason: "",
  };
}
