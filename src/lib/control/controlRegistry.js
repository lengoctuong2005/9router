import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent, fetch as undiciFetch } from "undici";
import { isWeakSecretValue } from "@/lib/auth/dashboardSession";
import { getSettings, updateSettings } from "@/lib/localDb";
import { makeKv } from "@/lib/db/helpers/kvStore";
import { listAllHooks } from "@/lib/hooks/hookRegistry";
import {
  CLAUDE_DENY_PRESETS,
  CLAUDE_MODES,
  getPermissionsState,
  hardenHostFilePermissions,
  probeStackHealth,
  reapMcpChildren,
  setClaudeDefaultMode,
  setHermesPolicy,
  toggleClaudeDenyPreset,
} from "@/lib/permissions/permissionsRegistry";

const CONTEXTFORGE_ORIGIN = "http://127.0.0.1:14444";
const TOOLS_PATH_WITH_QUERY = "/tools?include_inactive=true&limit=0";
const UPSTREAM_TIMEOUT_MS = 20000;
const MCP_SUMMARY_CACHE_TTL_MS = 30000;
const RULE_NAME_PATTERN = /^(?!\.\.?$)[A-Za-z0-9._-]{1,80}\.md$/;
const TOOL_ID_PATTERN = /^(?!\.\.?$)[A-Za-z0-9._:-]{1,128}$/;

const TOKEN_ENV_KEYS = [
  "CONTEXTFORGE_TOKEN",
  "CONTEXTFORGE_API_TOKEN",
  "CONTEXTFORGE_BEARER_TOKEN",
  "MCP_CONTEXTFORGE_TOKEN",
  "MCPGATEWAY_TOKEN",
  "MCPGATEWAY_BEARER_TOKEN",
  "NATIVE_MCP_TOKEN",
  "NATIVE_MCP_BEARER_TOKEN",
];

const directAgent = new Agent();
const mcpSummaryCache = new Map();
let writeQueue = Promise.resolve();

function enqueueWrite(task) {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => {});
  return next;
}

export const CORE_SAFETY_DENY_PRESETS = [
  "block-rm-rf",
  "block-pipe-shell",
  "block-9router-jwt",
  "block-ssh-keys",
];

const DEFAULT_CONTROL_STATE = {
  activeMode: null,
  activeMcpServers: null,
  autoSwitchEnabled: true,
  modeLocked: false,
  autoReapOnSwitch: true,
  ultraLeanMcp: false,
  codeModeHarnesses: ["opencode"],
  minSwitchIntervalSec: 20,
  effectiveRuleMap: null,
  lastAutoDetect: null,
  updatedAt: null,
};

const READ_ONLY_MODES = new Set(["eco", "research", "ask", "plan"]);

const PROMPT_PATTERNS = {
  hardware: /\b(kicad|pcb|schematic|gerber|bom|fpga|verilog|systemverilog|rtl|vhdl|stm32|esp32|firmware|ghidra|radare2|rizin|frida|apktool|jadx|disassemble|decompile|reverse\s*engineer|blender|pcbnew|oscilloscope|cad|solidworks|freecad|onshape|creo|step|spice|ngspice|ltspice|mujoco|robotics)\b/iu,
  web: /\b(gmail|email|inbox|google\s*drive|gdrive|canva|linkedin|browser|playwright|scrape|chrome-devtools|obscura|facebook|tiktok|social\s*post|telegram|gsheets|google\s*sheets|local-room|cpa[\s_-]?api|tk_register|source_ownership)\b/iu,
  research: /\b(arxiv|notebooklm|gemini-notebook|obsidian|wikipedia|deepwiki|literature\s*review|citation|tavily|exa\s*search|colab|chembl|pubchem|uniprot|pdb|ensembl|clinvar|biorxiv|europepmc|rdkit)\b|nghiên\s*cứu|báo\s*cáo|tổng\s*hợp\s*tài\s*liệu|trích\s*dẫn/iu,
  code: /\b(code|bug|fix|refactor|build|test|vitest|pytest|eslint|git|github|commit|pull\s*request|deploy|docker|api|endpoint|server|database|sqlite|postgres|next\.js|react|typescript|python|rust|golang|cmake|cloudflare|playwright|repomix|agy-fast|agent-board)\b|sửa\s*lỗi|triển\s*khai|viết\s*code/iu,
  eco: /\b(eco\s*mode|minimal\s*mode)\b|siết\s*token|tiết\s*kiệm\s*token/iu,
};

const HEAVY_PROMPT_DOMAINS = ["hardware", "web", "research", "code"];
const WORKSPACE_HARDWARE_EXTS = [".kicad_pro", ".kicad_pcb", ".kicad_sch", ".v", ".sv", ".vhd", ".blend", ".apk", ".elf"];
const WORKSPACE_RESEARCH_EXTS = [".bib", ".tex"];
const WORKSPACE_CODE_MARKERS = new Set(["package.json", "pyproject.toml", "Cargo.toml", "go.mod", "CMakeLists.txt", "pom.xml", ".git", "src"]);

