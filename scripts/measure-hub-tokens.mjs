import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FIXED_PROMPTS = [
  {
    id: "code-en",
    domain: "code",
    lang: "en",
    prompt: "Refactor the Next.js API route handler to validate JSON payloads and add unit tests",
  },
  {
    id: "code-vi",
    domain: "code",
    lang: "vi",
    prompt: "Tối ưu hàm xử lý API trong Next.js, kiểm tra đầu vào JSON và viết unit test",
  },
  {
    id: "hardware-en",
    domain: "hardware",
    lang: "en",
    prompt: "Review the KiCad PCB schematic power rails and run DRC clearance checks",
  },
  {
    id: "hardware-vi",
    domain: "hardware",
    lang: "vi",
    prompt: "Kiểm tra sơ đồ nguyên lý KiCad, đường nguồn và chạy DRC cho mạch PCB",
  },
  {
    id: "research-en",
    domain: "research",
    lang: "en",
    prompt: "Compare SQLite FTS5 and vector search tradeoffs for local session indexing",
  },
  {
    id: "research-vi",
    domain: "research",
    lang: "vi",
    prompt: "So sánh đánh đổi giữa SQLite FTS5 và vector search khi lập chỉ mục phiên cục bộ",
  },
  {
    id: "web-en",
    domain: "web",
    lang: "en",
    prompt: "Build a responsive Tailwind dashboard table with accessible keyboard navigation",
  },
  {
    id: "web-vi",
    domain: "web",
    lang: "vi",
    prompt: "Tạo bảng dashboard bằng Tailwind responsive và hỗ trợ điều hướng bàn phím",
  },
  {
    id: "eco-en",
    domain: "eco",
    lang: "en",
    prompt: "Check current routing status and summarize active rules with minimal tokens",
  },
  {
    id: "eco-vi",
    domain: "eco",
    lang: "vi",
    prompt: "Kiểm tra trạng thái định tuyến hiện tại và tóm tắt rules đang bật với ít token nhất",
  },
];

export function estTokensFromBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.ceil(num / 4);
}

export function estTokensFromText(text) {
  if (text == null) return 0;
  return estTokensFromBytes(Buffer.byteLength(String(text), "utf8"));
}

function safeReadFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const text = fs.readFileSync(filePath, "utf8");
    return { bytes: stat.size, text };
  } catch {
    return null;
  }
}

function safeListMarkdownFiles(dirPath) {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => path.join(dirPath, entry.name))
      .sort();
  } catch {
    return [];
  }
}

