/**
 * Detect CLI tool identity from request headers/body.
 * Used to determine if a request can be passed through losslessly.
 */

// Map of CLI tool identifiers to provider IDs they are "native" to
const NATIVE_PAIRS = {
  "claude": ["claude", "anthropic"],
  "gemini-cli": ["gemini-cli"],
  "antigravity": ["antigravity"],
  "codex": ["codex"],
};

/**
 * Detect which CLI tool is making the request.
 * Returns one of: "claude" | "gemini-cli" | "antigravity" | "codex" | null
 * @param {object} headers - Lowercase header key/value object
 * @param {object} body    - Parsed request body
 */
export function detectClientTool(headers = {}, body = {}) {
  const ua = (headers["user-agent"] || "").toLowerCase();
  const xApp = (headers["x-app"] || "").toLowerCase();
  const openaiIntent = (headers["openai-intent"] || "").toLowerCase();
  const initiator = (headers["x-initiator"] || headers["X-Initiator"] || "").toLowerCase();
  const originator = (headers["originator"] || "").toLowerCase();

  // Antigravity: detected via body field (not header)
  if (body.userAgent === "antigravity") return "antigravity";

  // GitHub Copilot / OAI compatible extension using Copilot chat headers
  if (ua.includes("githubcopilotchat") || openaiIntent === "conversation-panel" || initiator === "user") {
    return "github-copilot";
  }

  // Claude Code / Claude CLI
  if (ua.includes("claude-cli") || ua.includes("claude-code") || xApp === "cli") return "claude";

  // Gemini CLI
  if (ua.includes("gemini-cli")) return "gemini-cli";

  // Codex CLI/Desktop — codex-tui is the current Rust CLI, codex-cli/codex_cli_rs legacy;
  // Codex Desktop identifies via UA "Codex Desktop" or originator "codex_work_desktop"
  if (ua.includes("codex-tui") || ua.includes("codex-cli") || ua.includes("codex_cli_rs") ||
      ua.includes("codex desktop") || originator.startsWith("codex_")) return "codex";

  // DeepSeek TUI
  if (ua.includes("deepseek-tui")) return "deepseek-tui";

  return null;
}

/**
 * Check if this CLI tool + provider pair should be passed through losslessly.
 * @param {string|null} clientTool - Result of detectClientTool()
 * @param {string} provider        - Provider ID (e.g. "claude", "gemini-cli")
 */
export function isNativePassthrough(clientTool, provider) {
  if (!clientTool) return false;
  const nativeProviders = NATIVE_PAIRS[clientTool];
  if (!nativeProviders) return false;
  // Support anthropic-compatible-* variants
  const normalizedProvider = provider.startsWith("anthropic-compatible")
    ? "anthropic"
    : provider;
  return nativeProviders.includes(normalizedProvider);
}

const CLIENT_SOURCE_RULES = [
  ["Hermes", /hermes/i],
  ["Antigravity", /antigravity/i],
  ["Claude Code", /claude-cli|claude-code|claude desktop/i],
  ["Cursor", /\bcursor\b/i],
  ["Windsurf", /windsurf|codeium/i],
  ["Codex", /codex-tui|codex-cli|codex_cli_rs|codex desktop|\bcodex_/i],
  ["Copilot", /githubcopilotchat/i],
  ["Gemini CLI", /gemini-cli/i],
  ["Roo Code", /roo[-_\s]?code|roo[-_\s]?cline/i],
  ["Kilo Code", /kilo[-_\s]?code/i],
  ["Cline", /\bcline\b/i],
  ["OpenCode", /opencode/i],
  ["Aider", /\baider\b/i],
  ["Zed", /\bzed\b/i],
  ["Goose", /\bgoose\b/i],
  ["Continue", /\bcontinue\b/i],
  ["Trae", /\btrae\b/i],
  ["Kiro", /\bkiro\b/i],
  ["Qoder", /\bqoder\b/i],
  ["Droid", /\bdroid\b/i],
  ["OpenClaw", /openclaw/i],
  ["DeepSeek TUI", /deepseek-tui/i],
];

const TOOL_LABELS = {
  claude: "Claude Code",
  "gemini-cli": "Gemini CLI",
  antigravity: "Antigravity",
  codex: "Codex",
  "github-copilot": "Copilot",
  "deepseek-tui": "DeepSeek TUI",
};

function readHeader(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  if (headers[name] !== undefined && headers[name] !== null) return String(headers[name]);
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && v !== undefined && v !== null) return String(v);
  }
  return "";
}

function sanitizeClientLabel(raw) {
  const cleaned = String(raw || "").replace(/[\r\n\t]+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > 32 ? cleaned.slice(0, 32).trim() : cleaned;
}

export function detectClientSource(headers = {}, body = {}) {
  const xClientName = readHeader(headers, "x-client-name");
  const xTitle = readHeader(headers, "x-title");
  const referer = readHeader(headers, "http-referer") || readHeader(headers, "referer");
  const originator = readHeader(headers, "originator");
  const xApp = readHeader(headers, "x-app");
  const ua = readHeader(headers, "user-agent");

  const combined = [xClientName, xTitle, referer, originator, xApp, ua].filter(Boolean).join(" ");
  if (combined) {
    for (const [label, pattern] of CLIENT_SOURCE_RULES) {
      if (pattern.test(combined)) return label;
    }
  }

  const normalizedHeaders = {
    "user-agent": ua,
    "x-app": xApp,
    "openai-intent": readHeader(headers, "openai-intent"),
    "x-initiator": readHeader(headers, "x-initiator"),
    originator,
  };
  const nativeTool = detectClientTool(normalizedHeaders, body);
  if (nativeTool && TOOL_LABELS[nativeTool]) return TOOL_LABELS[nativeTool];

  const customLabel = sanitizeClientLabel(xClientName || xTitle);
  if (customLabel) return customLabel;

  if (/curl\//i.test(ua)) return "curl";
  if (/openai\/python|anthropic\/python|python-httpx|python-requests|aiohttp/i.test(ua)) return "Python SDK";
  if (/openai\/js|anthropic\/js|ai-sdk|undici|\bnode\b/i.test(ua)) return "Node SDK";

  return null;
}