export const SMART_MODES = [
  {
    id: "eco",
    label: "Eco (Siết Token)",
    description: "Minimal MCP (~5k tok), core rules, RTK+Ponytail, fast permissions",
    mcpPreset: "minimal",
    mcpServers: ["context7", "git", "memory", "sequential-thinking", "time"],
    tokenSaver: {
      rtkEnabled: true,
      ponytailEnabled: true,
      cavemanEnabled: false,
      antigravityFilterBypassEnabled: true,
    },
    claudeKeep: ["ponytail.md", "human-identity.md", "user-favorites.md"],
    geminiPark: [
      "hardware-pcb.md",
      "pillar-engineering.md",
      "pillar-epistemic.md",
      "pillar-governance.md",
      "pillar-orchestration.md",
      "pillar-reliability.md",
      "dialectic-review.md",
      "humanizer.md",
      "PROJECT_MAP.md",
      "README.md",
      "TOOL_ALIASES.md",
      "intent-lock.md",
    ],
    permissions: {
      claudeDefaultMode: "bypassPermissions",
      enforceCoreDenyPresets: true,
      hermesApprovalsMode: "off",
      hermesHardStop: true,
      hermesRedactSecrets: true,
    },
  },
  {
    id: "code",
    label: "Code & Engineering",
    description: "Code MCP (~15k tok), full engineering rules, RTK+Ponytail, fast dev permissions",
    mcpPreset: "code",
    mcpServers: [
      "agent-board",
      "agy-fast",
      "cloudflare",
      "context7",
      "docker",
      "filesystem-projects",
      "git",
      "github",
      "grep-app",
      "memory",
      "playwright",
      "repomix",
      "sequential-thinking",
      "time",
    ],
    tokenSaver: {
      rtkEnabled: true,
      ponytailEnabled: true,
      cavemanEnabled: false,
      antigravityFilterBypassEnabled: true,
    },
    claudeKeep: null,
    geminiPark: ["hardware-pcb.md"],
    permissions: {
      claudeDefaultMode: "bypassPermissions",
      enforceCoreDenyPresets: true,
      hermesApprovalsMode: "off",
      hermesHardStop: true,
      hermesRedactSecrets: true,
    },
  },
  {
    id: "hardware",
    label: "Hardware & RE",
    description: "KiCad/REA/Blender MCP, hardware PCB rules, full verbose output",
    mcpPreset: "hardware",
    mcpServers: ["kicad", "rea", "blender", "context7", "filesystem-projects", "memory", "time"],
    tokenSaver: {
      rtkEnabled: true,
      ponytailEnabled: false,
      cavemanEnabled: false,
      antigravityFilterBypassEnabled: true,
    },
    claudeKeep: null,
    geminiPark: [],
    permissions: {
      claudeDefaultMode: "bypassPermissions",
      enforceCoreDenyPresets: true,
      hermesApprovalsMode: "off",
      hermesHardStop: true,
      hermesRedactSecrets: true,
    },
  },
  {
    id: "research",
    label: "Research & Synthesis",
    description: "ArXiv/DeepWiki/Exa/Tavily/Obsidian MCP, epistemic & dialectic rules",
    mcpPreset: "research",
    mcpServers: [
      "arxiv",
      "colab-mcp",
      "deepwiki",
      "exa",
      "fetch",
      "gemini-notebook-mcp",
      "markitdown",
      "obsidian",
      "tavily",
      "wikipedia",
      "youtube-transcript",
      "time",
    ],
    tokenSaver: {
      rtkEnabled: true,
      ponytailEnabled: false,
      cavemanEnabled: false,
      antigravityFilterBypassEnabled: true,
    },
    claudeKeep: [
      "anti-sycophancy-enforcer.md",
      "human-cognitive-reasoning.md",
      "human-identity.md",
      "ponytail.md",
      "user-favorites.md",
    ],
    geminiPark: [
      "hardware-pcb.md",
      "pillar-engineering.md",
      "pillar-governance.md",
      "pillar-orchestration.md",
      "pillar-reliability.md",
      "PROJECT_MAP.md",
      "README.md",
      "TOOL_ALIASES.md",
      "intent-lock.md",
    ],
    permissions: {
      claudeDefaultMode: "bypassPermissions",
      enforceCoreDenyPresets: true,
      hermesApprovalsMode: "off",
      hermesHardStop: true,
      hermesRedactSecrets: true,
    },
  },
  {
    id: "web",
    label: "Web & Social",
    description: "Canva/Gmail/Drive/Browser/LinkedIn MCP, balanced rules, fast permissions",
    mcpPreset: "web",
    mcpServers: [
      "canva",
      "chrome-devtools",
      "cpa-api",
      "gmail",
      "google-drive",
      "local-room-mcp",
      "mcp-server-linkedin",
      "obscura",
      "playwright",
      "tavily",
      "telegram",
      "fetch",
      "time",
    ],
    tokenSaver: {
      rtkEnabled: true,
      ponytailEnabled: false,
      cavemanEnabled: false,
      antigravityFilterBypassEnabled: true,
    },
    claudeKeep: ["human-identity.md", "ponytail.md", "user-favorites.md"],
    geminiPark: [
      "hardware-pcb.md",
      "pillar-engineering.md",
      "pillar-epistemic.md",
      "pillar-governance.md",
      "pillar-orchestration.md",
      "pillar-reliability.md",
      "PROJECT_MAP.md",
      "README.md",
      "TOOL_ALIASES.md",
    ],
    permissions: {
      claudeDefaultMode: "bypassPermissions",
      enforceCoreDenyPresets: true,
      hermesApprovalsMode: "off",
      hermesHardStop: true,
      hermesRedactSecrets: true,
    },
  },
  {
    id: "full",
    label: "Full Power",
    description: "All MCP tools & rules enabled with safety deny presets preserved",
    mcpPreset: "all",
    mcpServers: null,
    tokenSaver: {
      rtkEnabled: true,
      ponytailEnabled: false,
      cavemanEnabled: false,
      antigravityFilterBypassEnabled: true,
    },
    claudeKeep: null,
    geminiPark: [],
    permissions: {
      claudeDefaultMode: "bypassPermissions",
      enforceCoreDenyPresets: true,
      hermesApprovalsMode: "off",
      hermesHardStop: true,
      hermesRedactSecrets: true,
    },
  },
];

export const PROTECTED_RULES = {
  claude: new Set(["user-favorites.md"]),
  gemini: new Set(["00_CORE_OS.md", "MASTER_ROUTER.md", "PRECEDENCE.md", "user-favorites.md"]),
};

export const TOKEN_SAVER_FIELDS = [
  "rtkEnabled",
  "ponytailEnabled",
  "cavemanEnabled",
  "antigravityFilterBypassEnabled",
];

function getBaseHome() {
  return (
    process.env.NATIVE_CONTROL_HOME?.trim() ||
    process.env.NATIVE_PERMISSIONS_HOME?.trim() ||
    os.homedir()
  );
}

function getStatePath() {
  return (
    process.env.NATIVE_CONTROL_STATE_PATH?.trim() ||
    path.join(getBaseHome(), ".9router", "control-state.json")
  );
}

function getRevPath() {
  return (
    process.env.MCP_TOOLS_REV_FILE?.trim() ||
    path.join(getBaseHome(), ".9router", "mcp-tools.rev")
  );
}

function shouldSkipProbes() {
  return (
    process.env.NATIVE_CONTROL_SKIP_PROBES === "1" ||
    process.env.NATIVE_PERMISSIONS_SKIP_PROBES === "1"
  );
}

function atomicWriteFile0600(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  fs.writeFileSync(tmpPath, content, { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
}

function sanitizeLastAutoDetect(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return {
    ts: typeof raw.ts === "string" ? raw.ts : null,
    cwd: typeof raw.cwd === "string" ? raw.cwd : "",
    trigger: raw.trigger === "session" ? "session" : "prompt",
    recommendedMode: typeof raw.recommendedMode === "string" ? raw.recommendedMode : null,
    applied: Boolean(raw.applied),
    skippedReason: typeof raw.skippedReason === "string" ? raw.skippedReason : null,
    confidence: typeof raw.confidence === "string" ? raw.confidence : null,
    source: typeof raw.source === "string" ? raw.source : null,
    reason: typeof raw.reason === "string" ? raw.reason : null,
    matchedSignals: Array.isArray(raw.matchedSignals)
      ? raw.matchedSignals.filter((s) => typeof s === "string").slice(0, 32)
      : [],
  };
}

function sanitizeEffectiveRuleMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  let hasHarness = false;
  for (const harness of ["claude", "gemini"]) {
    const map = raw[harness];
    if (!map || typeof map !== "object" || Array.isArray(map)) continue;
    const clean = {};
    for (const [name, enabled] of Object.entries(map)) {
      if (isValidRuleName(name) && typeof enabled === "boolean") {
        clean[name] = enabled;
      }
    }
    out[harness] = clean;
    hasHarness = true;
  }
  return hasHarness ? out : null;
}

function normalizeControlState(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...DEFAULT_CONTROL_STATE };
  }
  const minInterval =
    typeof parsed.minSwitchIntervalSec === "number" &&
    Number.isFinite(parsed.minSwitchIntervalSec) &&
    parsed.minSwitchIntervalSec >= 0
      ? parsed.minSwitchIntervalSec
      : DEFAULT_CONTROL_STATE.minSwitchIntervalSec;
  const normalizedServers = Array.isArray(parsed.activeMcpServers)
    ? Array.from(
        new Set(
          parsed.activeMcpServers
            .filter((s) => typeof s === "string" && s.trim().length > 0)
            .map((s) => s.trim().toLowerCase().replace(/_/g, "-"))
        )
      )
    : null;
  return {
    activeMode: typeof parsed.activeMode === "string" ? parsed.activeMode : null,
    activeMcpServers: normalizedServers,
    autoSwitchEnabled:
      typeof parsed.autoSwitchEnabled === "boolean"
        ? parsed.autoSwitchEnabled
        : DEFAULT_CONTROL_STATE.autoSwitchEnabled,
    modeLocked:
      typeof parsed.modeLocked === "boolean"
        ? parsed.modeLocked
        : DEFAULT_CONTROL_STATE.modeLocked,
    autoReapOnSwitch:
      typeof parsed.autoReapOnSwitch === "boolean"
        ? parsed.autoReapOnSwitch
        : DEFAULT_CONTROL_STATE.autoReapOnSwitch,
    ultraLeanMcp:
      typeof parsed.ultraLeanMcp === "boolean"
        ? parsed.ultraLeanMcp
        : DEFAULT_CONTROL_STATE.ultraLeanMcp,
    codeModeHarnesses: Array.isArray(parsed.codeModeHarnesses)
      ? Array.from(
          new Set(
            parsed.codeModeHarnesses
              .filter((h) => typeof h === "string" && h.trim().length > 0)
              .map((h) => h.trim().toLowerCase())
          )
        )
      : [...DEFAULT_CONTROL_STATE.codeModeHarnesses],
    minSwitchIntervalSec: minInterval,
    effectiveRuleMap: sanitizeEffectiveRuleMap(parsed.effectiveRuleMap),
    lastAutoDetect: sanitizeLastAutoDetect(parsed.lastAutoDetect),
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
  };
}