export function parseFrontmatter(content) {
  const text = String(content || "");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return {
      hasFrontmatter: false,
      rawBytes: 0,
      trigger: "",
      data: {},
    };
  }

  const block = match[1];
  const data = {};
  for (const line of block.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const rawVal = line.slice(idx + 1).trim();
    const unquoted = rawVal.replace(/^["']|["']$/g, "");
    if (key) data[key] = unquoted;
  }

  return {
    hasFrontmatter: true,
    rawBytes: Buffer.byteLength(match[0], "utf8"),
    trigger: typeof data.trigger === "string" ? data.trigger.trim().toLowerCase() : "",
    data,
  };
}

export function measureClaudeStatic(claudeDir) {
  const claudeMd = safeReadFile(path.join(claudeDir, "CLAUDE.md"));
  const claudeMdBytes = claudeMd ? claudeMd.bytes : 0;
  const claudeMdTokens = estTokensFromBytes(claudeMdBytes);

  const ruleFiles = safeListMarkdownFiles(path.join(claudeDir, "rules"));
  let rulesBytes = 0;
  for (const filePath of ruleFiles) {
    const file = safeReadFile(filePath);
    if (file) rulesBytes += file.bytes;
  }
  const rulesTokens = estTokensFromBytes(rulesBytes);

  const favoritesReferenced = claudeMd ? /\bFAVORITES\.md\b/i.test(claudeMd.text) : false;
  let favoritesBytes = 0;
  if (favoritesReferenced) {
    const localFavorites = safeReadFile(path.join(claudeDir, "FAVORITES.md"));
    const geminiFavorites = localFavorites
      ? null
      : safeReadFile(path.join(path.dirname(claudeDir), ".gemini", "FAVORITES.md"));
    const found = localFavorites || geminiFavorites;
    if (found) favoritesBytes = found.bytes;
  }
  const favoritesTokens = estTokensFromBytes(favoritesBytes);

  const activeAgentsDir = path.join(claudeDir, "agents_active");
  const fallbackAgentsDir = path.join(claudeDir, "agents");
  const activeAgentFiles = safeListMarkdownFiles(activeAgentsDir);
  const agentFiles = activeAgentFiles.length > 0 ? activeAgentFiles : safeListMarkdownFiles(fallbackAgentsDir);
  let agentsBytes = 0;
  let agentsCount = 0;
  for (const filePath of agentFiles) {
    const file = safeReadFile(filePath);
    if (!file) continue;
    agentsCount += 1;
    agentsBytes += parseFrontmatter(file.text).rawBytes;
  }
  const agentsTokens = estTokensFromBytes(agentsBytes);

  const totalAlwaysLoadedTokens = claudeMdTokens + rulesTokens + favoritesTokens + agentsTokens;

  return {
    claudeMdBytes,
    claudeMdTokens,
    rulesCount: ruleFiles.length,
    rulesBytes,
    rulesTokens,
    favoritesReferenced,
    favoritesBytes,
    favoritesTokens,
    agentsCount,
    agentsBytes,
    agentsTokens,
    totalAlwaysLoadedTokens,
  };
}

export function measureGeminiStatic(geminiDir) {
  const geminiMd = safeReadFile(path.join(geminiDir, "GEMINI.md"));
  const geminiMdBytes = geminiMd ? geminiMd.bytes : 0;
  const geminiMdTokens = estTokensFromBytes(geminiMdBytes);

  const ruleFiles = safeListMarkdownFiles(path.join(geminiDir, "rules"));
  let alwaysOnRulesCount = 0;
  let alwaysOnRulesBytes = 0;
  let otherRulesCount = 0;
  let otherRulesBytes = 0;

  for (const filePath of ruleFiles) {
    const file = safeReadFile(filePath);
    if (!file) continue;
    const fm = parseFrontmatter(file.text);
    if (fm.trigger === "always_on") {
      alwaysOnRulesCount += 1;
      alwaysOnRulesBytes += file.bytes;
    } else {
      otherRulesCount += 1;
      otherRulesBytes += file.bytes;
    }
  }

  const alwaysOnRulesTokens = estTokensFromBytes(alwaysOnRulesBytes);
  const otherRulesTokens = estTokensFromBytes(otherRulesBytes);
  const totalAlwaysLoadedTokens = geminiMdTokens + alwaysOnRulesTokens;

  return {
    geminiMdBytes,
    geminiMdTokens,
    alwaysOnRulesCount,
    alwaysOnRulesBytes,
    alwaysOnRulesTokens,
    otherRulesCount,
    otherRulesBytes,
    otherRulesTokens,
    totalAlwaysLoadedTokens,
    totalAllRulesTokens: alwaysOnRulesTokens + otherRulesTokens,
  };
}

export function measureStaticTokens(homeDir) {
  const resolvedHome = path.resolve(homeDir || os.homedir());
  const claude = measureClaudeStatic(path.join(resolvedHome, ".claude"));
  const gemini = measureGeminiStatic(path.join(resolvedHome, ".gemini"));
  return {
    homeDir: resolvedHome,
    claude,
    gemini,
    totalAlwaysLoadedTokens: claude.totalAlwaysLoadedTokens + gemini.totalAlwaysLoadedTokens,
  };
}

function extractInjectedTokens(payload) {
  if (!payload || typeof payload !== "object") return 0;
  for (const key of ["injectedTokens", "estTokens", "tokens", "totalTokens"]) {
    const val = Number(payload[key]);
    if (Number.isFinite(val) && val >= 0) return Math.round(val);
  }
  if (typeof payload.context === "string") return estTokensFromText(payload.context);
  if (typeof payload.injectedContext === "string") return estTokensFromText(payload.injectedContext);
  return 0;
}

export async function probeNativeGuidePrompts({
  baseUrl,
  prompts = FIXED_PROMPTS,
  fetchImpl = fetch,
} = {}) {
  const parsed = new URL(baseUrl);
  const origin = parsed.origin;
  const endpoint = new URL("/api/native-guide", origin).toString();

  const results = [];
  let totalInjectedTokens = 0;

  for (const item of prompts) {
    try {
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          action: "route",
          prompt: item.prompt,
        }),
      });
      const payload = await res.json().catch(() => null);
      const injectedTokens = res.ok ? extractInjectedTokens(payload) : 0;
      totalInjectedTokens += injectedTokens;
      results.push({
        id: item.id,
        domain: item.domain,
        lang: item.lang,
        ok: Boolean(res.ok),
        status: res.status,
        injectedTokens,
      });
    } catch (error) {
      results.push({
        id: item.id,
        domain: item.domain,
        lang: item.lang,
        ok: false,
        status: 0,
        injectedTokens: 0,
        error: error?.message || "Request failed",
      });
    }
  }

  const avgInjectedTokens = results.length > 0 ? Math.round(totalInjectedTokens / results.length) : 0;

  return {
    baseUrl: origin,
    promptCount: results.length,
    totalInjectedTokens,
    avgInjectedTokens,
    results,
  };
}