function readControlStateFile() {
  try {
    const raw = fs.readFileSync(getStatePath(), "utf8");
    return normalizeControlState(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_CONTROL_STATE };
  }
}

function writeControlStateFile(state) {
  atomicWriteFile0600(getStatePath(), `${JSON.stringify(normalizeControlState(state), null, 2)}\n`);
}

function getRuleDirs(harness) {
  const home = getBaseHome();
  const activeDir = path.join(home, `.${harness}`, "rules");
  const disabledDir = path.join(home, ".9router", "disabled-rules", harness);
  return { activeDir, disabledDir };
}

function measureRuleBytes(filePath, activeDir, enabled) {
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink() && !enabled) {
      const linkTarget = fs.readlinkSync(filePath);
      const resolved = path.isAbsolute(linkTarget)
        ? linkTarget
        : path.resolve(activeDir, linkTarget);
      return { bytes: fs.statSync(resolved).size, isSymlink: true };
    }
    return { bytes: fs.statSync(filePath).size, isSymlink: lstat.isSymbolicLink() };
  } catch {
    return { bytes: 0, isSymlink: false };
  }
}

function scanHarnessRules(harness) {
  const { activeDir, disabledDir } = getRuleDirs(harness);
  const byName = new Map();

  for (const [dir, enabled] of [
    [activeDir, true],
    [disabledDir, false],
  ]) {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!RULE_NAME_PATTERN.test(name)) continue;
      if (byName.has(name)) continue;
      const filePath = path.join(dir, name);
      const { bytes, isSymlink } = measureRuleBytes(filePath, activeDir, enabled);
      byName.set(name, {
        name,
        harness,
        enabled,
        protected: PROTECTED_RULES[harness].has(name),
        bytes,
        estTokens: Math.ceil(bytes / 4),
        isSymlink,
      });
    }
  }

  return Array.from(byName.values()).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function scanBaselineBytes() {
  const home = getBaseHome();
  const files = [
    path.join(home, ".claude", "CLAUDE.md"),
    path.join(home, ".gemini", "GEMINI.md"),
    path.join(home, ".gemini", "RULES_MANIFEST.md"),
  ];
  let total = 0;
  for (const filePath of files) {
    try {
      total += fs.statSync(filePath).size;
    } catch {}
  }
  return total;
}

function applyEffectiveRuleMap(rules, effectiveMap, harness) {
  const harnessMap = effectiveMap?.[harness];
  if (!harnessMap || typeof harnessMap !== "object") return rules;
  return rules.map((rule) => {
    if (!Object.prototype.hasOwnProperty.call(harnessMap, rule.name)) return rule;
    const override = harnessMap[rule.name];
    if (typeof override !== "boolean") return rule;
    const enabled = !override && PROTECTED_RULES[harness].has(rule.name) ? true : override;
    return enabled === rule.enabled ? rule : { ...rule, enabled };
  });
}

function scanAllRules(state = null) {
  const effectiveMap = state?.effectiveRuleMap || null;
  const claude = applyEffectiveRuleMap(scanHarnessRules("claude"), effectiveMap, "claude");
  const gemini = applyEffectiveRuleMap(scanHarnessRules("gemini"), effectiveMap, "gemini");
  const baselineBytes = scanBaselineBytes();
  const baselineEstTokens = Math.ceil(baselineBytes / 4);
  const activeRuleTokens = [...claude, ...gemini]
    .filter((r) => r.enabled)
    .reduce((sum, r) => sum + r.estTokens, 0);
  const totalRuleTokens = [...claude, ...gemini].reduce((sum, r) => sum + r.estTokens, 0);

  return {
    claude,
    gemini,
    baselineBytes,
    baselineEstTokens,
    activeEstTokens: baselineEstTokens + activeRuleTokens,
    totalEstTokens: baselineEstTokens + totalRuleTokens,
  };
}

function moveRuleFile(srcPath, dstPath) {
  const lstat = fs.lstatSync(srcPath);
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  try {
    fs.renameSync(srcPath, dstPath);
  } catch (err) {
    if (err?.code === "EXDEV" && !lstat.isSymbolicLink()) {
      fs.copyFileSync(srcPath, dstPath);
      fs.unlinkSync(srcPath);
      return;
    }
    throw err;
  }
}

function applySingleRuleState(harness, name, enabled) {
  const { activeDir, disabledDir } = getRuleDirs(harness);
  const srcPath = enabled ? path.join(disabledDir, name) : path.join(activeDir, name);
  const dstPath = enabled ? path.join(activeDir, name) : path.join(disabledDir, name);

  let srcExists = false;
  try {
    fs.lstatSync(srcPath);
    srcExists = true;
  } catch {}

  if (!srcExists) {
    try {
      fs.lstatSync(dstPath);
      return { harness, name, enabled, changed: false };
    } catch {
      const err = new Error(`Rule not found: ${name}`);
      err.statusCode = 404;
      throw err;
    }
  }

  moveRuleFile(srcPath, dstPath);
  return { harness, name, enabled, changed: true };
}

export function isValidRuleName(name) {
  return typeof name === "string" && RULE_NAME_PATTERN.test(name);
}

export async function toggleRule(harness, name, enabled) {
  if (harness !== "claude" && harness !== "gemini") {
    const err = new Error("Invalid rule harness");
    err.statusCode = 400;
    throw err;
  }
  if (!isValidRuleName(name) || typeof enabled !== "boolean") {
    const err = new Error("Invalid rule toggle parameters");
    err.statusCode = 400;
    throw err;
  }
  if (!enabled && PROTECTED_RULES[harness].has(name)) {
    const err = new Error(`Cannot disable protected rule: ${name}`);
    err.statusCode = 400;
    throw err;
  }

  return enqueueWrite(() => {
    const result = applySingleRuleState(harness, name, enabled);
    const prevState = readControlStateFile();
    if (prevState.effectiveRuleMap && prevState.effectiveRuleMap[harness]) {
      prevState.effectiveRuleMap[harness][name] = enabled;
      writeControlStateFile(prevState);
    }
    return result;
  });
}

function readServerContextForgeToken() {
  for (const key of TOKEN_ENV_KEYS) {
    const raw = process.env[key];
    if (typeof raw === "string" && raw.trim().length > 0) {
      const token = raw.trim();
      if (isWeakSecretValue(token, 12)) return null;
      if (/[\s\x00-\x1f\x7f]/.test(token)) return null;
      return token;
    }
  }
  return null;
}

async function callContextForge(pathnameWithQuery, { method, upstreamToken }) {
  const url = new URL(pathnameWithQuery, CONTEXTFORGE_ORIGIN);
  if (
    url.origin !== CONTEXTFORGE_ORIGIN ||
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.port !== "14444"
  ) {
    throw new Error("Invalid ContextForge upstream target");
  }

  const res = await undiciFetch(url.toString(), {
    method,
    headers: {
      Authorization: `Bearer ${upstreamToken}`,
      Accept: "application/json",
    },
    dispatcher: directAgent,
    redirect: "manual",
    cache: "no-store",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });

  if (
    res.type === "opaqueredirect" ||
    (res.status >= 300 && res.status < 400) ||
    res.headers?.get?.("location")
  ) {
    throw new Error("ContextForge upstream redirect rejected");
  }

  if (!res.ok) {
    throw new Error(`ContextForge request failed with HTTP ${res.status}`);
  }

  return res.json();
}

function normalizeToolsList(payload) {
  const rawList = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && Array.isArray(payload.tools)
      ? payload.tools
      : null;
  if (!rawList) return [];

  const tools = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    if (typeof item.id !== "string" || !TOOL_ID_PATTERN.test(item.id.trim())) continue;
    if (typeof item.enabled !== "boolean") continue;
    const rawServer = [item.gatewaySlug, item.gatewayName, item.federationSource].find(
      (v) => typeof v === "string" && v.trim().length > 0
    );
    tools.push({
      id: item.id.trim(),
      enabled: item.enabled,
      server: rawServer ? rawServer.trim().toLowerCase() : "other",
      raw: item,
    });
  }
  return tools;
}

function parseMcpRevisionFile(raw) {
  const empty = { toolsRev: 0, modeRev: 0, rev: 0, event: null, server: null, updatedAt: null };
  if (typeof raw !== "string") return empty;
  const trimmed = raw.trim();
  if (!trimmed) return empty;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return { ...empty, toolsRev: n, rev: n };
  }
  if (/^mode:\d+$/.test(trimmed)) {
    const n = Number(trimmed.slice(5));
    return { ...empty, modeRev: n, rev: n };
  }
  const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
  let last = empty;
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rev =
          typeof parsed.rev === "number" && Number.isFinite(parsed.rev) && parsed.rev > 0
            ? parsed.rev
            : last.rev;
        const toolsRev =
          typeof parsed.toolsRev === "number" &&
          Number.isFinite(parsed.toolsRev) &&
          parsed.toolsRev > 0
            ? parsed.toolsRev
            : parsed.event === "notifications/tools/list_changed"
              ? rev
              : last.toolsRev;
        const modeRev =
          typeof parsed.modeRev === "number" &&
          Number.isFinite(parsed.modeRev) &&
          parsed.modeRev > 0
            ? parsed.modeRev
            : parsed.event === "mode/changed"
              ? rev
              : last.modeRev;
        last = {
          toolsRev,
          modeRev,
          rev,
          event: typeof parsed.event === "string" ? parsed.event : null,
          server: typeof parsed.server === "string" ? parsed.server : null,
          updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
        };
      }
    } catch {}
  }
  return last;
}

export function readMcpRevisionState() {
  try {
    return parseMcpRevisionFile(fs.readFileSync(getRevPath(), "utf8"));
  } catch {
    return { toolsRev: 0, modeRev: 0, rev: 0, event: null, server: null, updatedAt: null };
  }
}

export function bumpMcpRevision({ kind = "tools", event = null, server = null } = {}) {
  try {
    const revPath = getRevPath();
    const prev = readMcpRevisionState();
    const now = Date.now();
    const isMode = kind === "mode";
    const toolsRev = isMode ? prev.toolsRev : Math.max(now, prev.toolsRev + 1);
    const modeRev = isMode ? Math.max(now, prev.modeRev + 1) : prev.modeRev;
    const rev = Math.max(now, prev.rev + 1, toolsRev, modeRev);
    const next = {
      ...(toolsRev > 0 ? { toolsRev } : {}),
      modeRev,
      rev,
      event: event || (isMode ? "mode/changed" : "notifications/tools/list_changed"),
      server: isMode ? null : server ?? null,
      updatedAt: new Date(now).toISOString(),
    };
    atomicWriteFile0600(revPath, `${JSON.stringify(next)}\n`);
    return next;
  } catch {
    return null;
  }
}

function matchActiveMcpPreset(totalTools, enabledCount, activeServers, stateActiveMode) {
  if (totalTools === 0) return stateActiveMode || null;
  if (enabledCount === totalTools) return "all";

  const activeSet = new Set(activeServers);
  for (const mode of SMART_MODES) {
    if (!Array.isArray(mode.mcpServers)) continue;
    if (mode.mcpServers.length === activeSet.size && mode.mcpServers.every((s) => activeSet.has(s))) {
      return mode.mcpPreset;
    }
  }
  return stateActiveMode || null;
}

function normalizeServerSlug(name) {
  return String(name || "").trim().toLowerCase().replace(/_/g, "-");
}

function isReadOnlyMode(modeId) {
  return typeof modeId === "string" && READ_ONLY_MODES.has(modeId.trim().toLowerCase());
}

function buildLlmToolsPayload(items) {
  return items.map((t) => ({
    name: t.raw?.name ?? t.name ?? t.raw?.displayName ?? t.id,
    description: t.raw?.description ?? t.description ?? t.raw?.originalDescription ?? "",
    inputSchema: t.raw?.inputSchema ?? t.inputSchema ?? null,
  }));
}

export function summarizeMcpCatalog(tools, state = {}) {
  const safeState = state && typeof state === "object" ? state : {};
  const allowedSet = Array.isArray(safeState.activeMcpServers)
    ? new Set(safeState.activeMcpServers.map(normalizeServerSlug).filter(Boolean))
    : null;
  const enabledItems = tools.filter((t) => {
    if (!t.enabled) return false;
    if (!allowedSet) return true;
    return allowedSet.has(normalizeServerSlug(t.server));
  });

  const estSchemaTokensBefore = Math.ceil(JSON.stringify(buildLlmToolsPayload(enabledItems)).length / 4);
  const readOnlyFiltered = isReadOnlyMode(safeState.activeMode);
  let unannotatedTools = 0;
  const filteredItems = readOnlyFiltered
    ? enabledItems.filter((t) => {
        const annotations = t.raw?.annotations;
        const hasAnnotations = Boolean(
          annotations &&
            typeof annotations === "object" &&
            !Array.isArray(annotations) &&
            Object.keys(annotations).length > 0
        );
        if (!hasAnnotations) {
          unannotatedTools += 1;
          return false;
        }
        return annotations.readOnlyHint === true;
      })
    : enabledItems;

  const activeServers = Array.from(new Set(filteredItems.map((t) => normalizeServerSlug(t.server)))).sort();
  const estSchemaTokensAfter = readOnlyFiltered
    ? Math.ceil(JSON.stringify(buildLlmToolsPayload(filteredItems)).length / 4)
    : estSchemaTokensBefore;
  const savedSchemaTokens = Math.max(0, estSchemaTokensBefore - estSchemaTokensAfter);
  const activePreset = matchActiveMcpPreset(tools.length, filteredItems.length, activeServers, safeState.activeMode);

  return {
    available: true,
    skipped: false,
    reason: null,
    totalTools: tools.length,
    enabledTools: filteredItems.length,
    estSchemaTokens: estSchemaTokensAfter,
    estSchemaTokensBefore,
    estSchemaTokensAfter,
    savedSchemaTokens,
    readOnlyFiltered,
    unannotatedTools,
    activePreset,
    activeServers,
  };
}