export function appendMeasurementRecord(homeDir, record) {
  const resolvedHome = path.resolve(homeDir || os.homedir());
  const targetPath = path.join(resolvedHome, ".9router", "token-measurements.jsonl");
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.appendFileSync(targetPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  return targetPath;
}

export function parseCliArgs(argv = []) {
  const options = {
    home: "",
    baseUrl: "",
    json: false,
    append: false,
    label: "",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--append") {
      options.append = true;
    } else if (arg === "--home" && i + 1 < argv.length) {
      options.home = argv[++i];
    } else if (arg.startsWith("--home=")) {
      options.home = arg.slice(7);
    } else if (arg === "--base-url" && i + 1 < argv.length) {
      options.baseUrl = argv[++i];
    } else if (arg.startsWith("--base-url=")) {
      options.baseUrl = arg.slice(11);
    } else if (arg === "--label" && i + 1 < argv.length) {
      options.label = argv[++i];
    } else if (arg.startsWith("--label=")) {
      options.label = arg.slice(8);
    }
  }

  return options;
}

export async function runMeasurement(options = {}) {
  const homeDir = path.resolve(options.home || process.env.HOME || os.homedir());
  const staticAudit = measureStaticTokens(homeDir);
  const routing = options.baseUrl
    ? await probeNativeGuidePrompts({ baseUrl: options.baseUrl, fetchImpl: options.fetchImpl })
    : null;

  const record = {
    ts: new Date().toISOString(),
    homeDir,
    label: options.label || null,
    static: staticAudit,
    routing,
  };

  if (options.append) {
    appendMeasurementRecord(homeDir, record);
  }

  return record;
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  const record = await runMeasurement(options);
  if (options.json) {
    process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
    return;
  }

  const lines = [
    `Home: ${record.homeDir}`,
    `Claude always-loaded: ${record.static.claude.totalAlwaysLoadedTokens} tok`,
    `Gemini always-loaded: ${record.static.gemini.totalAlwaysLoadedTokens} tok (other rules: ${record.static.gemini.otherRulesTokens} tok)`,
    `Total static always-loaded: ${record.static.totalAlwaysLoadedTokens} tok`,
  ];
  if (record.routing) {
    lines.push(
      `Native-guide (${record.routing.promptCount} prompts): total=${record.routing.totalInjectedTokens} tok, avg=${record.routing.avgInjectedTokens} tok`
    );
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`${err?.stack || err?.message || String(err)}\n`);
    process.exitCode = 1;
  });
}