async function getMcpSummary(state) {
  const readOnlyFiltered = isReadOnlyMode(state.activeMode);
  if (shouldSkipProbes()) {
    return {
      available: false,
      skipped: true,
      reason: "Probes skipped",
      totalTools: 0,
      enabledTools: 0,
      estSchemaTokens: 0,
      estSchemaTokensBefore: 0,
      estSchemaTokensAfter: 0,
      savedSchemaTokens: 0,
      readOnlyFiltered,
      unannotatedTools: 0,
      activePreset: state.activeMode || null,
      activeServers: Array.isArray(state.activeMcpServers) ? state.activeMcpServers : [],
    };
  }

  const upstreamToken = readServerContextForgeToken();
  if (!upstreamToken) {
    return {
      available: false,
      skipped: false,
      reason: "ContextForge token not configured",
      totalTools: 0,
      enabledTools: 0,
      estSchemaTokens: 0,
      estSchemaTokensBefore: 0,
      estSchemaTokensAfter: 0,
      savedSchemaTokens: 0,
      readOnlyFiltered,
      unannotatedTools: 0,
      activePreset: state.activeMode || null,
      activeServers: [],
    };
  }

  const useCache = !process.env.VITEST && process.env.NODE_ENV !== "test";
  const cacheRev = String(readMcpRevisionState().toolsRev);
  const tokenHash = crypto.createHash("sha256").update(upstreamToken).digest("hex");
  const cacheKey = useCache ? `${tokenHash}|${cacheRev}` : null;
  if (cacheKey) {
    const cached = mcpSummaryCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return summarizeMcpCatalog(cached.tools, state);
    }
    if (cached) mcpSummaryCache.delete(cacheKey);
  }

  try {
    const payload = await callContextForge(TOOLS_PATH_WITH_QUERY, {
      method: "GET",
      upstreamToken,
    });
    const tools = normalizeToolsList(payload);

    if (cacheKey) {
      if (mcpSummaryCache.size >= 8) mcpSummaryCache.clear();
      mcpSummaryCache.set(cacheKey, {
        tools,
        expiresAt: Date.now() + MCP_SUMMARY_CACHE_TTL_MS,
      });
    }

    return summarizeMcpCatalog(tools, state);
  } catch {
    return {
      available: false,
      skipped: false,
      reason: "ContextForge unreachable",
      totalTools: 0,
      enabledTools: 0,
      estSchemaTokens: 0,
      estSchemaTokensBefore: 0,
      estSchemaTokensAfter: 0,
      savedSchemaTokens: 0,
      readOnlyFiltered,
      unannotatedTools: 0,
      activePreset: state.activeMode || null,
      activeServers: [],
    };
  }
}

export const CODE_MODE_META_TOOLS = [
  {
    name: "mcp_discover",
    description:
      "Search available MCP tools by keyword and return matching qualified names, summaries, and input schemas.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "mcp_execute",
    description: "Execute an MCP tool on a target server with the given arguments.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string" },
        tool: { type: "string" },
        arguments: { type: "object" },
      },
      required: ["server", "tool"],
      additionalProperties: false,
    },
  },
];

function formatCompactSummary(rawText) {
  const oneLine = String(rawText || "").replace(/\s+/g, " ").trim();
  if (oneLine.length <= 120) return oneLine;
  return `${oneLine.slice(0, 117)}...`;
}

function buildCompactToolIndex(items) {
  return items.map((t) => {
    const serverSlug = normalizeServerSlug(
      t.server || t.raw?.gatewaySlug || t.raw?.gatewayName || t.raw?.federationSource || "other"
    );
    const toolName = String(t.raw?.name ?? t.name ?? t.raw?.displayName ?? t.id ?? "").trim();
    const qualifiedName =
      typeof t.qualifiedName === "string" && t.qualifiedName.trim().length > 0
        ? t.qualifiedName.trim()
        : toolName.includes(":") || toolName.includes("/")
          ? toolName
          : `${serverSlug}:${toolName}`;
    const summary = formatCompactSummary(
      t.raw?.description ?? t.description ?? t.raw?.originalDescription ?? ""
    );
    return { qualifiedName, summary };
  });
}

function filterToolsForCodeMode(tools, activeMcpServers, readOnlyFiltered) {
  const list = Array.isArray(tools) ? tools : [];
  const allowedSet = Array.isArray(activeMcpServers)
    ? new Set(activeMcpServers.map(normalizeServerSlug).filter(Boolean))
    : null;
  const enabledItems = list.filter((t) => {
    if (!t || typeof t !== "object") return false;
    if (t.enabled === false) return false;
    if (!allowedSet) return true;
    const srv = normalizeServerSlug(
      t.server || t.raw?.gatewaySlug || t.raw?.gatewayName || t.raw?.federationSource || "other"
    );
    return allowedSet.has(srv);
  });

  const filteredItems = readOnlyFiltered
    ? enabledItems.filter((t) => {
        const annotations = t.raw?.annotations ?? t.annotations;
        const hasAnnotations = Boolean(
          annotations &&
            typeof annotations === "object" &&
            !Array.isArray(annotations) &&
            Object.keys(annotations).length > 0
        );
        if (!hasAnnotations) return false;
        return annotations.readOnlyHint === true;
      })
    : enabledItems;

  return { enabledItems, filteredItems };
}

export function buildMcpFilterResult(mode, options = {}) {
  const activeMcpServers = Array.isArray(mode?.mcpServers)
    ? mode.mcpServers.map(normalizeServerSlug).filter(Boolean)
    : null;
  const readOnlyFiltered = isReadOnlyMode(mode?.id);

  const opts = options && typeof options === "object" && !Array.isArray(options) ? options : {};
  const state = opts.state ? normalizeControlState(opts.state) : readControlStateFile();
  const harness = typeof opts.harness === "string" ? opts.harness.trim().toLowerCase() : "";
  const isCodeMode =
    state.ultraLeanMcp === true &&
    harness.length > 0 &&
    Array.isArray(state.codeModeHarnesses) &&
    state.codeModeHarnesses.includes(harness);

  if (!isCodeMode) {
    return {
      synced: true,
      strategy: "hub-filter",
      serverCount: activeMcpServers ? activeMcpServers.length : null,
      activeMcpServers,
      readOnlyFiltered,
    };
  }

  const { enabledItems, filteredItems } = filterToolsForCodeMode(
    opts.tools,
    activeMcpServers,
    readOnlyFiltered
  );
  const index = buildCompactToolIndex(filteredItems);
  const estSchemaTokensBefore =
    enabledItems.length > 0
      ? Math.ceil(JSON.stringify(buildLlmToolsPayload(enabledItems)).length / 4)
      : 0;
  const estSchemaTokensAfter = Math.ceil(
    JSON.stringify({ tools: CODE_MODE_META_TOOLS, index }).length / 4
  );
  const savedSchemaTokens = Math.max(0, estSchemaTokensBefore - estSchemaTokensAfter);

  return {
    synced: true,
    strategy: "code-mode",
    harness,
    serverCount: activeMcpServers ? activeMcpServers.length : null,
    activeMcpServers,
    readOnlyFiltered,
    tools: CODE_MODE_META_TOOLS,
    index,
    estSchemaTokens: estSchemaTokensAfter,
    estSchemaTokensBefore,
    estSchemaTokensAfter,
    savedSchemaTokens,
  };
}

function notifyModeRevision() {
  bumpMcpRevision({ kind: "mode", event: "mode/changed" });
}

function computeEffectiveRuleMap(mode) {
  let changed = 0;
  const effectiveRuleMap = { claude: {}, gemini: {} };

  const claudeRules = scanHarnessRules("claude");
  const claudeKeep = mode.claudeKeep ? new Set(mode.claudeKeep) : null;
  for (const rule of claudeRules) {
    const desired = claudeKeep === null ? true : claudeKeep.has(rule.name);
    const effective = !desired && PROTECTED_RULES.claude.has(rule.name) ? true : desired;
    effectiveRuleMap.claude[rule.name] = effective;
    if (rule.enabled !== effective) {
      changed += 1;
    }
  }

  const geminiRules = scanHarnessRules("gemini");
  const geminiPark = new Set(mode.geminiPark || []);
  for (const rule of geminiRules) {
    const desired = !geminiPark.has(rule.name);
    const effective = !desired && PROTECTED_RULES.gemini.has(rule.name) ? true : desired;
    effectiveRuleMap.gemini[rule.name] = effective;
    if (rule.enabled !== effective) {
      changed += 1;
    }
  }

  return { changed, effectiveRuleMap };
}

function applyModeRules(mode) {
  let changed = 0;

  const claudeRules = scanHarnessRules("claude");
  const claudeKeep = mode.claudeKeep ? new Set(mode.claudeKeep) : null;
  for (const rule of claudeRules) {
    const desired = claudeKeep === null ? true : claudeKeep.has(rule.name);
    if (!desired && PROTECTED_RULES.claude.has(rule.name)) continue;
    if (rule.enabled !== desired) {
      applySingleRuleState("claude", rule.name, desired);
      changed += 1;
    }
  }

  const geminiRules = scanHarnessRules("gemini");
  const geminiPark = new Set(mode.geminiPark || []);
  for (const rule of geminiRules) {
    const desired = !geminiPark.has(rule.name);
    if (!desired && PROTECTED_RULES.gemini.has(rule.name)) continue;
    if (rule.enabled !== desired) {
      applySingleRuleState("gemini", rule.name, desired);
      changed += 1;
    }
  }

  return { changed };
}

export async function applySmartMode(
  modeId,
  { reapIdle = false, preservePrefixCache = true, harness = "", tools = null } = {}
) {
  const mode = SMART_MODES.find((m) => m.id === modeId);
  if (!mode) {
    const err = new Error(`Unknown smart mode: ${modeId}`);
    err.statusCode = 400;
    throw err;
  }

  return enqueueWrite(async () => {
    const prevState = readControlStateFile();
    const effectiveHarness =
      typeof harness === "string" && harness.trim()
        ? harness.trim().toLowerCase()
        : prevState.ultraLeanMcp && Array.isArray(prevState.codeModeHarnesses) && prevState.codeModeHarnesses.length > 0
          ? prevState.codeModeHarnesses[0]
          : "";
    let resolvedTools = Array.isArray(tools) ? tools : [];
    if (
      !Array.isArray(tools) &&
      prevState.ultraLeanMcp &&
      effectiveHarness &&
      Array.isArray(prevState.codeModeHarnesses) &&
      prevState.codeModeHarnesses.includes(effectiveHarness) &&
      !shouldSkipProbes()
    ) {
      const upstreamToken = readServerContextForgeToken();
      if (upstreamToken) {
        try {
          const payload = await callContextForge(TOOLS_PATH_WITH_QUERY, {
            method: "GET",
            upstreamToken,
          });
          resolvedTools = normalizeToolsList(payload);
        } catch {}
      }
    }
    const mcpResult = buildMcpFilterResult(mode, {
      state: prevState,
      harness: effectiveHarness,
      tools: resolvedTools,
    });
    const rulesResult = preservePrefixCache
      ? { ...computeEffectiveRuleMap(mode), preservedPrefixCache: true }
      : { ...applyModeRules(mode), preservedPrefixCache: false };
    await updateSettings({ ...mode.tokenSaver });

    await setClaudeDefaultMode(mode.permissions.claudeDefaultMode);
    if (mode.permissions.enforceCoreDenyPresets) {
      for (const presetId of CORE_SAFETY_DENY_PRESETS) {
        await toggleClaudeDenyPreset(presetId, true);
      }
    }

    await setHermesPolicy("approvals.mode", mode.permissions.hermesApprovalsMode);
    await setHermesPolicy("tool_loop_guardrails.hard_stop_enabled", mode.permissions.hermesHardStop);
    await setHermesPolicy("security.redact_secrets", mode.permissions.hermesRedactSecrets);

    const nextState = {
      ...prevState,
      activeMode: mode.id,
      activeMcpServers: mcpResult.activeMcpServers,
      effectiveRuleMap: preservePrefixCache ? rulesResult.effectiveRuleMap : null,
      updatedAt: new Date().toISOString(),
    };
    writeControlStateFile(nextState);
    notifyModeRevision();

    let reapResult = null;
    if (reapIdle) {
      try {
        reapResult = await reapMcpChildren();
      } catch (err) {
        reapResult = { ok: false, error: err?.message || "Reap failed" };
      }
    }

    return {
      modeId: mode.id,
      mcp: mcpResult,
      rules: rulesResult,
      reap: reapResult,
      updatedAt: nextState.updatedAt,
    };
  });
}

export async function setTokenSaverField(field, enabled) {
  if (!TOKEN_SAVER_FIELDS.includes(field) || typeof enabled !== "boolean") {
    const err = new Error("Invalid token saver field or value");
    err.statusCode = 400;
    throw err;
  }
  await updateSettings({ [field]: enabled });
  return { field, enabled };
}

export async function applyQuickPermission(target, value) {
  if (target === "claude.defaultMode") {
    if (typeof value !== "string" || !CLAUDE_MODES.includes(value)) {
      const err = new Error("Invalid Claude defaultMode");
      err.statusCode = 400;
      throw err;
    }
    return setClaudeDefaultMode(value);
  }

  if (target === "claude.denyAll") {
    if (typeof value !== "boolean") {
      const err = new Error("Invalid claude.denyAll value");
      err.statusCode = 400;
      throw err;
    }
    const results = [];
    for (const preset of CLAUDE_DENY_PRESETS) {
      results.push(await toggleClaudeDenyPreset(preset.id, value));
    }
    return { target, value, count: results.length };
  }

  if (target === "hermes.approvals.mode") {
    if (value !== "off" && value !== "manual" && value !== "smart") {
      const err = new Error("Invalid Hermes approvals mode");
      err.statusCode = 400;
      throw err;
    }
    return setHermesPolicy("approvals.mode", value);
  }

  if (target === "hermes.hardStop") {
    if (typeof value !== "boolean") {
      const err = new Error("Invalid Hermes hardStop value");
      err.statusCode = 400;
      throw err;
    }
    return setHermesPolicy("tool_loop_guardrails.hard_stop_enabled", value);
  }

  const err = new Error("Invalid permission target");
  err.statusCode = 400;
  throw err;
}

export async function runOptimizeNow() {
  const [reap, harden] = await Promise.all([
    reapMcpChildren().catch((err) => ({ ok: false, error: err?.message || "Reap failed" })),
    hardenHostFilePermissions(),
  ]);
  return { reap, harden };
}

function scanWorkspaceDomains(safeCwd, matchedSignals) {
  const domains = new Set();
  if (!safeCwd) return domains;
  let entries;
  try {
    if (!fs.statSync(safeCwd).isDirectory()) return domains;
    entries = fs.readdirSync(safeCwd).slice(0, 200);
  } catch {
    return domains;
  }

  for (const entry of entries) {
    const lower = entry.toLowerCase();
    const isHardware =
      entry === "platformio.ini" || WORKSPACE_HARDWARE_EXTS.some((ext) => lower.endsWith(ext));
    if (isHardware && !domains.has("hardware")) {
      domains.add("hardware");
      matchedSignals.push(`workspace:hardware:${entry}`);
    }
    const isResearch =
      entry === ".obsidian" || WORKSPACE_RESEARCH_EXTS.some((ext) => lower.endsWith(ext));
    if (isResearch && !domains.has("research")) {
      domains.add("research");
      matchedSignals.push(`workspace:research:${entry}`);
    }
    if (WORKSPACE_CODE_MARKERS.has(entry) && !domains.has("code")) {
      domains.add("code");
      matchedSignals.push(`workspace:code:${entry}`);
    }
  }
  return domains;
}

export function detectSmartMode({ cwd = "", prompt = "", trigger = "prompt", currentMode = null } = {}) {
  const safeCwd =
    typeof cwd === "string" && cwd.trim() && !cwd.includes("\0") && path.isAbsolute(cwd.trim())
      ? cwd.trim()
      : "";
  const safePrompt = typeof prompt === "string" ? prompt : "";
  const matchedSignals = [];
  const promptDomains = [];

  for (const domain of HEAVY_PROMPT_DOMAINS) {
    const match = PROMPT_PATTERNS[domain].exec(safePrompt);
    if (match) {
      promptDomains.push(domain);
      matchedSignals.push(`prompt:${domain}:${match[0].toLowerCase().replace(/\s+/g, " ")}`);
    }
  }

  const ecoMatch = PROMPT_PATTERNS.eco.exec(safePrompt);
  if (ecoMatch && promptDomains.length === 0) {
    matchedSignals.push(`prompt:eco:${ecoMatch[0].toLowerCase().replace(/\s+/g, " ")}`);
  }

  const workspaceDomains = scanWorkspaceDomains(safeCwd, matchedSignals);

  let recommendedMode;
  let confidence;
  let source;
  let reason;

  if (promptDomains.length >= 2) {
    recommendedMode = "full";
    confidence = "high";
    source = "prompt";
    reason = `Multi-domain prompt (${promptDomains.join(" + ")}) -> full`;
  } else if (promptDomains.length === 1) {
    recommendedMode = promptDomains[0];
    confidence = "high";
    source = workspaceDomains.has(recommendedMode) ? "prompt+workspace" : "prompt";
    reason = `Matched ${recommendedMode} signal in ${source}`;
  } else if (ecoMatch) {
    recommendedMode = "eco";
    confidence = "high";
    source = "prompt";
    reason = "Matched eco signal in prompt -> eco";
  } else if (
    trigger === "prompt" &&
    typeof currentMode === "string" &&
    SMART_MODES.some((m) => m.id === currentMode)
  ) {
    recommendedMode = currentMode;
    confidence = "sticky";
    source = "sticky";
    reason = `No conflicting domain signal; keeping active mode ${currentMode}`;
  } else if (workspaceDomains.has("hardware")) {
    recommendedMode = "hardware";
    confidence = "medium";
    source = "workspace";
    reason = "Detected hardware workspace markers -> hardware";
  } else if (workspaceDomains.has("research")) {
    recommendedMode = "research";
    confidence = "medium";
    source = "workspace";
    reason = "Detected research workspace markers -> research";
  } else if (workspaceDomains.has("code")) {
    recommendedMode = "code";
    confidence = "medium";
    source = "workspace";
    reason = "Detected code workspace markers -> code";
  } else {
    recommendedMode = "eco";
    confidence = "fallback";
    source = "default";
    reason = "No specialized workspace or prompt signal -> eco";
  }

  return {
    recommendedMode,
    confidence,
    source,
    reason,
    matchedSignals,
    cwd: safeCwd,
  };
}

const MAX_FALLBACK_PROFILES = 500;
const sessionProfilesKv = makeKv("sessionProfiles");
const keyProfilesKv = makeKv("keyProfiles");
const sessionProfilesFallback = new Map();
const keyProfilesFallback = new Map();

function setBoundedFallback(map, key, value) {
  if (!map.has(key) && map.size >= MAX_FALLBACK_PROFILES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

function extractFrontmatterBytes(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return 0;
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(Math.min(stat.size, 4096));
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      const text = buf.subarray(0, bytesRead).toString("utf8");
      if (text.startsWith("---\n") || text.startsWith("---\r\n")) {
        const end = text.indexOf("\n---", 3);
        if (end !== -1) {
          return Buffer.byteLength(text.slice(0, end + 4), "utf8");
        }
      }
      return stat.size;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 0;
  }
}

function safeFileBytes(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

export function getStaticTokenAudit() {
  const home = getBaseHome();
  const claudeMdTokens = Math.ceil(safeFileBytes(path.join(home, ".claude", "CLAUDE.md")) / 4);
  const favoritesTokens = Math.ceil(safeFileBytes(path.join(home, ".gemini", "FAVORITES.md")) / 4);

  let rulesBytes = 0;
  try {
    const rulesDir = path.join(home, ".claude", "rules");
    for (const name of fs.readdirSync(rulesDir)) {
      if (name.endsWith(".md")) rulesBytes += safeFileBytes(path.join(rulesDir, name));
    }
  } catch {}
  const rulesTokens = Math.ceil(rulesBytes / 4);

  let agentsCount = 0;
  let agentsBytes = 0;
  try {
    const agentsDir = path.join(home, ".claude", "agents_active");
    for (const name of fs.readdirSync(agentsDir)) {
      if (!name.endsWith(".md")) continue;
      agentsCount += 1;
      agentsBytes += extractFrontmatterBytes(path.join(agentsDir, name));
    }
  } catch {}
  const agentsTokens = Math.ceil(agentsBytes / 4);

  let skillsCount = 0;
  let skillsBytes = 0;
  try {
    const skillsDir = path.join(home, ".claude", "skills_active");
    for (const name of fs.readdirSync(skillsDir)) {
      if (name.startsWith(".")) continue;
      const full = path.join(skillsDir, name);
      const skillMd = path.join(full, "SKILL.md");
      let b = extractFrontmatterBytes(skillMd);
      if (b === 0 && name.endsWith(".md")) b = extractFrontmatterBytes(full);
      skillsCount += 1;
      skillsBytes += b;
    }
  } catch {}
  const skillsTokens = Math.ceil(skillsBytes / 4);

  let enabledPluginsCount = 0;
  try {
    const raw = fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed?.enabledPlugins && typeof parsed.enabledPlugins === "object") {
      enabledPluginsCount = Object.values(parsed.enabledPlugins).filter((v) => v === true).length;
    }
  } catch {}

  const totalStaticTokens =
    claudeMdTokens + rulesTokens + agentsTokens + skillsTokens + favoritesTokens;

  return {
    claudeMdTokens,
    rulesTokens,
    agentsCount,
    agentsTokens,
    skillsCount,
    skillsTokens,
    enabledPluginsCount,
    favoritesTokens,
    totalStaticTokens,
    totalAlwaysLoadedTokens: totalStaticTokens,
  };
}

export async function getSessionProfiles() {
  try {
    return await sessionProfilesKv.getAll();
  } catch {
    return Object.fromEntries(sessionProfilesFallback);
  }
}

export async function setSessionMode(sessionKey, modeId, meta = {}) {
  if (typeof sessionKey !== "string" || sessionKey.trim().length === 0 || sessionKey.trim().length > 128) {
    const err = new Error("Invalid sessionKey");
    err.statusCode = 400;
    throw err;
  }
  const key = sessionKey.trim();

  if (modeId === null) {
    try {
      await sessionProfilesKv.remove(key);
    } catch {
      sessionProfilesFallback.delete(key);
    }
    return { sessionKey: key, modeId: null, deleted: true };
  }

  if (typeof modeId !== "string" || !SMART_MODES.some((m) => m.id === modeId)) {
    const err = new Error(`Unknown smart mode: ${modeId}`);
    err.statusCode = 400;
    throw err;
  }

  const record = {
    modeId,
    updatedAt: new Date().toISOString(),
    cwd: typeof meta?.cwd === "string" ? meta.cwd.slice(0, 512) : "",
    harness: typeof meta?.harness === "string" ? meta.harness.slice(0, 64) : "",
  };
  try {
    await sessionProfilesKv.set(key, record);
  } catch {
    setBoundedFallback(sessionProfilesFallback, key, record);
  }
  return { sessionKey: key, ...record };
}

export async function getKeyProfiles() {
  try {
    return await keyProfilesKv.getAll();
  } catch {
    return Object.fromEntries(keyProfilesFallback);
  }
}

export async function setKeyProfile(keyId, profile) {
  if (typeof keyId !== "string" || keyId.trim().length === 0 || keyId.trim().length > 128) {
    const err = new Error("Invalid keyId");
    err.statusCode = 400;
    throw err;
  }
  const id = keyId.trim();

  if (profile === null) {
    try {
      await keyProfilesKv.remove(id);
    } catch {
      keyProfilesFallback.delete(id);
    }
    return { keyId: id, deleted: true };
  }

  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    const err = new Error("Invalid key profile payload");
    err.statusCode = 400;
    throw err;
  }

  let defaultMode = null;
  if (profile.defaultMode !== undefined && profile.defaultMode !== null) {
    if (typeof profile.defaultMode !== "string" || !SMART_MODES.some((m) => m.id === profile.defaultMode)) {
      const err = new Error("Invalid defaultMode in key profile");
      err.statusCode = 400;
      throw err;
    }
    defaultMode = profile.defaultMode;
  }

  let allowedMcpPresets = null;
  if (profile.allowedMcpPresets !== undefined && profile.allowedMcpPresets !== null) {
    if (
      !Array.isArray(profile.allowedMcpPresets) ||
      profile.allowedMcpPresets.length > 32 ||
      profile.allowedMcpPresets.some((p) => typeof p !== "string" || !p.trim() || p.length > 64)
    ) {
      const err = new Error("Invalid allowedMcpPresets in key profile");
      err.statusCode = 400;
      throw err;
    }
    allowedMcpPresets = Array.from(new Set(profile.allowedMcpPresets.map((p) => p.trim())));
  }

  let memoryNamespace = null;
  if (profile.memoryNamespace !== undefined && profile.memoryNamespace !== null && profile.memoryNamespace !== "") {
    if (
      typeof profile.memoryNamespace !== "string" ||
      profile.memoryNamespace.length > 128 ||
      !/^[A-Za-z0-9._:-]+$/.test(profile.memoryNamespace)
    ) {
      const err = new Error("Invalid memoryNamespace in key profile");
      err.statusCode = 400;
      throw err;
    }
    memoryNamespace = profile.memoryNamespace;
  }

  const role =
    typeof profile.role === "string" && profile.role.trim().length > 0 && profile.role.trim().length <= 64
      ? profile.role.trim()
      : "default";

  const record = {
    defaultMode,
    allowedMcpPresets,
    memoryNamespace,
    role,
    updatedAt: new Date().toISOString(),
  };

  try {
    await keyProfilesKv.set(id, record);
  } catch {
    setBoundedFallback(keyProfilesFallback, id, record);
  }
  return { keyId: id, ...record };
}

export async function setAutoConfig({
  autoSwitchEnabled,
  modeLocked,
  autoReapOnSwitch,
  ultraLeanMcp,
  codeModeHarnesses,
} = {}) {
  const hasValidHarnesses =
    codeModeHarnesses === undefined ||
    (Array.isArray(codeModeHarnesses) &&
      codeModeHarnesses.every((h) => typeof h === "string" && h.trim().length > 0));
  if (
    typeof autoSwitchEnabled !== "boolean" ||
    typeof modeLocked !== "boolean" ||
    typeof autoReapOnSwitch !== "boolean" ||
    (ultraLeanMcp !== undefined && typeof ultraLeanMcp !== "boolean") ||
    !hasValidHarnesses
  ) {
    const err = new Error("Invalid auto config parameters");
    err.statusCode = 400;
    throw err;
  }

  return enqueueWrite(() => {
    const prev = readControlStateFile();
    const next = {
      ...prev,
      autoSwitchEnabled,
      modeLocked,
      autoReapOnSwitch,
      ultraLeanMcp: ultraLeanMcp !== undefined ? ultraLeanMcp : prev.ultraLeanMcp,
      codeModeHarnesses:
        codeModeHarnesses !== undefined
          ? Array.from(new Set(codeModeHarnesses.map((h) => h.trim().toLowerCase())))
          : prev.codeModeHarnesses,
    };
    writeControlStateFile(next);
    return {
      autoSwitchEnabled: next.autoSwitchEnabled,
      modeLocked: next.modeLocked,
      autoReapOnSwitch: next.autoReapOnSwitch,
      ultraLeanMcp: next.ultraLeanMcp,
      codeModeHarnesses: next.codeModeHarnesses,
      minSwitchIntervalSec: next.minSwitchIntervalSec,
    };
  });
}

export async function runAutoDetect({ cwd = "", prompt = "", trigger = "prompt", apply = false } = {}) {
  const safeTrigger = trigger === "session" ? "session" : "prompt";
  const state = readControlStateFile();
  const detection = detectSmartMode({
    cwd,
    prompt,
    trigger: safeTrigger,
    currentMode: state.activeMode,
  });

  let applied = false;
  let skippedReason = null;
  let applyResult = null;

  if (apply === true) {
    const updatedAtMs = state.updatedAt ? Date.parse(state.updatedAt) : NaN;
    const withinCooldown =
      safeTrigger === "prompt" &&
      Number.isFinite(updatedAtMs) &&
      Date.now() - updatedAtMs < state.minSwitchIntervalSec * 1000;

    if (!state.autoSwitchEnabled) {
      skippedReason = "auto_disabled";
    } else if (state.modeLocked) {
      skippedReason = "mode_locked";
    } else if (detection.recommendedMode === state.activeMode) {
      skippedReason = "already_active";
    } else if (withinCooldown) {
      skippedReason = "cooldown";
    } else {
      applyResult = await applySmartMode(detection.recommendedMode, {
        reapIdle: state.autoReapOnSwitch,
      });
      applied = true;
    }
  }

  const lastAutoDetect = {
    ts: new Date().toISOString(),
    cwd: detection.cwd,
    trigger: safeTrigger,
    recommendedMode: detection.recommendedMode,
    applied,
    skippedReason,
    confidence: detection.confidence,
    source: detection.source,
    reason: detection.reason,
    matchedSignals: detection.matchedSignals,
  };

  await enqueueWrite(() => {
    const latest = readControlStateFile();
    writeControlStateFile({
      ...latest,
      lastAutoDetect,
    });
  });

  return {
    detection,
    applied,
    skippedReason,
    applyResult,
  };
}

export async function getControlState(routerSettings = {}) {
  const settings =
    routerSettings && Object.keys(routerSettings).length > 0
      ? routerSettings
      : await getSettings().catch(() => ({}));
  const state = readControlStateFile();
  const [mcp, stackHealth, sessionProfiles] = await Promise.all([
    getMcpSummary(state),
    probeStackHealth(),
    getSessionProfiles(),
  ]);
  const rules = scanAllRules(state);
  const permissions = getPermissionsState(settings);
  const hooks = listAllHooks();
  const staticTokenAudit = getStaticTokenAudit();

  const tokenSaver = {
    rtkEnabled: settings?.rtkEnabled !== false,
    ponytailEnabled: Boolean(settings?.ponytailEnabled),
    cavemanEnabled: Boolean(settings?.cavemanEnabled),
    antigravityFilterBypassEnabled: settings?.antigravityFilterBypassEnabled !== false,
  };

  return {
    activeMode: state.activeMode,
    updatedAt: state.updatedAt,
    auto: {
      autoSwitchEnabled: state.autoSwitchEnabled,
      modeLocked: state.modeLocked,
      autoReapOnSwitch: state.autoReapOnSwitch,
      ultraLeanMcp: Boolean(state.ultraLeanMcp),
      codeModeHarnesses: state.codeModeHarnesses,
      minSwitchIntervalSec: state.minSwitchIntervalSec,
      lastAutoDetect: state.lastAutoDetect,
    },
    modes: SMART_MODES,
    mcp,
    rules,
    tokenSaver,
    permissions,
    hooks: hooks.summary,
    stackHealth,
    sessionProfiles,
    staticTokenAudit,
  };
}
