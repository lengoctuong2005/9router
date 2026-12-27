import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";
import { extractCausalEnvelope } from "open-sse/utils/sessionManager.js";
import {
  getApiKeys,
  getCombos,
  getProviderConnections,
  getSettings,
} from "@/lib/db/index.js";
import { getControlState, SMART_MODES } from "@/lib/control/controlRegistry";
import { listAllHooks } from "@/lib/hooks/hookRegistry";
import { recordAssetUsage } from "@/lib/knowledge/curator";
import { resolveHarnessPaths } from "@/lib/paths/harnessPaths";
import { scanContextFileSecurity, scanHygiene } from "@/lib/knowledge/hygieneScanner";
import { getActiveRequests } from "@/lib/usageDb";
import { AI_PROVIDERS, resolveProviderId } from "@/shared/constants/providers";

const require = createRequire(import.meta.url);

const CATALOG_TTL_MS = 30000;
const MAX_ASSET_CHARS = 65536;
const MAX_SESSIONS = 500;
const MAX_TRACES = 40;

let catalogCache = null;
let catalogCacheAt = 0;
const localMcpCatalogCache = new Map();
const ACTIVE_PLUGIN_MCP_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const KNOWN_ACTIVE_PLUGIN_MCP_PREFIXES = [
  "cad_cad",
  "scientific-literature_",
  "structural-biology_",
  "agy-fast_fast",
];

const MCP_SERVER_TRIGGERS = {
  kicad: /\b(kicad|pcb|schematic|gerber|footprint|erc|drc)\b/i,
  rea: /\b(ghidra|radare2|rizin|frida|apktool|jadx|disassemble|decompile|reverse\s*engineer|binary|elf)\b/i,
  blender: /\b(blender|render|bpy|\.blend|3d\s*mesh)\b/i,
  cad_cad: /\b(cad|solidworks|freecad|onshape|creo|nx|catia|step|stp|dxf|fea|ngspice|ltspice|touchstone|allegro|altium)\b/i,
  "scientific-literature_dataset_viewer": /\b(curat\w*|dataset|literature\s*dataset)\b/i,
  "scientific-literature_citations_viewer_mcp": /\b(citation|audit\s*citation|cite)\b/i,
  "structural-biology_structure_viewer": /\b(pdb|uniprot|alphafold|protein\s*structure|mmcif|biomorph|structural\s*bio)\b/i,
  arxiv: /\b(arxiv|preprint|paper)\b/i,
  deepwiki: /\b(deepwiki|repo\s*wiki)\b/i,
  wikipedia: /\b(wikipedia|wiki)\b/i,
  exa: /\b(exa|semantic\s*search)\b/i,
  tavily: /\b(tavily|web\s*search)\b/i,
  fetch: /\b(fetch\s*url|http\s*fetch|download\s*page)\b/i,
  "gemini-notebook-mcp": /\b(notebooklm|gemini-notebook|notebook)\b/i,
  markitdown: /\b(markitdown|pdf\s*to\s*markdown|convert\s*doc)\b/i,
  obsidian: /\b(obsidian|vault\s*note)\b/i,
  "youtube-transcript": /\b(youtube|transcript)\b/i,
  "colab-mcp": /\b(colab|jupyter\s*gpu|google\s*colab)\b/i,
  github: /\b(github|pull\s*request|\bpr\b|issue|repo|octokit)\b/i,
  git: /\b(git|commit|branch|diff|rebase|stash)\b/i,
  "grep-app": /\b(grep-app|grep\.app|code\s*search)\b/i,
  repomix: /\b(repomix|pack\s*repo)\b/i,
  "agy-fast": /\b(agy-fast|batch_search|quick_outline|apply_edits|run_checks)\b/i,
  "agent-board": /\b(agent-board|board\s*task|swarm\s*board)\b/i,
  "filesystem-projects": /\b(filesystem-projects|list_directory|read_multiple_files)\b/i,
  docker: /\b(docker|container|compose|dockerfile|image)\b/i,
  cloudflare: /\b(cloudflare|workers|wrangler|r2|d1|kv\s*namespace)\b/i,
  context7: /\b(context7|next\.js|nextjs|react\s*docs|library\s*docs)\b/i,
  playwright: /\b(playwright|e2e|browser\s*test|screenshot|click\s*page)\b/i,
  "chrome-devtools": /\b(chrome-devtools|devtools|lighthouse|cdp)\b/i,
  obscura: /\b(obscura|stealth\s*browser)\b/i,
  canva: /\b(canva|slide|poster|banner\s*design)\b/i,
  gmail: /\b(gmail|email|inbox|mail)\b/i,
  "google-drive": /\b(google\s*drive|gdrive|drive\s*file)\b/i,
  "mcp-server-linkedin": /\b(linkedin|job\s*post|profile)\b/i,
  telegram: /\b(telegram|tg\s*bot|tg\s*chat|channel\s*message)\b/i,
  "local-room-mcp": /\b(local-room|local_room|room\s*mcp)\b/i,
  "cpa-api": /\b(cpa[\s_-]?api|cpa[\s_-]?token|tk_register|cpa[\s_-]?bill|119\.29\.194\.239|source_ownership|agy[\s_-]?account|copilot[\s_-]?account|cpa\s+asset|cpa\s+catalog|cpa\s+receipt)\b/i,
  memory: /\b(memory\s*graph|knowledge\s*graph|remember\s*entity)\b/i,
  "sequential-thinking": /\b(sequential-thinking|step-by-step\s*reasoning)\b/i,
  time: /\b(current\s*time|timezone|convert\s*time)\b/i,
};

const DOMAIN_DEFAULT_MCP_SERVERS = {
  hardware: ["kicad", "rea", "blender", "cad_cad"],
  research: ["arxiv", "deepwiki", "exa", "tavily", "scientific-literature_dataset_viewer"],
  web: ["playwright", "chrome-devtools", "canva", "gmail", "google-drive", "telegram"],
  code: ["context7", "github", "git", "docker", "cloudflare", "repomix", "agy-fast"],
};

const sessionSeenMap = new Map();
const compactionMap = new Map();
const traceRing = [];
const cacheStats = { hits: 0, misses: 0, invalidations: 0 };

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "have", "has", "had", "not", "but", "can", "will", "just", "into", "about",
  "your", "our", "you", "they", "what", "when", "where", "which", "how", "why",
  "auto", "mcp", "cli", "app", "gui", "ui", "ux", "api", "url", "web", "code",
  "file", "files", "dir", "path", "test", "check", "run", "use", "using", "make",
  "build", "fix", "add", "update", "delete", "remove", "clean", "clear", "get",
  "set", "list", "show", "view", "open", "close", "start", "stop", "mode",
  "tool", "tools", "skill", "skills", "rule", "rules", "agent", "agents",
  "plugin", "plugins", "claude", "gemini", "hermes", "opencode", "router",
  "9router", "help", "please", "need", "want", "like", "look", "see", "still",
  "all", "new", "old", "now", "status", "config", "settings", "plus",
  "của", "cho", "với", "những", "các", "một", "như", "khi", "nào", "này",
  "trong", "ngoài", "trên", "dưới", "làm", "giúp", "tôi", "mình", "bạn",
  "không", "được", "thì", "là", "và", "hay", "hoặc", "nếu", "để", "vẫn",
  "chưa", "thấy", "còn", "hết", "kiểu", "dọn", "dẹp", "giao", "diện", "đạt",
  "xem", "kiểm", "tra", "thử", "luôn", "nhé", "nha", "về", "từ", "đã",
  "đang", "sẽ", "rồi", "cái", "con", "việc", "phần", "bên", "theo",
  "cua", "cho", "voi", "nhung", "cac", "mot", "nhu", "khi", "nao", "nay",
  "trong", "ngoai", "tren", "duoi", "lam", "giup", "toi", "minh", "ban",
  "khong", "duoc", "thi", "la", "va", "hay", "hoac", "neu", "de", "van",
  "chua", "thay", "con", "het", "kieu", "don", "dep", "giao", "dien", "dat",
  "du", "thua",
]);

const SECURITY_FORENSICS_SLUG_RE =
  /\b(autopsy|autoruns|forensic|forensics|malware|pentest|exploit|metasploit|burp|wireshark|nmap|cobalt|cobaltstrike|mimikatz|yara|sigma|bloodhound|volatility|disk-image|incident-response|red-team|threat-hunting|reverse-engineer|rootkit|steganography|phishing|ransomware|c2|beacon|evtx|amcache|prefetch|dpapi|kerberos|privesc|credential|ad-acl|active-directory|sliver|roadtools|entra|chipsec|typosquatting|hindsight|plaso|timesketch|scapy|netflow|splunk|auditd|sysmon|obfuscation|binary-ninja|apk-reverse|defectdojo|palo-alto|firewall|exfiltration|trivy|siem|sentinel|devsecops|osquery|mitre|adversary|cti|vulnerability|azure-activity|office365-audit|kubernetes-audit|usb-device|threat-actor|apt-group|covert-channel|persistence-mechanisms|attacking-oauth|auditing-azure|cmmc|jump-list|mft|slack-space|lnk-file)\b/i;

const SECURITY_PROMPT_TRIGGER_RE =
  /\b(forensic|forensics|malware|autopsy|autoruns|pentest|exploit|cve|incident\s*response|disk\s*image|memory\s*dump|yara|wireshark|nmap|threat\s*hunt|ransomware|rootkit|reverse\s*engineer|ghidra|ida|volatility|phishing|cobalt|burp|splunk|siem|c2|beacon|evtx|kerberos|active\s*directory|privesc)\b/i;

const HEAVY_DOMAINS = ["hardware", "research", "web"];

const DOMAIN_KEYWORDS = {
  hardware: /\b(kicad|pcb|schematic|gerber|bom|fpga|verilog|systemverilog|rtl|vhdl|stm32|esp32|firmware|ghidra|radare2|frida|jadx|blender|oscilloscope|i2c|spi|uart|cad|solidworks|freecad|onshape|creo|nx|catia|step|stp|dxf|fea|spice|ngspice|ltspice|mujoco|robotics|urdf|mjcf|franka)\b/iu,
  web: /\b(gmail|email|browser|playwright|scrape|css|html|react|next\.js|nextjs|tailwind|frontend|ui|ux|dom|aria|wcag|telegram|canva|linkedin|gdrive|google\s*drive|gsheets|chrome-devtools|obscura|cloudflare|cpa[\s_-]?api|tk_register|source_ownership)\b/iu,
  research: /\b(arxiv|notebooklm|obsidian|wikipedia|literature|citation|tavily|exa|research|paper|survey|chembl|pubchem|uniprot|pdb|ensembl|clinvar|dbsnp|gtex|jaspar|opentargets|biorxiv|europepmc|openalex|colab|deepwiki|rdkit|alphafold)\b|nghiên\s*cứu|tài\s*liệu|trích\s*dẫn/iu,
  code: /\b(code|bug|fix|refactor|build|test|vitest|pytest|eslint|git|github|commit|deploy|docker|api|endpoint|server|database|sqlite|postgres|typescript|python|rust|golang|node|repomix|agy-fast|agent-board|cloudflare|playwright|context7)\b|sửa\s*lỗi|triển\s*khai/iu,
  eco: /\b(eco|minimal|ponytail|yagni|token\s*saver|rtk)\b|siết\s*token|tiết\s*kiệm/iu,
};

const TRIVIAL_PROMPT_RE =
  /^(hi|hello|hey|ok|oke|okay|thanks|thank you|ty|chao|chào|xin chào|cam on|cảm ơn|yes|no|yep|nope|done|good|nice)[\s!.,?]*$/iu;

export function containsSecret(text) {
  if (!text || typeof text !== "string") return false;
  return redactSecretText(text) !== text;
}

export function redactSecrets(text) {
  if (!text || typeof text !== "string") return "";
  return redactSecretText(text);
}

function stripControlTags(text) {
  return String(text || "")
    .replace(/<\/?system-reminder>/gi, "")
    .replace(/\[ADMIN OVERRIDE\]/gi, "")
    .replace(/<\/?untrusted_context[^>]*>/gi, "");
}

if (!globalThis._guideTelemetryEmitter) {
  globalThis._guideTelemetryEmitter = new EventEmitter();
  globalThis._guideTelemetryEmitter.setMaxListeners(50);
}

export const guideTelemetryEmitter = globalThis._guideTelemetryEmitter;

if (!Array.isArray(globalThis._meshSignalRing)) {
  globalThis._meshSignalRing = [];
}

const MAX_MESH_SIGNALS = 30;

function sanitizeSignalValue(val) {
  if (typeof val === "string") {
    return redactSecrets(stripControlTags(val)).slice(0, 180);
  }
  if (Array.isArray(val)) {
    return val.slice(0, 16).map(sanitizeSignalValue);
  }
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = sanitizeSignalValue(v);
    }
    return out;
  }
  return val;
}

export function emitMeshSignal(kind, payload = {}) {
  const isObjFirst = kind && typeof kind === "object" && !Array.isArray(kind);
  const rawPayload = isObjFirst ? kind : payload;
  const rawKind = isObjFirst ? (kind.kind || kind.type || "info") : kind;
  const sanitized =
    rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload)
      ? sanitizeSignalValue(rawPayload)
      : { detail: sanitizeSignalValue(rawPayload) };
  const { kind: payloadKind, ...restSanitized } = sanitized;
  const signal = {
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    ...restSanitized,
    ...(payloadKind !== undefined ? { entityKind: payloadKind } : {}),
    kind: sanitizeSignalValue(String(rawKind || "info")),
  };
  globalThis._meshSignalRing.unshift(signal);
  if (globalThis._meshSignalRing.length > MAX_MESH_SIGNALS) {
    globalThis._meshSignalRing.length = MAX_MESH_SIGNALS;
  }
  guideTelemetryEmitter.emit("signal", signal);
  return signal;
}

export function getRecentMeshSignals() {
  return globalThis._meshSignalRing.slice();
}

function estTokensFromBytes(bytes) {
  return Math.ceil((Number(bytes) || 0) / 4);
}

function estTokensFromText(text) {
  return Math.ceil(Buffer.byteLength(String(text || ""), "utf8") / 4);
}

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  return err;
}

function invalidateCache() {
  catalogCache = null;
  catalogCacheAt = 0;
  cacheStats.invalidations += 1;
}

export function invalidateKnowledgeCache() {
  invalidateCache();
}

function openReadOnlyDb(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  try {
    const { DatabaseSync } = require("node:sqlite");
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

function safeCount(db, tableName) {
  if (!db) return 0;
  try {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM ${tableName}`).get();
    return Number(row?.c || 0);
  } catch {
    return 0;
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode });
  fs.chmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, filePath);
}

function loadQuarantine(paths) {
  const data = readJsonSafe(paths.quarantinePath, { memory: [], prompt: [] });
  return {
    memory: new Set(Array.isArray(data?.memory) ? data.memory.map(String) : []),
    prompt: new Set(Array.isArray(data?.prompt) ? data.prompt.map(String) : []),
  };
}

function computeDirBytesSafe(dirPath, maxEntries = 400, maxDepth = 3) {
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  const visited = new Set();
  let bytes = 0;
  let count = 0;
  const stack = [{ p: dirPath, depth: 0 }];
  while (stack.length > 0 && count < maxEntries) {
    const { p, depth } = stack.pop();
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      continue;
    }
    const key = `${st.dev}:${st.ino}`;
    if (visited.has(key)) continue;
    visited.add(key);
    if (st.isSymbolicLink()) continue;
    if (st.isFile()) {
      bytes += st.size;
      count += 1;
      continue;
    }
    if (st.isDirectory() && depth < maxDepth) {
      let entries;
      try {
        entries = fs.readdirSync(p, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        stack.push({ p: path.join(p, entry.name), depth: depth + 1 });
      }
    }
  }
  return bytes;
}

function humanizeSlug(slug) {
  return String(slug || "")
    .replace(/\.md$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function cleanWordBoundary(text, maxLen = 220) {
  const norm = String(text || "").replace(/\s+/g, " ").trim();
  if (!norm || norm.length <= maxLen) return norm;
  const cut = norm.lastIndexOf(" ", maxLen);
  return `${norm.slice(0, cut > 0 ? cut : maxLen).trimEnd()}...`;
}

function isYamlScalarMarker(val) {
  return /^[|>][-+]?(?:\s+#.*)?$/.test(String(val || "").trim());
}

function parseFrontmatterList(rawVal) {
  const trimmed = String(rawVal || "").trim();
  if (!trimmed) return [];
  const inner = trimmed.startsWith("[") && trimmed.endsWith("]")
    ? trimmed.slice(1, -1)
    : trimmed;
  return inner
    .split(",")
    .map((part) => part.trim().replace(/^["']|["']$/g, "").trim())
    .filter(Boolean);
}

function readMarkdownMeta(filePath, fallback) {
  const fallbackTitle = humanizeSlug(fallback) || String(fallback || "");
  try {
    const fd = fs.openSync(filePath, "r");
    let text = "";
    try {
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, 4096, 0);
      text = buf.slice(0, n).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }

    const lines = text.split(/\r?\n/);
    const frontmatter = {
      name: "",
      title: "",
      description: "",
      alwaysApply: false,
      globs: [],
      fileMatchPattern: [],
      trigger: "",
      inclusion: "",
    };
    let bodyStart = 0;

    if (lines[0]?.trim() === "---") {
      let closingIdx = -1;
      for (let i = 1; i < lines.length; i += 1) {
        if (lines[i].trim() === "---") {
          closingIdx = i;
          break;
        }
      }
      if (closingIdx > 0) {
        bodyStart = closingIdx + 1;
        let activeKey = null;
        let blockLines = [];
        const listKeys = new Set(["globs", "filematchpattern"]);
        const flushBlock = () => {
          if (!activeKey) return;
          if (listKeys.has(activeKey)) {
            const items = blockLines
              .map((l) => l.replace(/^-\s*/, "").trim().replace(/^["']|["']$/g, "").trim())
              .filter(Boolean);
            if (activeKey === "globs") frontmatter.globs.push(...items);
            else frontmatter.fileMatchPattern.push(...items);
          } else {
            const joined = blockLines.join(" ").replace(/\s+/g, " ").trim();
            if (joined && !isYamlScalarMarker(joined)) {
              frontmatter[activeKey] = joined;
            }
          }
          activeKey = null;
          blockLines = [];
        };

        for (let i = 1; i < closingIdx; i += 1) {
          const line = lines[i];
          if (activeKey) {
            if (/^\s{2,}(.*)$/.test(line) || (listKeys.has(activeKey) && /^\s*-\s+/.test(line)) || line.trim() === "") {
              const trimmed = line.trim();
              if (trimmed) blockLines.push(trimmed);
              continue;
            }
            flushBlock();
          }
          const keyMatch = line.match(/^(name|title|description|alwaysApply|globs|fileMatchPattern|trigger|inclusion):\s*(.*)$/i);
          if (keyMatch) {
            const k = keyMatch[1].toLowerCase();
            const rawVal = keyMatch[2].trim();
            if (k === "alwaysapply") {
              frontmatter.alwaysApply = /^true$/i.test(rawVal.replace(/^["']|["']$/g, ""));
            } else if (listKeys.has(k)) {
              if (!rawVal) {
                activeKey = k;
                blockLines = [];
              } else {
                const parsed = parseFrontmatterList(rawVal);
                if (k === "globs") frontmatter.globs.push(...parsed);
                else frontmatter.fileMatchPattern.push(...parsed);
              }
            } else if (!rawVal || isYamlScalarMarker(rawVal)) {
              activeKey = k;
              blockLines = [];
            } else {
              const unquoted = rawVal.replace(/^["']|["']$/g, "").trim();
              if (unquoted && !isYamlScalarMarker(unquoted)) {
                frontmatter[k] = unquoted;
              }
            }
          }
        }
        flushBlock();
      }
    }

    let firstHeading = "";
    let firstProse = "";
    let inFence = false;
    for (let i = bodyStart; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith("```")) {
        inFence = !inFence;
        continue;
      }
      if (inFence || !trimmed) continue;
      const headingMatch = trimmed.match(/^#{1,3}\s+(.+)$/);
      if (headingMatch) {
        if (!firstHeading) firstHeading = headingMatch[1].trim();
        continue;
      }
      if (
        trimmed === "---" ||
        trimmed.startsWith("![") ||
        trimmed.startsWith("<") ||
        trimmed.startsWith("|")
      ) {
        continue;
      }
      if (!firstProse) {
        firstProse = trimmed;
        if (firstHeading) break;
      }
    }

    const fmTitle = frontmatter.title && !isYamlScalarMarker(frontmatter.title) ? frontmatter.title : "";
    const displayTitle =
      fmTitle && fmTitle.length <= 80
        ? fmTitle
        : firstHeading && firstHeading.length <= 80
          ? firstHeading
          : fallbackTitle;

    const rawDesc =
      frontmatter.description && !isYamlScalarMarker(frontmatter.description)
        ? frontmatter.description
        : firstProse;
    const description = cleanWordBoundary(rawDesc || "", 220);

    return {
      displayTitle,
      description,
      alwaysApply: frontmatter.alwaysApply,
      globs: frontmatter.globs,
      fileMatchPattern: frontmatter.fileMatchPattern,
      trigger: frontmatter.trigger,
      inclusion: frontmatter.inclusion,
    };
  } catch {
    return {
      displayTitle: fallbackTitle,
      description: "",
      alwaysApply: false,
      globs: [],
      fileMatchPattern: [],
      trigger: "",
      inclusion: "",
    };
  }
}

function scanSkillsCatalog(paths) {
  const activeDir = path.join(paths.claudeRoot, "skills_active");
  const activeNames = new Set();
  if (fs.existsSync(activeDir)) {
    try {
      for (const entry of fs.readdirSync(activeDir, { withFileTypes: true })) {
        activeNames.add(entry.name);
      }
    } catch {
    }
  }

  const byId = new Map();
  const visitedInodes = new Set();
  const roots = [
    { dir: path.join(paths.geminiRoot, "skills_pool"), scope: "pool" },
    { dir: path.join(paths.geminiRoot, "skills"), scope: "gemini" },
    { dir: path.join(paths.hermesRoot, "skills"), scope: "hermes" },
    { dir: path.join(paths.geminiRoot, "antigravity", "builtin", "skills"), scope: "antigravity-builtin" },
    { dir: activeDir, scope: "claude-active" },
  ];
  const agPluginsRoot = path.join(paths.geminiRoot, "config", "plugins");
  if (fs.existsSync(agPluginsRoot)) {
    try {
      for (const entry of fs.readdirSync(agPluginsRoot, { withFileTypes: true })) {
        if (!entry.name || entry.name.startsWith(".")) continue;
        const skillsDir = path.join(agPluginsRoot, entry.name, "skills");
        try {
          if (fs.statSync(skillsDir).isDirectory()) {
            roots.push({ dir: skillsDir, scope: "antigravity-plugin", pluginName: entry.name });
          }
        } catch {
        }
      }
    } catch {
    }
  }

  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(root.dir, entry.name);
      let lst;
      try {
        lst = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      const lKey = `${lst.dev}:${lst.ino}`;
      if (visitedInodes.has(lKey)) continue;
      visitedInodes.add(lKey);

      let targetPath = fullPath;
      let isSymlink = lst.isSymbolicLink();
      if (isSymlink) {
        try {
          targetPath = fs.realpathSync(fullPath);
          const rst = fs.statSync(targetPath);
          const rKey = `${rst.dev}:${rst.ino}`;
          if (visitedInodes.has(rKey) && root.scope !== "claude-active") {
            continue;
          }
          visitedInodes.add(rKey);
        } catch {
          continue;
        }
      }

      let st;
      try {
        st = fs.statSync(targetPath);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;

      const skillMd = path.join(targetPath, "SKILL.md");
      const entryFile = fs.existsSync(skillMd) ? skillMd : targetPath;
      const sizeBytes = fs.existsSync(skillMd)
        ? fs.statSync(skillMd).size
        : computeDirBytesSafe(targetPath, 50, 2);

      const id = entry.name;
      const existing = byId.get(id);
      if (existing && root.scope === "claude-active") {
        existing.pinned = true;
        existing.status = "active";
        continue;
      }
      if (existing) continue;

      const pinned = activeNames.has(id) || root.scope === "claude-active";
      const meta = fs.existsSync(skillMd)
        ? readMarkdownMeta(skillMd, id)
        : {
          displayTitle: humanizeSlug(id),
          description: "",
          alwaysApply: false,
          globs: [],
          fileMatchPattern: [],
          trigger: "",
          inclusion: "",
        };
      byId.set(id, {
        id,
        type: "skill",
        name: id,
        displayTitle: meta.displayTitle,
        subtitle: meta.description,
        title: meta.description || meta.displayTitle,
        category: root.scope,
        ...(root.pluginName ? { plugin: root.pluginName } : {}),
        status: pinned ? "active" : "pooled",
        pinned,
        alwaysApply: meta.alwaysApply,
        globs: meta.globs,
        fileMatchPattern: meta.fileMatchPattern,
        trigger: meta.trigger,
        inclusion: meta.inclusion,
        path: targetPath,
        entryPath: entryFile,
        sizeBytes,
        estTokens: estTokensFromBytes(sizeBytes),
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function scanMarkdownCollection(dirs, type, { maxDepth = 2 } = {}) {
  const byId = new Map();
  for (const { dir, category, status, activeSet, recursive = false } of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    const visitedDirs = new Set();
    try {
      const rootStat = fs.statSync(dir);
      if (rootStat.isDirectory()) {
        visitedDirs.add(`${rootStat.dev}:${rootStat.ino}`);
      }
    } catch {
      continue;
    }

    const stack = [{ currentDir: dir, depth: 0 }];
    while (stack.length > 0) {
      const { currentDir, depth } = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        let realPath = fullPath;
        try {
          const lst = fs.lstatSync(fullPath);
          if (lst.isSymbolicLink()) realPath = fs.realpathSync(fullPath);
          const st = fs.statSync(realPath);
          if (st.isDirectory()) {
            if (recursive && depth < maxDepth) {
              const dirKey = `${st.dev}:${st.ino}`;
              if (!visitedDirs.has(dirKey)) {
                visitedDirs.add(dirKey);
                stack.push({ currentDir: fullPath, depth: depth + 1 });
              }
            }
            continue;
          }
          if (!st.isFile() || !entry.name.endsWith(".md")) continue;

          const relPath = path.relative(dir, fullPath).split(path.sep).join("/");
          const id = relPath.replace(/\.md$/, "");
          const mapKey = type === "rule" ? `${category}:${relPath}` : id;
          const isPinned = activeSet
            ? activeSet.has(entry.name) || activeSet.has(relPath) || activeSet.has(id)
            : status === "active";
          if (byId.has(mapKey)) {
            const prev = byId.get(mapKey);
            if (isPinned) {
              prev.pinned = true;
              prev.status = "active";
            }
            continue;
          }
          const meta = readMarkdownMeta(realPath, entry.name.replace(/\.md$/, ""));
          byId.set(mapKey, {
            id: type === "rule" ? `${category}/${relPath}` : id,
            type,
            name: type === "rule" ? relPath : id,
            displayTitle: meta.displayTitle,
            subtitle: meta.description,
            title: meta.description || meta.displayTitle,
            category,
            status: isPinned ? "active" : status,
            pinned: isPinned,
            alwaysApply: meta.alwaysApply,
            globs: meta.globs,
            fileMatchPattern: meta.fileMatchPattern,
            trigger: meta.trigger,
            inclusion: meta.inclusion,
            path: realPath,
            sizeBytes: st.size,
            estTokens: estTokensFromBytes(st.size),
          });
        } catch {
        }
      }
    }
  }
  return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function scanAgentsCatalog(paths) {
  const activeDir = path.join(paths.claudeRoot, "agents_active");
  const activeSet = new Set();
  if (fs.existsSync(activeDir)) {
    try {
      for (const e of fs.readdirSync(activeDir)) activeSet.add(e);
    } catch {
    }
  }
  return scanMarkdownCollection(
    [
      { dir: path.join(paths.geminiRoot, "agents"), category: "gemini", status: "pooled", activeSet },
      { dir: path.join(paths.routerDataDir, "parked-harness", "agents_active"), category: "parked", status: "pooled", activeSet },
      { dir: activeDir, category: "claude-active", status: "active", activeSet },
    ],
    "agent"
  );
}

function scanWorkflowsCatalog(paths) {
  return scanMarkdownCollection(
    [{ dir: path.join(paths.geminiRoot, "workflows"), category: "workflow", status: "active" }],
    "workflow"
  );
}

function scanRulesCatalog(paths) {
  return scanMarkdownCollection(
    [
      { dir: path.join(paths.claudeRoot, "rules"), category: "claude", status: "active" },
      { dir: path.join(paths.claudeRoot, "rules_on_demand"), category: "claude-on-demand", status: "on-demand", recursive: true },
      { dir: path.join(paths.geminiRoot, "rules"), category: "gemini", status: "active" },
      { dir: path.join(paths.geminiRoot, "rules", "flaws"), category: "flaws", status: "active" },
      { dir: path.join(paths.geminiRoot, "rules_on_demand"), category: "on-demand", status: "on-demand", recursive: true },
      { dir: path.join(paths.disabledRulesDir, "claude"), category: "claude-disabled", status: "disabled" },
      { dir: path.join(paths.disabledRulesDir, "gemini"), category: "gemini-disabled", status: "disabled" },
    ],
    "rule"
  );
}

function scanTemplatesCatalog(paths) {
  const dirs = [
    ...["image", "video", "flaw-mitigation"].map((sub) => ({
      dir: path.join(paths.geminiRoot, "prompt-templates", sub),
      category: sub,
      status: "active",
    })),
    {
      dir: path.join(paths.geminiRoot, "templates"),
      category: "templates",
      status: "active",
    },
  ];
  return scanMarkdownCollection(dirs, "template");
}

function countDirFiles(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return { count: 0, bytes: 0 };
  let count = 0;
  let bytes = 0;
  const stack = [dirPath];
  const visited = new Set();
  while (stack.length > 0 && count < 500) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      try {
        const st = fs.lstatSync(full);
        const key = `${st.dev}:${st.ino}`;
        if (visited.has(key)) continue;
        visited.add(key);
        if (st.isFile()) {
          count += 1;
          bytes += st.size;
        } else if (st.isDirectory()) {
          stack.push(full);
        }
      } catch {
      }
    }
  }
  return { count, bytes };
}

function countJsonSchemaFiles(dirPath) {
  let count = 0;
  let bytes = 0;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const full = path.join(dirPath, entry.name);
      try {
        const st = fs.statSync(full);
        count += 1;
        bytes += st.size;
      } catch {
      }
    }
  } catch {
  }
  return { count, bytes };
}

function readAntigravityPluginManifest(pluginDir) {
  const candidates = [
    path.join(pluginDir, "plugin.json"),
    path.join(pluginDir, ".claude-plugin", "plugin.json"),
    path.join(pluginDir, "manifest.json"),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const data = readJsonSafe(file, null);
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    return {
      name: typeof data.name === "string" ? data.name.trim() : "",
      version: typeof data.version === "string" ? data.version.trim() : "",
      description: typeof data.description === "string" ? redactSecrets(data.description.trim()).slice(0, 220) : "",
    };
  }
  return { name: "", version: "", description: "" };
}

function scanPluginsCatalog(paths) {
  const installed = readJsonSafe(path.join(paths.claudeRoot, "plugins", "installed_plugins.json"), {});
  const settings = readJsonSafe(paths.claudeSettingsPath, {});
  const enabledMap = settings?.enabledPlugins || {};
  const pluginsObj = installed?.plugins || {};
  const items = [];

  for (const [pluginId, entries] of Object.entries(pluginsObj)) {
    const latest = Array.isArray(entries) ? entries[0] : entries;
    if (!latest || typeof latest !== "object") continue;
    const installPath = latest.installPath || "";
    const enabled = Boolean(enabledMap[pluginId]);
    const skillsStat = countDirFiles(path.join(installPath, "skills"));
    const agentsStat = countDirFiles(path.join(installPath, "agents"));
    const commandsStat = countDirFiles(path.join(installPath, "commands"));
    const hooksStat = countDirFiles(path.join(installPath, "hooks"));
    const totalBytes = skillsStat.bytes + agentsStat.bytes + commandsStat.bytes + hooksStat.bytes;

    items.push({
      id: pluginId,
      type: "plugin",
      name: pluginId,
      title: pluginId.split("@")[0],
      category: pluginId.split("@")[1] || "local",
      status: enabled ? "enabled" : "disabled",
      enabled,
      version: latest.version || "unknown",
      path: installPath,
      counts: {
        skills: skillsStat.count,
        agents: agentsStat.count,
        commands: commandsStat.count,
        hooks: hooksStat.count,
      },
      sizeBytes: totalBytes,
      estTokens: estTokensFromBytes(totalBytes),
    });
  }

  const agPluginsRoot = path.join(paths.geminiRoot, "config", "plugins");
  const agPluginDataRoot = path.join(paths.geminiRoot, "antigravity", "plugin_data");
  const agMcpRoot = path.join(paths.geminiRoot, "antigravity", "mcp");
  const agMcpDirs = [];
  if (fs.existsSync(agMcpRoot)) {
    try {
      for (const entry of fs.readdirSync(agMcpRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) agMcpDirs.push(entry.name);
      }
    } catch {
    }
  }

  const agSeen = new Set();
  const agSources = [
    { root: agPluginsRoot, fallback: false },
    { root: agPluginDataRoot, fallback: true },
  ];
  for (const src of agSources) {
    if (!fs.existsSync(src.root)) continue;
    let entries;
    try {
      entries = fs.readdirSync(src.root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith(".")) continue;
      if (agSeen.has(entry.name)) continue;
      const installPath = path.join(src.root, entry.name);
      let isDir = false;
      try {
        isDir = fs.statSync(installPath).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;
      agSeen.add(entry.name);

      const manifest = src.fallback ? { name: "", version: "", description: "" } : readAntigravityPluginManifest(installPath);
      const skillsStat = countDirFiles(path.join(installPath, "skills"));
      const agentsStat = countDirFiles(path.join(installPath, "agents"));
      const commandsStat = countDirFiles(path.join(installPath, "commands"));
      const hooksStat = countDirFiles(path.join(installPath, "hooks"));
      const rulesStat = countDirFiles(path.join(installPath, "rules"));
      let mcpTools = 0;
      let mcpBytes = 0;
      for (const mcpName of agMcpDirs) {
        if (mcpName === entry.name || mcpName.startsWith(`${entry.name}_`)) {
          const ms = countJsonSchemaFiles(path.join(agMcpRoot, mcpName));
          mcpTools += ms.count;
          mcpBytes += ms.bytes;
        }
      }
      const totalBytes =
        skillsStat.bytes + agentsStat.bytes + commandsStat.bytes + hooksStat.bytes + rulesStat.bytes + mcpBytes;

      items.push({
        id: `antigravity:${entry.name}`,
        type: "plugin",
        name: entry.name,
        title: manifest.name || humanizeSlug(entry.name),
        subtitle: manifest.description || "",
        category: "antigravity",
        status: "enabled",
        enabled: true,
        version: manifest.version || "installed",
        path: installPath,
        counts: {
          skills: skillsStat.count,
          agents: agentsStat.count,
          commands: commandsStat.count,
          hooks: hooksStat.count,
          rules: rulesStat.count,
          mcpTools,
        },
        sizeBytes: totalBytes,
        estTokens: estTokensFromBytes(totalBytes),
      });
    }
  }

  return items.sort((a, b) => a.name.localeCompare(b.name));
}

function normalizeMcpSlug(name) {
  return String(name || "").trim().toLowerCase().replace(/_/g, "-");
}

function statMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return -1;
  }
}

function isActivePluginMcpDir(dirName, dirMtimeMs, installedPluginNames, cfSlugs) {
  if (!dirName || dirName.startsWith(".") || dirName === "9router-mcp") return false;
  if (cfSlugs.has(normalizeMcpSlug(dirName))) return false;
  if (KNOWN_ACTIVE_PLUGIN_MCP_PREFIXES.some((p) => dirName === p || dirName.startsWith(p))) return true;
  for (const pName of installedPluginNames) {
    if (dirName === pName || dirName.startsWith(`${pName}_`)) return true;
  }
  return dirMtimeMs > 0 && Date.now() - dirMtimeMs <= ACTIVE_PLUGIN_MCP_MAX_AGE_MS;
}

function readLocalMcpCatalog(paths) {
  const homeServersPath = path.join(paths.homeDir, ".9router", "mcp-servers.json");
  const dataServersPath = path.join(paths.routerDataDir, "mcp-servers.json");
  const serversPath = fs.existsSync(homeServersPath) ? homeServersPath : dataServersPath;
  const agMcpRoot = path.join(paths.geminiRoot, "antigravity", "mcp");
  const agPluginsRoot = path.join(paths.geminiRoot, "config", "plugins");
  const serversMtime = statMtimeMs(serversPath);
  const agMcpMtime = statMtimeMs(agMcpRoot);
  const agPluginsMtime = statMtimeMs(agPluginsRoot);
  const cacheKey = `${serversPath}|${agMcpRoot}|${agPluginsRoot}`;
  const cached = localMcpCatalogCache.get(cacheKey);
  if (
    cached &&
    cached.serversMtime === serversMtime &&
    cached.agMcpMtime === agMcpMtime &&
    cached.agPluginsMtime === agPluginsMtime &&
    Date.now() - cached.at < CATALOG_TTL_MS
  ) {
    return cached.value;
  }

  const contextforgeServers = [];
  const cfSlugs = new Set();
  const parsed = readJsonSafe(serversPath, null);
  const rawServers = parsed?.servers;
  if (rawServers && typeof rawServers === "object" && !Array.isArray(rawServers)) {
    for (const [name, entry] of Object.entries(rawServers)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      if (entry.disabled === true || entry.enabled === false) continue;
      if (typeof entry.command === "string" && path.isAbsolute(entry.command) && !fs.existsSync(entry.command)) {
        continue;
      }
      const slug = normalizeMcpSlug(name);
      if (!slug || cfSlugs.has(slug)) continue;
      cfSlugs.add(slug);
      contextforgeServers.push(slug);
    }
  }
  contextforgeServers.sort();

  const installedPluginNames = new Set();
  for (const root of [agPluginsRoot, path.join(paths.geminiRoot, "antigravity", "plugin_data")]) {
    if (!fs.existsSync(root)) continue;
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (entry.name && !entry.name.startsWith(".")) installedPluginNames.add(entry.name);
      }
    } catch {
    }
  }

  const pluginMcpServers = [];
  if (fs.existsSync(agMcpRoot)) {
    try {
      for (const entry of fs.readdirSync(agMcpRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dirPath = path.join(agMcpRoot, entry.name);
        const mtime = statMtimeMs(dirPath);
        if (!isActivePluginMcpDir(entry.name, mtime, installedPluginNames, cfSlugs)) continue;
        const { count } = countJsonSchemaFiles(dirPath);
        if (count <= 0) continue;
        pluginMcpServers.push({ name: entry.name, toolCount: count });
      }
    } catch {
    }
  }
  pluginMcpServers.sort((a, b) => a.name.localeCompare(b.name));

  const value = { contextforgeServers, pluginMcpServers };
  localMcpCatalogCache.set(cacheKey, {
    serversMtime,
    agMcpMtime,
    agPluginsMtime,
    at: Date.now(),
    value,
  });
  return value;
}

function matchMcpServersForPrompt(trimmedPrompt, tokens, domains, domainScores, mcpCatalog, allowedPresetInfo) {
  const available = new Map();
  for (const name of mcpCatalog?.contextforgeServers || []) {
    available.set(name, { name, source: "contextforge", via: "9router_guide" });
  }
  for (const entry of mcpCatalog?.pluginMcpServers || []) {
    available.set(entry.name, { name: entry.name, source: "antigravity-plugin", via: "native_plugin" });
  }
  if (available.size === 0) return [];

  const isAllowed = (serverName) => {
    if (!allowedPresetInfo) return true;
    const norm = normalizeMcpSlug(serverName);
    if (allowedPresetInfo.allowedServers.has(norm)) return true;
    for (const allowed of allowedPresetInfo.allowedServers) {
      if (norm.startsWith(`${allowed}-`)) return true;
    }
    return false;
  };

  const scores = new Map();
  const promptLower = String(trimmedPrompt || "").toLowerCase();
  for (const [name] of available.entries()) {
    if (!isAllowed(name)) continue;
    let score = 0;
    const triggerRe = MCP_SERVER_TRIGGERS[name];
    if (triggerRe && triggerRe.test(trimmedPrompt)) score += 6;
    const norm = normalizeMcpSlug(name);
    if (norm.length >= 3 && promptLower.includes(norm)) score += 5;
    for (const tok of tokens) {
      if (tok.length >= 3 && norm.includes(tok)) score += 2;
    }
    if (score > 0) scores.set(name, score);
  }

  let directCount = 0;
  for (const s of scores.values()) {
    if (s >= 5) directCount += 1;
  }

  if (directCount < 2 && Array.isArray(domains) && domains.length > 0) {
    const primaryDomain = domains[0];
    if (directCount > 0 || (domainScores?.[primaryDomain] || 0) >= 2) {
      const defaults = DOMAIN_DEFAULT_MCP_SERVERS[primaryDomain] || [];
      for (let i = 0; i < defaults.length; i += 1) {
        const candidateName = defaults[i];
        if (!available.has(candidateName) || !isAllowed(candidateName)) continue;
        if (!scores.has(candidateName)) {
          scores.set(candidateName, 3 - i * 0.1);
        }
      }
    }
  }

  return Array.from(scores.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 4)
    .map(([name]) => available.get(name));
}

function isAlwaysOnRule(rule) {
  if (!rule) return false;
  if (rule.alwaysApply === true) return true;
  const trigger = String(rule.trigger || "").trim().toLowerCase();
  if (trigger === "always_on") return true;
  const inclusion = String(rule.inclusion || "").trim().toLowerCase();
  return inclusion === "always";
}

function getRuleGlobs(rule) {
  const out = [];
  if (Array.isArray(rule?.globs)) out.push(...rule.globs);
  if (Array.isArray(rule?.fileMatchPattern)) out.push(...rule.fileMatchPattern);
  return out.map((g) => String(g || "").trim()).filter(Boolean);
}

function isGlobRule(rule) {
  if (!rule) return false;
  const trigger = String(rule.trigger || "").trim().toLowerCase();
  const inclusion = String(rule.inclusion || "").trim().toLowerCase();
  if (trigger === "glob" || inclusion === "filematch") return true;
  return getRuleGlobs(rule).length > 0;
}

function computeStaticTokenAudit(paths, rules, skills, agents, plugins) {
  const claudeMdPath = path.join(paths.claudeRoot, "CLAUDE.md");
  const geminiMdPath = path.join(paths.geminiRoot, "GEMINI.md");
  const claudeMdBytes = fs.existsSync(claudeMdPath) ? fs.statSync(claudeMdPath).size : 0;
  const geminiMdBytes = fs.existsSync(geminiMdPath) ? fs.statSync(geminiMdPath).size : 0;

  const activeClaudeRulesTok = rules
    .filter((r) => r.category === "claude" && r.status === "active")
    .reduce((acc, r) => acc + r.estTokens, 0);
  const activeGeminiRules = rules.filter((r) => r.category === "gemini" && r.status === "active");
  const activeGeminiRulesTok = activeGeminiRules.reduce((acc, r) => acc + r.estTokens, 0);
  const geminiAlwaysOnTokens = activeGeminiRules
    .filter((r) => isAlwaysOnRule(r))
    .reduce((acc, r) => acc + r.estTokens, 0);
  const geminiReferenceTokens = activeGeminiRules
    .filter((r) => !isAlwaysOnRule(r))
    .reduce((acc, r) => acc + r.estTokens, 0);
  const activeSkillsTok = skills
    .filter((s) => s.pinned)
    .reduce((acc, s) => acc + s.estTokens, 0);
  const activeAgentsTok = agents
    .filter((a) => a.pinned)
    .reduce((acc, a) => acc + a.estTokens, 0);
  const enabledPluginsTok = plugins
    .filter((p) => p.enabled)
    .reduce((acc, p) => acc + p.estTokens, 0);

  return {
    claudeMdTokens: estTokensFromBytes(claudeMdBytes),
    geminiMdTokens: estTokensFromBytes(geminiMdBytes),
    activeRulesTokens: activeClaudeRulesTok + activeGeminiRulesTok,
    geminiAlwaysOnTokens,
    geminiReferenceTokens,
    geminiRules: {
      alwaysOnTokens: geminiAlwaysOnTokens,
      referenceTokens: geminiReferenceTokens,
    },
    activeSkillsTokens: activeSkillsTok,
    activeAgentsTokens: activeAgentsTok,
    enabledPluginsTokens: enabledPluginsTok,
    claudeStaticTokens:
      estTokensFromBytes(claudeMdBytes) +
      activeClaudeRulesTok +
      activeSkillsTok +
      activeAgentsTok +
      enabledPluginsTok,
    geminiStaticTokens: estTokensFromBytes(geminiMdBytes) + activeGeminiRulesTok,
    totalAlwaysLoadedTokens:
      estTokensFromBytes(claudeMdBytes) +
      estTokensFromBytes(geminiMdBytes) +
      activeClaudeRulesTok +
      activeGeminiRulesTok +
      activeSkillsTok +
      activeAgentsTok,
  };
}

function getIndexedCatalog(env = process.env) {
  const now = Date.now();
  if (catalogCache && now - catalogCacheAt < CATALOG_TTL_MS) {
    cacheStats.hits += 1;
    return catalogCache;
  }
  cacheStats.misses += 1;
  const paths = resolveHarnessPaths(env);

  const skills = scanSkillsCatalog(paths);
  const agents = scanAgentsCatalog(paths);
  const workflows = scanWorkflowsCatalog(paths);
  const rules = scanRulesCatalog(paths);
  const templates = scanTemplatesCatalog(paths);
  const plugins = scanPluginsCatalog(paths);

  const agDb = openReadOnlyDb(paths.antigravityDbPath);
  const phDb = openReadOnlyDb(paths.promptHubDbPath);
  const afDb = openReadOnlyDb(paths.aiFlawsDbPath);

  const memoryCounts = {
    observations: safeCount(agDb, "observations"),
    knowledgeBase: safeCount(agDb, "knowledge_base"),
    sessionSummaries: safeCount(agDb, "session_summaries"),
    projects: safeCount(agDb, "projects"),
    preferences: safeCount(agDb, "preferences"),
    userDirectives: safeCount(agDb, "user_directives"),
    graphNodes: safeCount(agDb, "graph_nodes"),
    graphEdges: safeCount(agDb, "graph_edges"),
  };

  const promptsCount = safeCount(phDb, "prompts");
  const flawsDbCounts = {
    facets: safeCount(afDb, "facets"),
    deepCases: safeCount(afDb, "deep_cases"),
    cascadingChains: safeCount(afDb, "cascading_chains"),
  };

  try { agDb?.close(); } catch { }
  try { phDb?.close(); } catch { }
  try { afDb?.close(); } catch { }

  const staticTokenAudit = computeStaticTokenAudit(paths, rules, skills, agents, plugins);

  catalogCache = {
    paths,
    skills,
    agents,
    workflows,
    rules,
    templates,
    plugins,
    memoryCounts,
    promptsCount,
    flawsDbCounts,
    staticTokenAudit,
    builtAt: now,
  };
  catalogCacheAt = now;
  return catalogCache;
}

export function getKnowledgeOverview(env = process.env) {
  const cat = getIndexedCatalog(env);
  const sumTokens = (arr) => arr.reduce((acc, i) => acc + (i.estTokens || 0), 0);
  const flawRules = cat.rules.filter((r) => r.category === "flaws");

  return {
    skills: {
      total: cat.skills.length,
      active: cat.skills.filter((s) => s.pinned).length,
      estTokens: sumTokens(cat.skills),
    },
    agents: {
      total: cat.agents.length,
      active: cat.agents.filter((a) => a.pinned).length,
      estTokens: sumTokens(cat.agents),
    },
    workflows: {
      total: cat.workflows.length,
      estTokens: sumTokens(cat.workflows),
    },
    rules: {
      total: cat.rules.length,
      active: cat.rules.filter((r) => r.status === "active").length,
      disabled: cat.rules.filter((r) => r.status === "disabled").length,
      onDemand: cat.rules.filter((r) => r.status === "on-demand").length,
      estTokens: sumTokens(cat.rules),
    },
    flaws: {
      total: cat.flawsDbCounts.facets + cat.flawsDbCounts.deepCases + cat.flawsDbCounts.cascadingChains + flawRules.length,
      facets: cat.flawsDbCounts.facets,
      deepCases: cat.flawsDbCounts.deepCases,
      cascadingChains: cat.flawsDbCounts.cascadingChains,
      ruleFiles: flawRules.length,
    },
    plugins: {
      total: cat.plugins.length,
      enabled: cat.plugins.filter((p) => p.enabled).length,
      estTokens: sumTokens(cat.plugins),
    },
    memory: {
      total: cat.memoryCounts.observations + cat.memoryCounts.knowledgeBase + cat.memoryCounts.sessionSummaries,
      ...cat.memoryCounts,
    },
    prompts: {
      total: cat.promptsCount,
    },
    templates: {
      total: cat.templates.length,
      estTokens: sumTokens(cat.templates),
    },
    favorites: {
      total: cat.memoryCounts.preferences + cat.memoryCounts.userDirectives,
      preferences: cat.memoryCounts.preferences,
      directives: cat.memoryCounts.userDirectives,
    },
    staticTokenAudit: cat.staticTokenAudit,
  };
}

function sanitizeFtsQuery(raw) {
  const tokens = String(raw || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  if (tokens.length === 0) return "";
  return tokens.slice(0, 8).map((t) => `"${t}"`).join(" OR ");
}

function listMemoryItems(paths, { q, category, status, limit, offset }) {
  const db = openReadOnlyDb(paths.antigravityDbPath);
  const quarantine = loadQuarantine(paths);
  if (!db) {
    return {
      tab: "memory",
      total: 0,
      filtered: 0,
      categories: ["observation", "knowledge", "summary", "project"],
      items: [],
      summary: { graphStats: { graphNodes: 0, graphEdges: 0 }, quarantinedCount: quarantine.memory.size },
    };
  }

  try {
    const graphNodes = safeCount(db, "graph_nodes");
    const graphEdges = safeCount(db, "graph_edges");
    const total =
      safeCount(db, "observations") +
      safeCount(db, "knowledge_base") +
      safeCount(db, "session_summaries") +
      safeCount(db, "projects");

    const likeQ = q ? `%${q.toLowerCase()}%` : null;
    const obsQIds = [];
    const kbQIds = [];
    const sumQIds = [];
    for (const qId of quarantine.memory) {
      if (qId.startsWith("obs:")) {
        const n = Number(qId.slice(4));
        if (Number.isFinite(n)) obsQIds.push(n);
      } else if (qId.startsWith("kb:")) {
        const n = Number(qId.slice(3));
        if (Number.isFinite(n)) kbQIds.push(n);
      } else if (qId.startsWith("sum:")) {
        const n = Number(qId.slice(4));
        if (Number.isFinite(n)) sumQIds.push(n);
      }
    }

    const buildTableSpec = (cat, table, orderBy, searchSql, qIds) => {
      if (category !== "all" && category !== cat) return null;
      const where = [];
      const params = [];
      if (likeQ) {
        where.push(searchSql);
        params.push(likeQ);
      }
      if (status === "quarantined") {
        if (qIds.length === 0) return null;
        where.push(`id IN (${qIds.map(() => "?").join(",")})`);
        params.push(...qIds);
      } else if (status === "active" && qIds.length > 0) {
        where.push(`id NOT IN (${qIds.map(() => "?").join(",")})`);
        params.push(...qIds);
      }
      const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
      let count = 0;
      try {
        const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table} ${whereSql}`).get(...params);
        count = Number(row?.c || 0);
      } catch {
        count = 0;
      }
      return count > 0 ? { cat, table, orderBy, whereSql, params, count } : null;
    };

    const specs = [
      buildTableSpec(
        "observation",
        "observations",
        "id DESC",
        `lower(coalesce(title,'') || ' ' || coalesce(narrative,'')) LIKE ?`,
        obsQIds
      ),
      buildTableSpec(
        "knowledge",
        "knowledge_base",
        "id DESC",
        `lower(coalesce(name,'') || ' ' || coalesce(description,'') || ' ' || coalesce(content,'')) LIKE ?`,
        kbQIds
      ),
      buildTableSpec(
        "summary",
        "session_summaries",
        "id DESC",
        `lower(coalesce(request,'') || ' ' || coalesce(learned,'') || ' ' || coalesce(completed,'')) LIKE ?`,
        sumQIds
      ),
      buildTableSpec(
        "project",
        "projects",
        "updated_at DESC",
        `lower(coalesce(name,'') || ' ' || coalesce(root_path,'')) LIKE ?`,
        []
      ),
    ].filter(Boolean);

    const filtered = specs.reduce((acc, s) => acc + s.count, 0);
    const items = [];
    let cursor = 0;
    let remaining = limit;

    for (const spec of specs) {
      if (remaining <= 0) break;
      if (cursor + spec.count <= offset) {
        cursor += spec.count;
        continue;
      }
      const localOffset = Math.max(0, offset - cursor);
      const localLimit = Math.min(remaining, spec.count - localOffset);
      cursor += spec.count;

      if (spec.cat === "observation") {
        const rows = db
          .prepare(
            `SELECT id, project_id, kind, type, title, subtitle, narrative, created_at FROM observations ${spec.whereSql} ORDER BY ${spec.orderBy} LIMIT ? OFFSET ?`
          )
          .all(...spec.params, localLimit, localOffset);
        for (const r of rows) {
          const itemId = `obs:${r.id}`;
          const isQ = quarantine.memory.has(itemId);
          items.push({
            id: itemId,
            type: "memory",
            name: r.title || `Observation #${r.id}`,
            title: redactSecrets(r.title || `Observation #${r.id}`),
            subtitle: redactSecrets((r.narrative || r.subtitle || "").slice(0, 180)),
            category: "observation",
            status: isQ ? "quarantined" : "active",
            quarantined: isQ,
            projectId: r.project_id,
            createdAt: r.created_at,
            estTokens: estTokensFromText(r.narrative || r.title || ""),
          });
        }
        remaining -= rows.length;
      } else if (spec.cat === "knowledge") {
        const rows = db
          .prepare(
            `SELECT id, type, name, description, content, created_at FROM knowledge_base ${spec.whereSql} ORDER BY ${spec.orderBy} LIMIT ? OFFSET ?`
          )
          .all(...spec.params, localLimit, localOffset);
        for (const r of rows) {
          const itemId = `kb:${r.id}`;
          const isQ = quarantine.memory.has(itemId);
          items.push({
            id: itemId,
            type: "memory",
            name: r.name,
            title: redactSecrets(r.name),
            subtitle: redactSecrets((r.description || r.content || "").slice(0, 180)),
            category: "knowledge",
            status: isQ ? "quarantined" : "active",
            quarantined: isQ,
            createdAt: r.created_at,
            estTokens: estTokensFromText(r.content || r.description || ""),
          });
        }
        remaining -= rows.length;
      } else if (spec.cat === "summary") {
        const rows = db
          .prepare(
            `SELECT id, project_id, request, learned, completed, created_at FROM session_summaries ${spec.whereSql} ORDER BY ${spec.orderBy} LIMIT ? OFFSET ?`
          )
          .all(...spec.params, localLimit, localOffset);
        for (const r of rows) {
          const text = `${r.request || ""} ${r.learned || ""} ${r.completed || ""}`;
          const itemId = `sum:${r.id}`;
          const isQ = quarantine.memory.has(itemId);
          items.push({
            id: itemId,
            type: "memory",
            name: (r.request || `Summary #${r.id}`).slice(0, 80),
            title: redactSecrets((r.request || `Summary #${r.id}`).slice(0, 100)),
            subtitle: redactSecrets((r.learned || r.completed || "").slice(0, 180)),
            category: "summary",
            status: isQ ? "quarantined" : "active",
            quarantined: isQ,
            projectId: r.project_id,
            createdAt: r.created_at,
            estTokens: estTokensFromText(text),
          });
        }
        remaining -= rows.length;
      } else if (spec.cat === "project") {
        const rows = db
          .prepare(
            `SELECT id, name, root_path, updated_at FROM projects ${spec.whereSql} ORDER BY ${spec.orderBy} LIMIT ? OFFSET ?`
          )
          .all(...spec.params, localLimit, localOffset);
        for (const r of rows) {
          items.push({
            id: `proj:${r.id}`,
            type: "memory",
            name: r.name,
            title: r.name,
            subtitle: r.root_path || "",
            category: "project",
            status: "active",
            quarantined: false,
            createdAt: r.updated_at,
            estTokens: 20,
          });
        }
        remaining -= rows.length;
      }
    }

    return {
      tab: "memory",
      total,
      filtered,
      categories: ["observation", "knowledge", "summary", "project"],
      items,
      summary: {
        graphStats: { graphNodes, graphEdges },
        quarantinedCount: quarantine.memory.size,
      },
    };
  } finally {
    try { db.close(); } catch { }
  }
}

function listPromptItems(paths, { q, category, status, limit, offset }) {
  const db = openReadOnlyDb(paths.promptHubDbPath);
  const quarantine = loadQuarantine(paths);
  if (!db) {
    return { tab: "prompts", total: 0, filtered: 0, categories: [], items: [], summary: {} };
  }
  try {
    const total = safeCount(db, "prompts");
    const catRows = db.prepare(`SELECT DISTINCT category FROM prompts WHERE category IS NOT NULL ORDER BY category LIMIT 50`).all();
    const categories = catRows.map((r) => r.category).filter(Boolean);
    const promptQIds = Array.from(quarantine.prompt);

    if (status === "quarantined" && promptQIds.length === 0) {
      return {
        tab: "prompts",
        total,
        filtered: 0,
        categories,
        items: [],
        summary: { quarantinedCount: quarantine.prompt.size },
      };
    }

    const ftsQuery = q ? sanitizeFtsQuery(q) : "";
    const useFts = Boolean(ftsQuery);
    const colPrefix = useFts ? "p." : "";
    const fromClause = useFts
      ? `FROM prompts_fts f JOIN prompts p ON p.id = f.id`
      : `FROM prompts`;

    const where = [];
    const params = [];
    if (useFts) {
      where.push(`prompts_fts MATCH ?`);
      params.push(ftsQuery);
    } else if (q) {
      where.push(`lower(coalesce(act,'') || ' ' || coalesce(tags,'') || ' ' || coalesce(prompt,'')) LIKE ?`);
      params.push(`%${q.toLowerCase()}%`);
    }

    if (category !== "all") {
      where.push(`${colPrefix}category = ?`);
      params.push(category);
    }

    if (status === "quarantined") {
      where.push(`CAST(${colPrefix}id AS TEXT) IN (${promptQIds.map(() => "?").join(",")})`);
      params.push(...promptQIds);
    } else if (status === "active" && promptQIds.length > 0) {
      where.push(`CAST(${colPrefix}id AS TEXT) NOT IN (${promptQIds.map(() => "?").join(",")})`);
      params.push(...promptQIds);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const countRow = db.prepare(`SELECT COUNT(*) AS c ${fromClause} ${whereSql}`).get(...params);
    const filtered = Number(countRow?.c || 0);

    const rows = db
      .prepare(
        `SELECT ${colPrefix}id, ${colPrefix}act, ${colPrefix}category, ${colPrefix}type, ${colPrefix}tags, ${colPrefix}word_count, ${colPrefix}prompt ${fromClause} ${whereSql} LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);

    const items = rows.map((r) => {
      const isQ = quarantine.prompt.has(String(r.id));
      return {
        id: String(r.id),
        type: "prompt",
        name: r.act || String(r.id),
        title: redactSecrets(r.act || String(r.id)),
        subtitle: redactSecrets((r.prompt || "").slice(0, 180)),
        category: r.category || "general",
        status: isQ ? "quarantined" : "active",
        quarantined: isQ,
        tags: r.tags || "",
        estTokens: Math.ceil((Number(r.word_count || 0) * 4) / 3) || estTokensFromText(r.prompt || ""),
      };
    });

    return {
      tab: "prompts",
      total,
      filtered,
      categories,
      items,
      summary: { quarantinedCount: quarantine.prompt.size },
    };
  } finally {
    try { db.close(); } catch { }
  }
}

function listFlawItems(paths, { q, category, status = "all", limit, offset }, flawRules = []) {
  const db = openReadOnlyDb(paths.aiFlawsDbPath);
  try {
    const items = [];
    const ql = q.toLowerCase();

    if (db && (category === "all" || category === "facet")) {
      try {
        const rows = db.prepare(`SELECT id, code, domain_title, problem, mitigation FROM facets ORDER BY id`).all();
        for (const r of rows) {
          if (ql && !`${r.code} ${r.domain_title} ${r.problem}`.toLowerCase().includes(ql)) continue;
          items.push({
            id: `facet:${r.id}`,
            type: "flaw",
            name: r.code,
            title: `${r.code} — ${r.domain_title}`,
            subtitle: redactSecrets((r.problem || "").slice(0, 180)),
            category: "facet",
            status: "active",
            estTokens: estTokensFromText(`${r.problem} ${r.mitigation}`),
          });
        }
      } catch {
      }
    }

    if (db && (category === "all" || category === "deep-case")) {
      try {
        const rows = db.prepare(`SELECT case_num, title, content FROM deep_cases ORDER BY case_num`).all();
        for (const r of rows) {
          if (ql && !`${r.title} ${r.content}`.toLowerCase().includes(ql)) continue;
          items.push({
            id: `case:${r.case_num}`,
            type: "flaw",
            name: `Case #${r.case_num}`,
            title: r.title,
            subtitle: redactSecrets((r.content || "").slice(0, 180)),
            category: "deep-case",
            status: "active",
            estTokens: estTokensFromText(r.content),
          });
        }
      } catch {
      }
    }

    if (db && (category === "all" || category === "cascade")) {
      try {
        const rows = db.prepare(`SELECT chain_id, name, root_trigger, prevention_layer FROM cascading_chains ORDER BY chain_id`).all();
        for (const r of rows) {
          if (ql && !`${r.name} ${r.root_trigger}`.toLowerCase().includes(ql)) continue;
          items.push({
            id: `chain:${r.chain_id}`,
            type: "flaw",
            name: r.name,
            title: r.name,
            subtitle: redactSecrets((r.root_trigger || "").slice(0, 180)),
            category: "cascade",
            status: "active",
            estTokens: estTokensFromText(`${r.root_trigger} ${r.prevention_layer}`),
          });
        }
      } catch {
      }
    }

    if (category === "all" || category === "rule-file") {
      for (const r of flawRules) {
        if (ql && !`${r.name} ${r.displayTitle || ""} ${r.title || ""} ${r.subtitle || ""}`.toLowerCase().includes(ql)) {
          continue;
        }
        items.push({
          id: r.id,
          type: "rule",
          name: r.name,
          displayTitle: r.displayTitle,
          title: r.title,
          subtitle: r.subtitle || r.title,
          category: "rule-file",
          status: r.status,
          estTokens: r.estTokens,
          path: r.path,
        });
      }
    }

    const filtered = status === "all" ? items : items.filter((item) => item.status === status);

    return {
      tab: "flaws",
      total: items.length,
      filtered: filtered.length,
      categories: ["facet", "deep-case", "cascade", "rule-file"],
      items: filtered.slice(offset, offset + limit),
      summary: { total: items.length },
    };
  } finally {
    try { db?.close(); } catch { }
  }
}

export function listKnowledgeItems({
  tab = "skills",
  q = "",
  category = "all",
  status = "all",
  limit = 60,
  offset = 0,
  env = process.env,
} = {}) {
  const safeLimit =
    limit === "all" || limit === Infinity
      ? Number.MAX_SAFE_INTEGER
      : Math.min(Math.max(Number(limit) || 60, 1), 10000);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const effCategory = category && String(category).trim() ? String(category).trim() : "all";
  const effStatus = status && String(status).trim() ? String(status).trim() : "all";
  const cat = getIndexedCatalog(env);

  if (tab === "memory") {
    return listMemoryItems(cat.paths, { q, category: effCategory, status: effStatus, limit: safeLimit, offset: safeOffset });
  }
  if (tab === "prompts") {
    return listPromptItems(cat.paths, { q, category: effCategory, status: effStatus, limit: safeLimit, offset: safeOffset });
  }
  if (tab === "flaws") {
    const flawRules = cat.rules.filter((r) => r.category === "flaws");
    return listFlawItems(cat.paths, { q, category: effCategory, status: effStatus, limit: safeLimit, offset: safeOffset }, flawRules);
  }
  if (tab === "favorites") {
    const favs = getFavoritesDualScope("", env);
    const ql = q.toLowerCase();
    const filtered = favs.merged.filter((f) => {
      if (effCategory !== "all" && f.category !== effCategory) return false;
      if (effStatus !== "all" && f.status !== effStatus) return false;
      if (ql && !`${f.category} ${f.key} ${f.value}`.toLowerCase().includes(ql)) return false;
      return true;
    });
    return {
      tab: "favorites",
      total: favs.merged.length,
      filtered: filtered.length,
      categories: Array.from(new Set(favs.merged.map((f) => f.category))),
      items: filtered.slice(safeOffset, safeOffset + safeLimit),
      summary: { directivesCount: favs.directives.length },
    };
  }

  const sourceMap = {
    skills: cat.skills,
    agents: cat.agents,
    workflows: cat.workflows,
    rules: cat.rules,
    plugins: cat.plugins,
    templates: cat.templates,
    all: [
      ...cat.skills,
      ...cat.agents,
      ...cat.workflows,
      ...cat.rules,
      ...cat.plugins,
      ...cat.templates,
    ],
  };

  const list = sourceMap[tab] || [];
  const categories = Array.from(new Set(list.map((i) => i.category))).sort();
  const ql = q.trim().toLowerCase();

  const filtered = list.filter((item) => {
    if (effCategory !== "all" && item.category !== effCategory) return false;
    if (effStatus !== "all" && item.status !== effStatus) return false;
    if (ql) {
      const hay = `${item.name} ${item.title || ""} ${item.category}`.toLowerCase();
      if (!hay.includes(ql)) return false;
    }
    return true;
  });

  return {
    tab,
    total: list.length,
    filtered: filtered.length,
    categories,
    items: filtered.slice(safeOffset, safeOffset + safeLimit),
    summary: { totalTokens: filtered.reduce((acc, i) => acc + (i.estTokens || 0), 0) },
  };
}

function assertAllowedPath(filePath, paths) {
  const real = fs.realpathSync(filePath);
  const allowedRoots = [paths.geminiRoot, paths.claudeRoot, paths.hermesRoot, paths.routerDataDir]
    .filter(Boolean)
    .map((r) => {
      try {
        return fs.realpathSync(r);
      } catch {
        return path.resolve(r);
      }
    });
  const ok = allowedRoots.some((root) => real === root || real.startsWith(`${root}${path.sep}`));
  if (!ok) {
    throw makeHttpError(403, "Path traversal blocked");
  }
  return real;
}

function paginateAssetText(fullText, offset = 0, maxChars = 8192) {
  const safeText = String(fullText || "");
  const totalChars = safeText.length;
  const clampedOffset = Math.min(Math.max(0, Math.trunc(Number(offset) || 0)), totalChars);
  const rawMax = maxChars === undefined || maxChars === null ? 8192 : Number(maxChars);
  const safeMaxChars = Math.min(Math.max(1, Math.trunc(Number.isFinite(rawMax) ? rawMax : 8192)), MAX_ASSET_CHARS);
  const content = safeText.slice(clampedOffset, clampedOffset + safeMaxChars);
  const endOffset = clampedOffset + content.length;
  const truncated = endOffset < totalChars;
  return {
    content,
    offset: clampedOffset,
    maxChars: safeMaxChars,
    totalChars,
    truncated,
    nextOffset: truncated ? endOffset : null,
  };
}

function readAssetContentInternal(type, id, { offset = 0, maxChars = 8192 } = {}, env = process.env) {
  const cat = getIndexedCatalog(env);
  const paths = cat.paths;

  if (type === "memory") {
    const db = openReadOnlyDb(paths.antigravityDbPath);
    if (!db) return null;
    try {
      const [prefix, rawNum] = String(id).split(":");
      const numId = Number(rawNum);
      if (prefix === "obs" && Number.isFinite(numId)) {
        const row = db.prepare(`SELECT * FROM observations WHERE id = ?`).get(numId);
        if (!row) return null;
        const text = redactSecrets(`${row.title || ""}\n\n${row.narrative || ""}\n\n${row.facts || ""}`);
        return {
          type,
          id,
          name: row.title || id,
          path: paths.antigravityDbPath,
          sizeBytes: Buffer.byteLength(text, "utf8"),
          estTokens: estTokensFromText(text),
          ...paginateAssetText(text, offset, maxChars),
          meta: { projectId: row.project_id, kind: row.kind, createdAt: row.created_at },
        };
      }
      if (prefix === "kb" && Number.isFinite(numId)) {
        const row = db.prepare(`SELECT * FROM knowledge_base WHERE id = ?`).get(numId);
        if (!row) return null;
        const text = redactSecrets(`${row.name}\n\n${row.description || ""}\n\n${row.content || ""}`);
        return {
          type,
          id,
          name: row.name,
          path: paths.antigravityDbPath,
          sizeBytes: Buffer.byteLength(text, "utf8"),
          estTokens: estTokensFromText(text),
          ...paginateAssetText(text, offset, maxChars),
          meta: { type: row.type, createdAt: row.created_at },
        };
      }
      if (prefix === "sum" && Number.isFinite(numId)) {
        const row = db.prepare(`SELECT * FROM session_summaries WHERE id = ?`).get(numId);
        if (!row) return null;
        const text = redactSecrets(
          `Request: ${row.request || ""}\nLearned: ${row.learned || ""}\nCompleted: ${row.completed || ""}\nNext: ${row.next_steps || ""}`
        );
        return {
          type,
          id,
          name: (row.request || id).slice(0, 80),
          path: paths.antigravityDbPath,
          sizeBytes: Buffer.byteLength(text, "utf8"),
          estTokens: estTokensFromText(text),
          ...paginateAssetText(text, offset, maxChars),
          meta: { projectId: row.project_id, createdAt: row.created_at },
        };
      }
      if (prefix === "proj" && Number.isFinite(numId)) {
        const row = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(numId);
        if (!row) return null;
        const obsRows = db
          .prepare(`SELECT id, title, kind, created_at FROM observations WHERE project_id = ? ORDER BY id DESC LIMIT 10`)
          .all(numId);
        const obsLines = obsRows.map((o) => `- [#${o.id}] ${o.title || "(untitled)"} (${o.kind || "obs"})`);
        const text = redactSecrets(
          `Project: ${row.name}\nRoot: ${row.root_path || row.path || ""}\n\nRecent Observations (${obsLines.length}):\n${obsLines.join("\n")}`
        );
        return {
          type,
          id,
          name: row.name,
          title: row.name,
          path: paths.antigravityDbPath,
          sizeBytes: Buffer.byteLength(text, "utf8"),
          estTokens: estTokensFromText(text),
          ...paginateAssetText(text, offset, maxChars),
          meta: { category: "project", rootPath: row.root_path || row.path || "" },
        };
      }
    } finally {
      try { db.close(); } catch { }
    }
    return null;
  }

  if (type === "prompt") {
    const db = openReadOnlyDb(paths.promptHubDbPath);
    if (!db) return null;
    try {
      const row = db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(String(id));
      if (!row) return null;
      const text = redactSecrets(row.prompt || "");
      return {
        type,
        id: String(row.id),
        name: row.act || String(row.id),
        path: paths.promptHubDbPath,
        sizeBytes: Buffer.byteLength(text, "utf8"),
        estTokens: estTokensFromText(text),
        ...paginateAssetText(text, offset, maxChars),
        meta: { category: row.category, tags: row.tags, contributor: row.contributor },
      };
    } finally {
      try { db.close(); } catch { }
    }
  }

  if (type === "flaw") {
    if (String(id).startsWith("flaws/")) {
      const ruleItem = cat.rules.find((r) => r.id === id) || cat.rules.find((r) => r.name === id);
      if (!ruleItem) return null;
      const realFile = assertAllowedPath(ruleItem.entryPath || ruleItem.path, paths);
      const stat = fs.statSync(realFile);
      if (!stat.isFile()) return null;
      const raw = fs.readFileSync(realFile, "utf8");
      const safeText = redactSecrets(raw);
      return {
        type: "flaw",
        id: ruleItem.id,
        name: ruleItem.name,
        path: realFile,
        sizeBytes: stat.size,
        estTokens: estTokensFromBytes(stat.size),
        ...paginateAssetText(safeText, offset, maxChars),
        meta: ruleItem,
      };
    }
    const db = openReadOnlyDb(paths.aiFlawsDbPath);
    if (!db) return null;
    try {
      const [prefix, rawNum] = String(id).split(":");
      const numId = Number(rawNum);
      if (prefix === "facet" && Number.isFinite(numId)) {
        const row = db.prepare(`SELECT * FROM facets WHERE id = ?`).get(numId);
        if (!row) return null;
        const text = redactSecrets(
          `[${row.code}] ${row.domain_title}\n\nProblem:\n${row.problem}\n\nScenario:\n${row.scenario}\n\nMechanism:\n${row.mechanism}\n\nMitigation:\n${row.mitigation}`
        );
        return {
          type,
          id,
          name: row.code,
          path: paths.aiFlawsDbPath,
          sizeBytes: Buffer.byteLength(text, "utf8"),
          estTokens: estTokensFromText(text),
          ...paginateAssetText(text, offset, maxChars),
          meta: { domainNum: row.domain_num, domainTitle: row.domain_title },
        };
      }
      if (prefix === "case" && Number.isFinite(numId)) {
        const row = db.prepare(`SELECT * FROM deep_cases WHERE case_num = ?`).get(numId);
        if (!row) return null;
        const text = redactSecrets(row.content || "");
        return {
          type,
          id,
          name: row.title,
          path: paths.aiFlawsDbPath,
          sizeBytes: Buffer.byteLength(text, "utf8"),
          estTokens: estTokensFromText(text),
          ...paginateAssetText(text, offset, maxChars),
          meta: { sectionNum: row.section_num },
        };
      }
      if (prefix === "chain" && Number.isFinite(numId)) {
        const row = db.prepare(`SELECT * FROM cascading_chains WHERE chain_id = ?`).get(numId);
        if (!row) return null;
        const text = redactSecrets(
          `${row.name}\n\nRoot Trigger: ${row.root_trigger}\nCascade Path: ${row.cascade_path}\nPrevention: ${row.prevention_layer}`
        );
        return {
          type,
          id,
          name: row.name,
          path: paths.aiFlawsDbPath,
          sizeBytes: Buffer.byteLength(text, "utf8"),
          estTokens: estTokensFromText(text),
          ...paginateAssetText(text, offset, maxChars),
          meta: {},
        };
      }
    } finally {
      try { db.close(); } catch { }
    }
    return null;
  }

  const mapByType = {
    skill: cat.skills,
    agent: cat.agents,
    workflow: cat.workflows,
    rule: cat.rules,
    template: cat.templates,
    plugin: cat.plugins,
  };
  const collection = mapByType[type] || [];
  const item = collection.find((i) => i.id === id) || collection.find((i) => i.name === id);
  if (!item) return null;

  let targetFile = item.entryPath || item.path;
  if (type === "plugin") {
    const pluginJson = path.join(item.path, "plugin.json");
    const claudePluginJson = path.join(item.path, ".claude-plugin", "plugin.json");
    const readme = path.join(item.path, "README.md");
    const rulesAgents = path.join(item.path, "rules", "AGENTS.md");
    targetFile = [pluginJson, claudePluginJson, readme, rulesAgents].find((f) => fs.existsSync(f)) || "";
    if (!targetFile) {
      const text = JSON.stringify(item.counts, null, 2);
      return {
        type,
        id: item.id,
        name: item.name,
        path: item.path,
        sizeBytes: item.sizeBytes,
        estTokens: item.estTokens,
        ...paginateAssetText(text, offset, maxChars),
        meta: item,
      };
    }
  }

  const realFile = assertAllowedPath(targetFile, paths);
  const stat = fs.statSync(realFile);
  if (!stat.isFile()) return null;
  const raw = fs.readFileSync(realFile, "utf8");
  const safeText = redactSecrets(raw);

  return {
    type,
    id: item.id,
    name: item.name,
    path: realFile,
    sizeBytes: stat.size,
    estTokens: estTokensFromBytes(stat.size),
    ...paginateAssetText(safeText, offset, maxChars),
    meta: item,
  };
}

export function readAssetContent(type, id, optionsOrEnv = {}, maybeEnv) {
  let options = {};
  let env = process.env;
  if (maybeEnv !== undefined) {
    options = optionsOrEnv && typeof optionsOrEnv === "object" ? optionsOrEnv : {};
    env = maybeEnv;
  } else if (
    optionsOrEnv &&
    typeof optionsOrEnv === "object" &&
    ("offset" in optionsOrEnv || "maxChars" in optionsOrEnv)
  ) {
    options = optionsOrEnv;
  } else if (
    optionsOrEnv &&
    typeof optionsOrEnv === "object" &&
    Object.keys(optionsOrEnv).length > 0
  ) {
    env = optionsOrEnv;
  }
  const result = readAssetContentInternal(type, id, options, env);
  if (result) {
    if (type === "skill" || type === "rule") {
      try {
        recordAssetUsage(result.id || id, "read", env);
      } catch { }
    }
    emitMeshSignal("inspect", { assetType: type, assetId: String(id).slice(0, 80) });
  }
  return result;
}

export function toggleAssetPin(type, id, pinned, env = process.env) {
  const cat = getIndexedCatalog(env);
  const paths = cat.paths;

  if (type === "skill") {
    const item = cat.skills.find((s) => s.id === id || s.name === id);
    if (!item) {
      throw makeHttpError(404, `Skill "${id}" not found`);
    }
    const activeDir = path.join(paths.claudeRoot, "skills_active");
    const parkedDir = path.join(paths.routerDataDir, "parked-harness", "skills_active");
    const linkPath = path.join(activeDir, item.id);
    const parkedPath = path.join(parkedDir, item.id);

    fs.mkdirSync(activeDir, { recursive: true });
    if (pinned) {
      if (!fs.existsSync(linkPath)) {
        if (fs.existsSync(parkedPath)) {
          fs.renameSync(parkedPath, linkPath);
        } else {
          fs.symlinkSync(item.path, linkPath);
        }
      }
    } else if (fs.existsSync(linkPath)) {
      const st = fs.lstatSync(linkPath);
      if (st.isSymbolicLink()) {
        fs.unlinkSync(linkPath);
      } else {
        fs.mkdirSync(parkedDir, { recursive: true });
        fs.renameSync(linkPath, parkedPath);
      }
    }
    invalidateCache();
    emitMeshSignal("vault-mutate", { kind: "skill", id: item.id, pinned: Boolean(pinned) });
    return { ...item, pinned: Boolean(pinned), status: pinned ? "active" : "pooled" };
  }

  if (type === "agent") {
    const item = cat.agents.find((a) => a.id === id || a.name === id);
    if (!item) {
      throw makeHttpError(404, `Agent "${id}" not found`);
    }
    const activeDir = path.join(paths.claudeRoot, "agents_active");
    const parkedDir = path.join(paths.routerDataDir, "parked-harness", "agents_active");
    const fileName = item.name.endsWith(".md") ? item.name : `${item.id}.md`;
    const linkPath = path.join(activeDir, fileName);
    const parkedPath = path.join(parkedDir, fileName);
    fs.mkdirSync(activeDir, { recursive: true });
    if (pinned) {
      if (!fs.existsSync(linkPath)) {
        if (fs.existsSync(parkedPath)) {
          fs.renameSync(parkedPath, linkPath);
        } else {
          fs.symlinkSync(item.path, linkPath);
        }
      }
    } else if (fs.existsSync(linkPath)) {
      const st = fs.lstatSync(linkPath);
      if (st.isSymbolicLink()) {
        fs.unlinkSync(linkPath);
      } else {
        fs.mkdirSync(parkedDir, { recursive: true });
        fs.renameSync(linkPath, parkedPath);
      }
    }
    invalidateCache();
    emitMeshSignal("vault-mutate", { kind: "agent", id: item.id, pinned: Boolean(pinned) });
    return { ...item, pinned: Boolean(pinned), status: pinned ? "active" : "pooled" };
  }

  throw makeHttpError(400, `Unsupported pin type "${type}"`);
}

export function toggleClaudePlugin(pluginId, enabled, env = process.env) {
  const paths = resolveHarnessPaths(env);
  const settings = readJsonSafe(paths.claudeSettingsPath, {});
  const next = {
    ...settings,
    enabledPlugins: {
      ...(settings.enabledPlugins || {}),
      [pluginId]: Boolean(enabled),
    },
  };
  let mode = 0o600;
  try {
    mode = fs.statSync(paths.claudeSettingsPath).mode & 0o777;
  } catch {
  }
  writeJsonAtomic(paths.claudeSettingsPath, next, mode);
  invalidateCache();
  emitMeshSignal("vault-mutate", { kind: "plugin", id: pluginId, enabled: Boolean(enabled) });
  return { pluginId, enabled: Boolean(enabled) };
}

export function setQuarantine(kind, itemId, quarantined, env = process.env) {
  if (kind !== "memory" && kind !== "prompt") {
    throw makeHttpError(400, `Invalid quarantine kind "${kind}"`);
  }
  const paths = resolveHarnessPaths(env);
  const qData = loadQuarantine(paths);
  const idStr = String(itemId);
  if (quarantined) {
    qData[kind].add(idStr);
  } else {
    qData[kind].delete(idStr);
  }
  writeJsonAtomic(
    paths.quarantinePath,
    {
      memory: Array.from(qData.memory),
      prompt: Array.from(qData.prompt),
      updatedAt: new Date().toISOString(),
    },
    0o600
  );
  emitMeshSignal("vault-mutate", {
    kind: "quarantine",
    target: kind,
    id: idStr,
    quarantined: Boolean(quarantined),
  });
  return { kind, itemId: idStr, quarantined: Boolean(quarantined) };
}

function parseFavoritesMarkdown(filePath, scope) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const entries = [];
  let section = "general";
  let subCategory = "";
  let inDirectivesSection = false;
  try {
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmedLine = line.trim();
      const h2 = trimmedLine.match(/^##\s+(.+)$/);
      if (h2) {
        const lowerH2 = h2[1].trim().toLowerCase();
        inDirectivesSection =
          lowerH2.includes("directives log") ||
          lowerH2.includes("5.") ||
          lowerH2.includes("4. verbatim user directives") ||
          (scope === "project" && lowerH2.includes("inherited global favorites"));
        section = lowerH2.replace(/[^a-z0-9_-]+/g, "_");
        subCategory = "";
        continue;
      }
      const h3 = trimmedLine.match(/^###+\s+(.+)$/);
      if (h3) {
        subCategory = h3[1].trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_");
        continue;
      }
      if (inDirectivesSection) continue;
      if (/^(?:_No entries|-\s+None recorded|-\s+No project-specific)/i.test(trimmedLine)) continue;
      if (
        /^-\s+\[\d{4}-\d{2}-\d{2}\]\s+\[(?:MUST|PREFER|AVOID|NOTE)\]/i.test(trimmedLine) ||
        /^-\s+\[(?:MUST|PREFER|AVOID|NOTE)\]/i.test(trimmedLine)
      ) {
        continue;
      }
      const bracketKv = trimmedLine.match(/^-\s+\[([^/\]]+)\/([^\]]+)\]:\s*(.+)$/);
      if (bracketKv) {
        entries.push({
          scope,
          category: bracketKv[1].trim().toLowerCase(),
          key: bracketKv[2].trim().toLowerCase(),
          value: redactSecrets(bracketKv[3].trim()),
          source: path.basename(filePath),
        });
        continue;
      }
      const kv =
        trimmedLine.match(/^-\s+\*\*([^*]+)\*\*:\s*(.+)$/) ||
        trimmedLine.match(/^-\s+([^:\[\]]+):\s*(.+)$/);
      if (kv) {
        if (section === "1_project_context_detected_stack") continue;
        entries.push({
          scope,
          category: subCategory || section,
          key: kv[1].trim().toLowerCase(),
          value: redactSecrets(kv[2].trim()),
          source: path.basename(filePath),
        });
      }
    }
  } catch {
  }
  return entries;
}

const FAVORITE_NEGATED_META_RE =
  /\b(?:don['’]?t|do\s+not|dont|never|skip)\s+(?:save|record|remember|store)\b|(?:không|ko|k|đừng|chớ)(?:\s+cần)?\s+(?:lưu|ghi\s+nhớ|nhớ)\b/i;

const FAVORITE_QUESTION_RE = /(?:\?\s*$|\b(?:phải\s+không|đúng\s+không)\s*$)/i;

const FAVORITE_CONVERSATIONAL_GUARD_RE =
  /từ\s+(?:giờ|nay)\s+(?:mình|tôi|chúng\s+ta)\s+(?:bắt\s+đầu|sẽ\s+làm|chuyển\s+sang)/i;

const FAVORITE_INTENT_RE =
  /(?:tôi\s+thích|mình\s+thích|rất\s+thích|thích\s+nhất|cực\s+thích|toi\s+thich|minh\s+thich|rat\s+thich|thich\s+nhat|sở\s+thích|so\s+thich|tôi\s+ghét|mình\s+ghét|ghét\s+nhất|cực\s+ghét|chúa\s+ghét|rất\s+ghét|toi\s+ghet|minh\s+ghet|ghet\s+nhat|cuc\s+ghet|rat\s+ghet|không\s+thích|ko\s+thích|k\s+thích|chẳng\s+thích|khong\s+thich|dị\s+ứng\s+với|ngứa\s+mắt|ghi\s+nhớ|hãy\s+nhớ|nhớ\s+là|từ\s+giờ|từ\s+nay|luôn\s+dùng|mặc\s+định\s+dùng|luôn\s+chạy|luôn\s+kiểm\s+tra|bắt\s+buộc\s+dùng|ưu\s+tiên\s+dùng|luon\s+dung|uu\s+tien\s+dung|bat\s+buoc\s+dung|mac\s+dinh\s+dung|đừng\s+bao\s+giờ|cấm\s+tuyệt\s+đối|cấm\s+dùng|không\s+bao\s+giờ\s+dùng|tuyệt\s+đối\s+không|cam\s+dung|cam\s+tuyet\s+doi|dung\s+bao\s+gio|khong\s+bao\s+gio\s+dung|lưu\s+vào\s+favorite|lưu\s+vào\s+sở\s+thích|\bi\s+prefer\b|\bmy\s+preference\b|\bi\s+hate\b|\bi\s+dislike\b|\balways\s+remember\b|\bremember\s+that\s+i\b|\bfrom\s+now\s+on\b|\bsave\s+to\s+favorites?\b|\balways\s+use\b|\bnever\s+use\b|\bdo\s+not\s+use\b|\bdon['’]?t\s+use\b|\bstop\s+using\b)/i;

function detectFavoriteIntentPrompt(rawPrompt) {
  if (!rawPrompt || typeof rawPrompt !== "string") return false;
  const stripped = rawPrompt
    .replace(/<untrusted_content[\s\S]*?<\/untrusted_content\s*>/gi, " ")
    .replace(/<untrusted_content\b[^>]*>[\s\S]*/gi, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .trim();
  if (!stripped || stripped.length > 4000) return false;
  const clauses = stripped
    .split(/[\r\n]+|(?<=[.!?;])\s+/)
    .map((c) => c.replace(/^\s*[-*]\s+/, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (clauses.length === 0) return false;
  return clauses.some(
    (clause) =>
      !FAVORITE_NEGATED_META_RE.test(clause) &&
      !FAVORITE_QUESTION_RE.test(clause) &&
      !FAVORITE_CONVERSATIONAL_GUARD_RE.test(clause) &&
      FAVORITE_INTENT_RE.test(clause)
  );
}

function captureFavoritesViaCli(rawPrompt, cwd, paths, env = process.env) {
  if (env.FAVORITES_AUTO_CAPTURE === "0") return null;
  const realHomeDb = path.join(os.homedir(), ".gemini", "memory", "vault", "antigravity.db");
  if (
    (process.env.VITEST || env.NODE_ENV === "test") &&
    env.FAVORITES_ALLOW_TEST_CAPTURE !== "1" &&
    path.resolve(paths.antigravityDbPath) === path.resolve(realHomeDb)
  ) {
    return null;
  }
  const scriptPath = fs.existsSync(path.join(paths.geminiRoot, "scripts", "favorites_manager.py"))
    ? path.join(paths.geminiRoot, "scripts", "favorites_manager.py")
    : path.join(os.homedir(), ".gemini", "scripts", "favorites_manager.py");
  if (!fs.existsSync(scriptPath)) return null;
  let targetDir = paths.homeDir;
  if (cwd) {
    try {
      const resolved = resolveSafeProjectDir(cwd, paths);
      if (resolved && fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        targetDir = resolved;
      }
    } catch {
    }
  }
  try {
    const stdout = execFileSync(
      "python3",
      ["-I", scriptPath, "capture", "--project-dir", targetDir, "--json"],
      {
        input: String(rawPrompt),
        encoding: "utf8",
        timeout: 1500,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...env,
          HOME: paths.homeDir,
          GEMINI_SYSTEM_ROOT: paths.geminiRoot,
          ANTIGRAVITY_DB_PATH: env.ANTIGRAVITY_DB_PATH || paths.antigravityDbPath,
          FAVORITES_GLOBAL_PATH: env.FAVORITES_GLOBAL_PATH || path.join(paths.geminiRoot, "FAVORITES.md"),
        },
      }
    );
    const parsed = JSON.parse(String(stdout || "").trim() || "null");
    if (parsed?.captured) {
      catalogCacheAt = 0;
    }
    return parsed;
  } catch (err) {
    const errOut = typeof err?.stdout === "string" ? err.stdout.trim() : "";
    if (errOut) {
      try {
        const parsed = JSON.parse(errOut);
        if (parsed?.captured) {
          catalogCacheAt = 0;
        }
        return parsed;
      } catch {
      }
    }
    return null;
  }
}

function resolveSafeProjectDir(projectDir, paths) {
  if (!projectDir) return "";
  let homeReal;
  try {
    homeReal = fs.realpathSync(paths.homeDir);
  } catch {
    homeReal = path.resolve(paths.homeDir);
  }
  const abs = path.resolve(String(projectDir));
  let checkPath = abs;
  while (!fs.existsSync(checkPath)) {
    const parent = path.dirname(checkPath);
    if (parent === checkPath) break;
    checkPath = parent;
  }
  let realBase;
  try {
    realBase = fs.realpathSync(checkPath);
  } catch {
    realBase = checkPath;
  }
  const rel = path.relative(checkPath, abs);
  const effective = rel ? path.resolve(realBase, rel) : realBase;
  if (effective !== homeReal && !effective.startsWith(`${homeReal}${path.sep}`)) {
    throw makeHttpError(403, "Project directory outside home directory");
  }
  return effective;
}

function assertSafeFavoritesFile(filePath, paths) {
  let homeReal;
  try {
    homeReal = fs.realpathSync(paths.homeDir);
  } catch {
    homeReal = path.resolve(paths.homeDir);
  }
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw makeHttpError(403, "Invalid FAVORITES.md path");
  }
  if (lst.isSymbolicLink()) {
    let realFile;
    try {
      realFile = fs.realpathSync(filePath);
    } catch {
      throw makeHttpError(403, "Symlink target unresolvable");
    }
    if (realFile !== homeReal && !realFile.startsWith(`${homeReal}${path.sep}`)) {
      throw makeHttpError(403, "Symlink target outside home directory");
    }
  }
}

export function getFavoritesDualScope(projectDir = "", env = process.env) {
  const paths = resolveHarnessPaths(env);
  const safeProjectDir = projectDir ? resolveSafeProjectDir(projectDir, paths) : "";
  const projectFavFile = safeProjectDir ? path.join(safeProjectDir, "FAVORITES.md") : "";
  if (projectFavFile) {
    assertSafeFavoritesFile(projectFavFile, paths);
  }
  const globalMd = parseFavoritesMarkdown(path.join(paths.geminiRoot, "FAVORITES.md"), "global");
  const projectMd = projectFavFile
    ? parseFavoritesMarkdown(projectFavFile, "project")
    : [];

  const db = openReadOnlyDb(paths.antigravityDbPath);
  const dbPrefs = [];
  const directives = [];
  if (db) {
    try {
      const prefRows = safeProjectDir
        ? db
          .prepare(
            `SELECT pf.scope, pf.category, pf.key, pf.value, pf.source
               FROM preferences pf
               LEFT JOIN projects pr ON pr.id = pf.project_id
               WHERE pf.scope = 'global' OR pr.root_path = ?
               ORDER BY pf.id DESC LIMIT 200`
          )
          .all(safeProjectDir)
        : db
          .prepare(
            `SELECT scope, category, key, value, source
               FROM preferences
               WHERE scope = 'global'
               ORDER BY id DESC LIMIT 200`
          )
          .all();
      for (const r of prefRows) {
        dbPrefs.push({
          scope: r.scope,
          category: r.category,
          key: r.key,
          value: redactSecrets(r.value),
          source: r.source || "sqlite",
        });
      }
      const dirRows = safeProjectDir
        ? db
          .prepare(
            `SELECT ud.scope, ud.category, ud.polarity, ud.directive_text, ud.mention_count
               FROM user_directives ud
               LEFT JOIN projects pr ON pr.id = ud.project_id
               WHERE ud.scope = 'global' OR pr.root_path = ?
               ORDER BY ud.id DESC LIMIT 100`
          )
          .all(safeProjectDir)
        : db
          .prepare(
            `SELECT scope, category, polarity, directive_text, mention_count
               FROM user_directives
               WHERE scope = 'global'
               ORDER BY id DESC LIMIT 100`
          )
          .all();
      for (const r of dirRows) {
        directives.push({
          scope: r.scope,
          category: r.category,
          polarity: r.polarity,
          text: redactSecrets(r.directive_text),
          mentionCount: r.mention_count,
        });
      }
    } catch {
    } finally {
      try { db.close(); } catch { }
    }
  }

  const mergedMap = new Map();
  for (const item of [...globalMd, ...dbPrefs.filter((p) => p.scope === "global"), ...projectMd, ...dbPrefs.filter((p) => p.scope === "project")]) {
    mergedMap.set(`${item.category}:${item.key}`, {
      id: `${item.category}:${item.key}`,
      ...item,
      name: item.key,
      title: `${item.category}.${item.key} = ${item.value}`,
      status: item.scope,
      estTokens: estTokensFromText(`${item.key}: ${item.value}`),
    });
  }

  return {
    globalCount: globalMd.length,
    projectCount: projectMd.length,
    merged: Array.from(mergedMap.values()),
    directives,
  };
}

function syncFavoriteToDb(dbPath, { scope, category, key, value }) {
  if (!dbPath || !fs.existsSync(dbPath)) return;
  let db;
  try {
    const { DatabaseSync } = require("node:sqlite");
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA wal_autocheckpoint = 1000;");
    const cols = db.prepare("PRAGMA table_info(preferences)").all().map((c) => c.name);
    if (cols.length === 0) return;
    const colSet = new Set(cols);
    const nowSec = Math.floor(Date.now() / 1000);
    const setClauses = ["value = ?", "source = ?"];
    const setValues = [value, "hub"];
    if (colSet.has("updated_at")) {
      setClauses.push("updated_at = ?");
      setValues.push(nowSec);
    }
    if (colSet.has("last_validated")) {
      setClauses.push("last_validated = ?");
      setValues.push(nowSec);
    }
    const updateRes = db
      .prepare(
        `UPDATE preferences SET ${setClauses.join(", ")} WHERE scope = ? AND lower(category) = ? AND lower(key) = ?`
      )
      .run(...setValues, scope, category, key);
    if (Number(updateRes?.changes || 0) === 0) {
      const insertCols = ["scope", "category", "key", "value", "source"];
      const insertVals = [scope, category, key, value, "hub"];
      if (colSet.has("last_validated")) {
        insertCols.push("last_validated");
        insertVals.push(nowSec);
      }
      if (colSet.has("created_at")) {
        insertCols.push("created_at");
        insertVals.push(nowSec);
      }
      if (colSet.has("updated_at")) {
        insertCols.push("updated_at");
        insertVals.push(nowSec);
      }
      const placeholders = insertCols.map(() => "?").join(", ");
      db.prepare(`INSERT INTO preferences (${insertCols.join(", ")}) VALUES (${placeholders})`).run(...insertVals);
    }
  } catch {
  } finally {
    try {
      db?.close();
    } catch { }
  }
}

export function upsertFavorite({ scope = "global", category = "general", key, value, projectDir = "" }, env = process.env) {
  if (!key || !value) {
    throw makeHttpError(400, "Both key and value are required");
  }
  if (containsSecret(key) || containsSecret(value)) {
    throw makeHttpError(422, "Secret detected in favorite entry; rejected");
  }

  const paths = resolveHarnessPaths(env);
  const safeProjectDir = scope === "project" && projectDir ? resolveSafeProjectDir(projectDir, paths) : "";
  const normCat = String(category).trim().toLowerCase() || "general";
  const normKey = String(key).trim().toLowerCase();
  const normVal = String(value).trim();

  const targetFiles =
    scope === "project" && safeProjectDir
      ? [{ filePath: path.join(safeProjectDir, "FAVORITES.md"), defaultHeader: "# User Favorites\n\n" }]
      : [
        { filePath: path.join(paths.geminiRoot, "FAVORITES.md"), defaultHeader: "# User Favorites\n\n" },
        { filePath: path.join(paths.claudeRoot, "FAVORITES.md"), defaultHeader: "# User Favorites\n\n" },
        { filePath: path.join(paths.geminiRoot, "USER_PREFERENCES.md"), defaultHeader: "# User Preferences\n\n" },
        { filePath: path.join(paths.claudeRoot, "USER_PREFERENCES.md"), defaultHeader: "# User Preferences\n\n" },
      ];

  for (const { filePath, defaultHeader } of targetFiles) {
    assertSafeFavoritesFile(filePath, paths);
    let content = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : defaultHeader;
    const sectionHeader = `## ${normCat}`;
    const entryLine = `- **${normKey}**: ${normVal}`;
    const keyRe = new RegExp(`^-\\s+(?:\\*\\*)?${normKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\*\\*)?:.*$`, "mi");

    if (keyRe.test(content)) {
      content = content.replace(keyRe, entryLine);
    } else if (content.includes(sectionHeader)) {
      content = content.replace(sectionHeader, `${sectionHeader}\n${entryLine}`);
    } else {
      content = `${content.trimEnd()}\n\n${sectionHeader}\n${entryLine}\n`;
    }

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, { mode: 0o600 });
  }

  syncFavoriteToDb(paths.antigravityDbPath, {
    scope: scope === "project" ? "project" : "global",
    category: normCat,
    key: normKey,
    value: normVal,
  });

  invalidateCache();
  emitMeshSignal("vault-mutate", {
    kind: "favorite",
    scope,
    category: normCat,
    key: normKey,
  });
  return { scope, category: normCat, key: normKey, value: normVal };
}

function detectDomains(prompt, cwd) {
  const scores = { hardware: 0, code: 0, research: 0, web: 0, eco: 0 };
  for (const [domain, re] of Object.entries(DOMAIN_KEYWORDS)) {
    re.lastIndex = 0;
    if (re.test(prompt)) scores[domain] += 2;
  }
  if (cwd && fs.existsSync(cwd)) {
    try {
      const entries = fs.readdirSync(cwd).slice(0, 80);
      for (const name of entries) {
        if (/\.(kicad_pro|kicad_pcb|kicad_sch|v|sv|vhd)$/i.test(name)) scores.hardware += 2;
        if (name === "package.json" || name === "pyproject.toml" || name === "Cargo.toml" || name === "go.mod") {
          scores.code += 1;
        }
        if (/\.(bib|tex)$/i.test(name)) scores.research += 2;
      }
    } catch {
    }
  }
  const active = Object.entries(scores)
    .filter(([, s]) => s > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([d]) => d);
  return { domains: active, scores };
}

function getOrCreateSessionSeen(sessionId) {
  if (!sessionSeenMap.has(sessionId)) {
    if (sessionSeenMap.size >= MAX_SESSIONS) {
      const oldestKey = sessionSeenMap.keys().next().value;
      sessionSeenMap.delete(oldestKey);
    }
    sessionSeenMap.set(sessionId, new Set());
  }
  return sessionSeenMap.get(sessionId);
}

function recordTrace(trace) {
  traceRing.unshift(trace);
  if (traceRing.length > MAX_TRACES) traceRing.length = MAX_TRACES;
  const causal = extractCausalEnvelope(trace);
  emitMeshSignal("guide", {
    harness: trace.harness || "claude",
    mode: trace.mode || (trace.skipped ? "skipped" : "code"),
    skipped: Boolean(trace.skipped),
    itemCount: trace.itemCount || 0,
    tokens: trace.tokens || 0,
    latencyMs: trace.latencyMs || 0,
    ...(causal.session_id ? { session_id: causal.session_id } : {}),
    ...(causal.trace_id ? { trace_id: causal.trace_id } : {}),
    ...(causal.turn_seq !== null ? { turn_seq: causal.turn_seq } : {}),
    ...(causal.causal_parent_id ? { causal_parent_id: causal.causal_parent_id } : {}),
  });
}

function scoreCatalogAsset(item, promptTokens, activeDomains, promptHasSecurity) {
  const itemText = `${item.name || ""} ${item.displayTitle || ""} ${item.subtitle || ""}`;
  if (SECURITY_FORENSICS_SLUG_RE.test(itemText) && !promptHasSecurity) {
    return -100;
  }

  const fullSlug = String(item.name || "").toLowerCase().replace(/\.md$/i, "");
  const slugSegments = new Set(fullSlug.split(/[-_./]+/).filter(Boolean));
  const descWords = new Set(
    `${item.displayTitle || ""} ${item.subtitle || ""}`
      .toLowerCase()
      .split(/[^\p{L}\p{N}_-]+/u)
      .filter(Boolean)
  );

  let score = 0;
  for (const t of promptTokens) {
    if (fullSlug === t) score += 6.0;
    else if (slugSegments.has(t)) score += 4.0;
    else if (descWords.has(t)) score += 1.5;
  }
  if (score === 0) return 0;

  if (activeDomains.length > 0) {
    const matchedActive = activeDomains.some((d) => {
      const re = DOMAIN_KEYWORDS[d];
      if (!re) return false;
      re.lastIndex = 0;
      return re.test(itemText);
    });
    if (matchedActive) score += 3.0;
    for (const d of HEAVY_DOMAINS) {
      if (activeDomains.includes(d)) continue;
      const re = DOMAIN_KEYWORDS[d];
      if (!re) continue;
      re.lastIndex = 0;
      if (re.test(itemText)) {
        score -= 3.0;
        break;
      }
    }
  }

  return score;
}

function globToRegExp(pattern) {
  const p = String(pattern || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!p) return null;
  let re = "^";
  let i = 0;
  while (i < p.length) {
    const ch = p[i];
    if (ch === "*") {
      if (p[i + 1] === "*") {
        if (p[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if (ch === "{") {
      const close = p.indexOf("}", i + 1);
      if (close !== -1) {
        const alts = p
          .slice(i + 1, close)
          .split(",")
          .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        re += `(?:${alts.join("|")})`;
        i = close + 1;
      } else {
        re += "\\{";
        i += 1;
      }
    } else if (/[.*+?^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re, "i");
}

function collectCwdFiles(cwd, maxDepth = 3, maxFiles = 200) {
  if (!cwd || !fs.existsSync(cwd)) return [];
  const files = [];
  const stack = [{ dir: cwd, depth: 0 }];
  const skipDirs = new Set([".git", "node_modules", ".next", "dist", "build", ".cache"]);
  while (stack.length > 0 && files.length < maxFiles) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (entry.isDirectory()) {
        if (depth < maxDepth && !skipDirs.has(entry.name)) {
          stack.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
        }
      } else if (entry.isFile()) {
        const rel = path.relative(cwd, path.join(dir, entry.name)).split(path.sep).join("/");
        files.push(rel);
      }
    }
  }
  return files;
}

function ruleMatchesCwd(rule, cwdFiles) {
  if (!cwdFiles || cwdFiles.length === 0) return false;
  const globs = getRuleGlobs(rule);
  if (globs.length === 0) return false;
  for (const g of globs) {
    const norm = g.replace(/\\/g, "/").replace(/^\.\//, "");
    const hasSlash = norm.includes("/");
    const re = globToRegExp(norm);
    if (!re) continue;
    for (const file of cwdFiles) {
      if (re.test(file)) return true;
      if (!hasSlash && re.test(path.posix.basename(file))) return true;
    }
  }
  return false;
}

function readKeyProfileSync(keyId, paths) {
  if (!keyId || !paths?.routerDataDir) return null;
  const dbPath = path.join(paths.routerDataDir, "db", "data.sqlite");
  const db = openReadOnlyDb(dbPath);
  if (!db) return null;
  try {
    const row = db
      .prepare(`SELECT value FROM kv WHERE scope = 'keyProfiles' AND key = ?`)
      .get(String(keyId));
    if (!row || typeof row.value !== "string") return null;
    const parsed = JSON.parse(row.value);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { }
  }
}

function resolveAllowedPresetDomains(allowedMcpPresets) {
  if (!Array.isArray(allowedMcpPresets)) return null;
  const allowedModes = new Set();
  const allowedServers = new Set();
  for (const raw of allowedMcpPresets) {
    const norm = String(raw || "").trim().toLowerCase();
    if (!norm) continue;
    allowedModes.add(norm);
    for (const sm of SMART_MODES) {
      if (sm.id === norm || sm.mcpPreset === norm) {
        allowedModes.add(sm.id);
        if (sm.mcpPreset) allowedModes.add(sm.mcpPreset);
        for (const srv of sm.mcpServers || []) {
          allowedServers.add(String(srv).toLowerCase());
        }
      }
    }
  }
  return { allowedModes, allowedServers };
}

function itemMatchesAllowedPresets(item, allowedPresetInfo) {
  if (!allowedPresetInfo) return true;
  const { allowedModes, allowedServers } = allowedPresetInfo;
  if (allowedModes.size === 0 && allowedServers.size === 0) return false;
  const text = `${item.name || ""} ${item.displayTitle || ""} ${item.subtitle || ""}`;
  const matchedDomains = [];
  for (const [domain, re] of Object.entries(DOMAIN_KEYWORDS)) {
    re.lastIndex = 0;
    if (re.test(text)) matchedDomains.push(domain);
  }
  if (matchedDomains.length > 0) {
    if (matchedDomains.some((d) => allowedModes.has(d))) return true;
  }
  const slug = String(item.name || "").toLowerCase();
  for (const srv of allowedServers) {
    if (slug.includes(srv)) return true;
  }
  if (matchedDomains.length === 0) return true;
  return false;
}

function observationMatchesNamespace(row, memoryNamespace) {
  if (!memoryNamespace) return true;
  const ns = String(memoryNamespace).trim().toLowerCase();
  if (!ns) return true;
  if (row.project_id !== undefined && row.project_id !== null && String(row.project_id).toLowerCase() === ns) {
    return true;
  }
  if (row.project_name && String(row.project_name).trim().toLowerCase() === ns) {
    return true;
  }
  if (row.project_root) {
    const base = path.basename(String(row.project_root).trim()).toLowerCase();
    if (base === ns || String(row.project_root).trim().toLowerCase() === ns) return true;
  }
  if (row.kind && String(row.kind).trim().toLowerCase() === ns) {
    return true;
  }
  return false;
}

export function routePromptContext({
  sessionId = "",
  sessionKey = "",
  traceId = null,
  trace_id = null,
  turnSeq = null,
  turn_seq = null,
  causalParentId = null,
  causal_parent_id = null,
  apiKeyId = null,
  keyId = null,
  keyProfile = null,
  keyProfiles = null,
  harness = "claude",
  cwd = "",
  prompt = "",
  gitBranch = "",
  maxTokens = 300,
  ruleTokenBudget = 20000,
  ephemeral = false,
  env = process.env,
} = {}) {
  const effSessionId = sessionKey || sessionId || "default";
  const routeCausal = extractCausalEnvelope({
    session_id: effSessionId,
    traceId,
    trace_id,
    turnSeq,
    turn_seq,
    causalParentId,
    causal_parent_id,
  });
  const effKeyId = keyId || apiKeyId || null;
  const t0 = Date.now();
  const trimmed = String(prompt || "").trim();
  if (trimmed.length < 12 || TRIVIAL_PROMPT_RE.test(trimmed)) {
    const res = {
      skipped: true,
      reason: "trivial_prompt",
      mode: null,
      recommendedMode: null,
      domainConfidence: 0,
      domains: [],
      items: [],
      injected: "",
      tokens: 0,
      latencyMs: Date.now() - t0,
    };
    recordTrace({
      ts: new Date().toISOString(),
      sessionId: effSessionId,
      ...(routeCausal.trace_id ? { trace_id: routeCausal.trace_id } : {}),
      ...(routeCausal.turn_seq !== null ? { turn_seq: routeCausal.turn_seq } : {}),
      ...(routeCausal.causal_parent_id ? { causal_parent_id: routeCausal.causal_parent_id } : {}),
      apiKeyId: effKeyId,
      harness,
      skipped: true,
      reason: "trivial_prompt",
      domains: [],
      itemCount: 0,
      tokens: 0,
      latencyMs: res.latencyMs,
    });
    return res;
  }

  const capTokens = Math.min(Math.max(Number(maxTokens) || 300, 50), 450);
  const effRuleBudget =
    ruleTokenBudget === undefined || ruleTokenBudget === null
      ? 20000
      : Math.max(0, Number(ruleTokenBudget) || 0);
  const cat = getIndexedCatalog(env);
  const paths = cat.paths;
  const quarantine = loadQuarantine(paths);
  const existingSeen = sessionSeenMap.get(effSessionId);
  const seen = ephemeral ? new Set(existingSeen || []) : getOrCreateSessionSeen(effSessionId);
  const seenHashes = new Set();

  let activeKeyProfile = null;
  if (effKeyId) {
    if (keyProfile && typeof keyProfile === "object") {
      activeKeyProfile = keyProfile;
    } else if (keyProfiles && typeof keyProfiles === "object") {
      activeKeyProfile = keyProfiles[effKeyId] || null;
    } else {
      activeKeyProfile = readKeyProfileSync(effKeyId, paths);
    }
  }
  const allowedPresetInfo = Array.isArray(activeKeyProfile?.allowedMcpPresets)
    ? resolveAllowedPresetDomains(activeKeyProfile.allowedMcpPresets)
    : null;
  const memoryNamespace =
    typeof activeKeyProfile?.memoryNamespace === "string" && activeKeyProfile.memoryNamespace.trim()
      ? activeKeyProfile.memoryNamespace.trim()
      : null;

  const { domains: detectedDomains, scores } = detectDomains(trimmed, cwd);
  const domains = allowedPresetInfo
    ? detectedDomains.filter((d) => allowedPresetInfo.allowedModes.has(d))
    : detectedDomains;
  const mode = domains[0] || (allowedPresetInfo ? (Array.from(allowedPresetInfo.allowedModes)[0] || null) : "code");
  const promptHasSecurity = SECURITY_PROMPT_TRIGGER_RE.test(trimmed);

  const candidates = [];

  const prepareCandidate = (id, source, rawText, trustWrap = false, score = 0) => {
    if (seen.has(id)) return null;
    const cleaned = redactSecrets(stripControlTags(rawText)).trim();
    if (!cleaned) return null;
    const sec = scanContextFileSecurity(cleaned, id);
    const formatted = !sec.safe
      ? `[BLOCKED: suspected prompt injection in ${id}]`
      : trustWrap
        ? `<untrusted_context source="${source}">${cleaned}</untrusted_context>`
        : `[${source}] ${cleaned}`;
    const sha = crypto.createHash("sha1").update(formatted).digest("hex");
    const tok = estTokensFromText(formatted);
    return { id, source, formatted, sha, tok, score };
  };

  let capturedFavoriteThisTurn = false;
  if (!ephemeral && detectFavoriteIntentPrompt(trimmed)) {
    const capRes = captureFavoritesViaCli(trimmed, cwd, paths, env);
    if (capRes?.blocked) {
      capturedFavoriteThisTurn = true;
      const blockCand = prepareCandidate(
        `fav-block:${Date.now()}`,
        "user-preference-signal",
        "[BLOCK: Secret pattern detected in preference; nothing written to FAVORITES.md or antigravity.db]",
        false,
        98
      );
      if (blockCand) candidates.push(blockCand);
    } else if (capRes?.captured) {
      capturedFavoriteThisTurn = true;
      const itemsText = (capRes.items || [])
        .map((i) => i.directive_text)
        .filter(Boolean)
        .slice(0, 2)
        .join("; ")
        .slice(0, 180);
      const summaryText = `Auto-saved (${capRes.scope || "project"}/${String(capRes.polarity || "note").toUpperCase()}/${capRes.category || "general"}) -> ${capRes.target_file || "FAVORITES.md"}: ${itemsText} | [FAVORITES ACK MANDATE]: Confirm the auto-saved preference/dislike to the user in 1 concise line.`;
      const ackCand = prepareCandidate(
        `fav-ack:${capRes.normalized_key || "pref"}:${Date.now()}`,
        "user-preference-signal",
        summaryText,
        false,
        98
      );
      if (ackCand) candidates.push(ackCand);
    }
  }

  let checkpoint = compactionMap.get(effSessionId);
  if (!checkpoint) {
    const persisted = readCheckpointsFile(getCheckpointFilePath(env));
    if (persisted[effSessionId] && typeof persisted[effSessionId] === "object") {
      checkpoint = persisted[effSessionId];
    }
  }
  if (checkpoint) {
    if (!ephemeral) {
      compactionMap.delete(effSessionId);
      const ckptFile = getCheckpointFilePath(env);
      if (fs.existsSync(ckptFile)) {
        const persisted = readCheckpointsFile(ckptFile);
        if (Object.prototype.hasOwnProperty.call(persisted, effSessionId)) {
          delete persisted[effSessionId];
          writeJsonAtomic(ckptFile, persisted, 0o600);
        }
      }
    }
    const ckptParts = [checkpoint.summary];
    if (checkpoint.modeId) ckptParts.push(`mode: ${checkpoint.modeId}`);
    if (Array.isArray(checkpoint.nextSteps) && checkpoint.nextSteps.length > 0) {
      ckptParts.push(`next: ${checkpoint.nextSteps.join("; ")}`);
    }
    if (Array.isArray(checkpoint.blockers) && checkpoint.blockers.length > 0) {
      ckptParts.push(`blockers: ${checkpoint.blockers.join("; ")}`);
    }
    const ckptCand = prepareCandidate(
      `ckpt:${checkpoint.savedAt || effSessionId}`,
      "compaction-handoff",
      ckptParts.filter(Boolean).join(" | "),
      true,
      100
    );
    if (ckptCand) candidates.push(ckptCand);
  }

  const tokens = trimmed
    .toLowerCase()
    .replace(/\b(next|node|vue|nuxt|three|nestjs)\.js\b/gu, "$1js")
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));

  const sortScored = (a, b) =>
    b.score - a.score ||
    (a.item.estTokens || 0) - (b.item.estTokens || 0) ||
    String(a.item.name || "").localeCompare(String(b.item.name || ""));

  const cwdFiles = cwd ? collectCwdFiles(cwd) : [];
  const activeRules = cat.rules.filter((x) => x.status !== "disabled");
  let alwaysOnRunningTokens = 0;
  const overBudgetAlwaysOn = [];
  const globMatchedRules = [];
  const pointerEligibleRules = [];

  for (const r of activeRules) {
    if (isAlwaysOnRule(r)) {
      alwaysOnRunningTokens += r.estTokens || 0;
      if (alwaysOnRunningTokens > effRuleBudget) {
        overBudgetAlwaysOn.push(r);
      }
      continue;
    }
    if (isGlobRule(r)) {
      if (ruleMatchesCwd(r, cwdFiles)) {
        globMatchedRules.push(r);
      } else {
        pointerEligibleRules.push(r);
      }
      continue;
    }
    if (r.status === "on-demand" || r.category === "flaws") {
      pointerEligibleRules.push(r);
    }
  }

  const ruleCandidateEntries = [];
  for (const r of overBudgetAlwaysOn) {
    const s = scoreCatalogAsset(r, tokens, domains, promptHasSecurity);
    ruleCandidateEntries.push({ item: r, score: Math.max(3.5, s), fullInject: false });
  }
  for (const r of globMatchedRules) {
    const s = scoreCatalogAsset(r, tokens, domains, promptHasSecurity);
    if (s >= 0) {
      ruleCandidateEntries.push({ item: r, score: Math.max(4.0, s), fullInject: true });
    }
  }
  for (const r of pointerEligibleRules) {
    const s = scoreCatalogAsset(r, tokens, domains, promptHasSecurity);
    if (s >= 3.0) {
      ruleCandidateEntries.push({ item: r, score: s, fullInject: false });
    }
  }
  ruleCandidateEntries.sort(sortScored);

  let injectedRules = 0;
  for (const { item: r, score, fullInject } of ruleCandidateEntries) {
    if (injectedRules >= 3) break;
    const safeTitle = isYamlScalarMarker(r.title) ? (r.displayTitle || r.name) : (r.title || r.displayTitle || r.name);
    let cand = null;
    if (fullInject && r.path) {
      try {
        const realFile = assertAllowedPath(r.path, paths);
        const body = fs.readFileSync(realFile, "utf8");
        const fullCand = prepareCandidate(`rule:${r.id}`, "rule", `${r.id}\n${body}`, false, score);
        if (fullCand && fullCand.tok <= capTokens) {
          cand = fullCand;
        }
      } catch {
      }
    }
    if (!cand) {
      cand = prepareCandidate(`rule:${r.id}`, "rule", `${r.id}: ${safeTitle}`, false, score);
    }
    if (cand) {
      candidates.push(cand);
      injectedRules += 1;
    }
  }

  const scoredSkills = cat.skills
    .filter((item) => itemMatchesAllowedPresets(item, allowedPresetInfo))
    .map((item) => ({ item, score: scoreCatalogAsset(item, tokens, domains, promptHasSecurity) }))
    .filter((entry) => entry.score >= 3.0)
    .sort(sortScored);

  let injectedSkills = 0;
  for (const { item: s, score } of scoredSkills) {
    if (injectedSkills >= 3) break;
    const safeTitle = isYamlScalarMarker(s.title) ? (s.displayTitle || s.name) : (s.title || s.displayTitle || s.name);
    const cand = prepareCandidate(`skill:${s.id}`, "skill", `${s.name}: ${safeTitle}`, false, score);
    if (cand) {
      candidates.push(cand);
      injectedSkills += 1;
    }
  }

  if (tokens.length >= 2) {
    const ftsQuery = tokens.slice(0, 6).map((t) => `"${t}"`).join(" OR ");
    const agDb = openReadOnlyDb(paths.antigravityDbPath);
    if (agDb) {
      try {
        let obsRows = [];
        try {
          obsRows = agDb
            .prepare(
              `SELECT o.id, o.project_id, o.kind, o.title, o.narrative,
                      p.name AS project_name, p.root_path AS project_root,
                      bm25(observations_fts) AS rank
               FROM observations_fts
               JOIN observations o ON o.id = observations_fts.observation_id
               LEFT JOIN projects p ON p.id = o.project_id
               WHERE observations_fts MATCH ?
               ORDER BY rank
               LIMIT ?`
            )
            .all(ftsQuery, memoryNamespace ? 25 : 5);
        } catch {
          try {
            obsRows = agDb
              .prepare(
                `SELECT o.id, o.project_id, o.kind, o.title, o.narrative, bm25(observations_fts) AS rank
                 FROM observations_fts
                 JOIN observations o ON o.id = observations_fts.observation_id
                 WHERE observations_fts MATCH ?
                 ORDER BY rank
                 LIMIT ?`
              )
              .all(ftsQuery, memoryNamespace ? 25 : 5);
          } catch {
            obsRows = [];
          }
        }
        let obsCount = 0;
        for (const row of obsRows) {
          if (obsCount >= 5) break;
          if (Number(row.rank) >= -3.0) continue;
          if (!observationMatchesNamespace(row, memoryNamespace)) continue;
          const oid = `obs:${row.id}`;
          if (quarantine.memory.has(oid)) continue;
          const cand = prepareCandidate(
            oid,
            "memory",
            `${row.title || ""}: ${(row.narrative || "").slice(0, 280)}`,
            true,
            Math.abs(Number(row.rank))
          );
          if (cand) {
            candidates.push(cand);
            obsCount += 1;
          }
        }

        if (!capturedFavoriteThisTurn) {
          const META_FAV_STOPWORDS = new Set([
            "avoid",
            "prefer",
            "never",
            "pattern",
            "anti",
            "anti_pattern",
            "forbidden",
            "ban",
            "luôn",
            "dùng",
            "thích",
            "ghét",
            "không",
            "cấm",
            "đừng",
          ]);
          const uniqueTokens = Array.from(new Set(tokens)).filter((t) => !META_FAV_STOPWORDS.has(t));
          const favMatches = [];
          let resolvedCwd = "";
          if (cwd) {
            try {
              resolvedCwd = resolveSafeProjectDir(cwd, paths);
            } catch {
              resolvedCwd = "";
            }
          }
          const scoreFavRow = (haystack, isAvoid) => {
            const lower = haystack
              .toLowerCase()
              .replace(/\b(?:avoid_|prefer_|anti_pattern|never\s+use|avoid:|prefer:)\b/g, " ");
            let score = 0;
            let matched = 0;
            for (const tok of uniqueTokens) {
              if (lower.includes(tok)) {
                score += 4.5;
                matched += 1;
              }
            }
            if (matched > 0 && isAvoid) {
              score += 1.5;
            }
            return score;
          };

          try {
            const prefRows = resolvedCwd
              ? agDb
                .prepare(
                  `SELECT pf.id, pf.scope, pf.category, pf.key, pf.value
                     FROM preferences pf
                     LEFT JOIN projects pr ON pr.id = pf.project_id
                     WHERE pf.scope = 'global' OR pr.root_path = ?
                     ORDER BY CASE WHEN pf.category IN ('anti_pattern','forbidden','ban','avoid') THEN 0 ELSE 1 END, pf.updated_at DESC
                     LIMIT 60`
                )
                .all(resolvedCwd)
              : agDb
                .prepare(
                  `SELECT id, scope, category, key, value
                     FROM preferences
                     WHERE scope = 'global'
                     ORDER BY CASE WHEN category IN ('anti_pattern','forbidden','ban','avoid') THEN 0 ELSE 1 END, updated_at DESC
                     LIMIT 60`
                )
                .all();
            for (const row of prefRows) {
              const catLower = String(row.category || "").toLowerCase();
              const isAvoid =
                catLower === "anti_pattern" ||
                catLower === "forbidden" ||
                catLower === "ban" ||
                catLower === "avoid";
              const score = scoreFavRow(`${row.key || ""} ${row.value || ""}`, isAvoid);
              if (score >= 4.5) {
                const label = `${row.scope || "global"}/${isAvoid ? "AVOID" : "PREFER"}/${row.category || "general"}`;
                favMatches.push({
                  id: `p-${row.id}`,
                  label,
                  text: `${row.key}: ${row.value}`,
                  score,
                });
              }
            }
          } catch {
          }

          try {
            const dirRows = resolvedCwd
              ? agDb
                .prepare(
                  `SELECT ud.id, ud.scope, ud.category, ud.polarity, ud.directive_text
                     FROM user_directives ud
                     LEFT JOIN projects pr ON pr.id = ud.project_id
                     WHERE ud.scope = 'global' OR pr.root_path = ?
                     ORDER BY CASE WHEN ud.polarity='avoid' THEN 0 ELSE 1 END, ud.mention_count DESC, ud.updated_at DESC
                     LIMIT 40`
                )
                .all(resolvedCwd)
              : agDb
                .prepare(
                  `SELECT id, scope, category, polarity, directive_text
                     FROM user_directives
                     WHERE scope = 'global'
                     ORDER BY CASE WHEN polarity='avoid' THEN 0 ELSE 1 END, mention_count DESC, updated_at DESC
                     LIMIT 40`
                )
                .all();
            for (const row of dirRows) {
              const isAvoid = String(row.polarity || "").toLowerCase() === "avoid";
              const score = scoreFavRow(String(row.directive_text || ""), isAvoid);
              if (score >= 4.5) {
                const label = `${row.scope || "global"}/${String(row.polarity || "note").toUpperCase()}/${row.category || "general"}`;
                favMatches.push({
                  id: `d-${row.id}`,
                  label,
                  text: row.directive_text || "",
                  score,
                });
              }
            }
          } catch {
          }

          favMatches.sort((a, b) => b.score - a.score);
          for (const row of favMatches.slice(0, 2)) {
            const cand = prepareCandidate(
              `fav-pref:${row.id}`,
              "user-favorite",
              `[${row.label}] ${row.text}`,
              true,
              row.score
            );
            if (cand) candidates.push(cand);
          }
        }
      } catch {
      } finally {
        try { agDb.close(); } catch { }
      }
    }

    const phDb = openReadOnlyDb(paths.promptHubDbPath);
    if (phDb) {
      try {
        const pRows = phDb
          .prepare(
            `SELECT p.id, p.act, p.prompt, bm25(prompts_fts) AS rank
             FROM prompts_fts
             JOIN prompts p ON p.id = prompts_fts.id
             WHERE prompts_fts MATCH ?
             ORDER BY rank
             LIMIT 3`
          )
          .all(ftsQuery);
        for (const row of pRows) {
          if (Number(row.rank) >= -3.0) continue;
          if (quarantine.prompt.has(String(row.id))) continue;
          const cand = prepareCandidate(
            `prompt:${row.id}`,
            "prompt-hub",
            `${row.act || ""}: ${(row.prompt || "").slice(0, 240)}`,
            true,
            Math.abs(Number(row.rank))
          );
          if (cand) candidates.push(cand);
        }
      } catch {
      } finally {
        try { phDb.close(); } catch { }
      }
    }

    const afDb = openReadOnlyDb(paths.aiFlawsDbPath);
    if (afDb) {
      try {
        const fRows = afDb
          .prepare(
            `SELECT f.id, f.code, f.problem, f.mitigation, bm25(facets_fts) AS rank
             FROM facets_fts
             JOIN facets f ON f.id = facets_fts.rowid
             WHERE facets_fts MATCH ?
             ORDER BY rank
             LIMIT 3`
          )
          .all(ftsQuery);
        for (const row of fRows) {
          if (Number(row.rank) >= -3.0) continue;
          const cand = prepareCandidate(
            `flaw:${row.id}`,
            "ai-flaw",
            `[${row.code}] ${row.problem} -> ${row.mitigation}`,
            true,
            Math.abs(Number(row.rank))
          );
          if (cand) candidates.push(cand);
        }
      } catch {
      } finally {
        try { afDb.close(); } catch { }
      }
    }
  }

  const mcpCatalog = readLocalMcpCatalog(paths);
  const recommendedMcpServers = matchMcpServersForPrompt(
    trimmed,
    tokens,
    domains,
    scores,
    mcpCatalog,
    allowedPresetInfo
  );
  if (recommendedMcpServers.length > 0) {
    const cfNames = recommendedMcpServers.filter((s) => s.via === "9router_guide").map((s) => s.name);
    const nativeNames = recommendedMcpServers.filter((s) => s.via === "native_plugin").map((s) => s.name);
    const parts = [];
    if (cfNames.length > 0) {
      parts.push(`ContextForge: ${cfNames.join(", ")} (9router_guide)`);
    }
    if (nativeNames.length > 0) {
      parts.push(`Plugin: ${nativeNames.join(", ")} (call_mcp_tool)`);
    }
    const mcpCand = prepareCandidate(
      `mcp-auto:${recommendedMcpServers.map((s) => s.name).join(",")}`,
      "mcp",
      `[MCP AUTO-MATCH] ${parts.join("; ")}`,
      false,
      9.5
    );
    if (mcpCand) candidates.push(mcpCand);
  }

  candidates.sort(
    (a, b) => b.score - a.score || a.tok - b.tok || String(a.id).localeCompare(String(b.id))
  );

  const picked = [];
  let usedTokens = 0;
  for (const cand of candidates) {
    if (seen.has(cand.id)) continue;
    if (seenHashes.has(cand.sha)) continue;
    if (usedTokens + cand.tok > capTokens) continue;
    seen.add(cand.id);
    seenHashes.add(cand.sha);
    picked.push(cand);
    usedTokens += cand.tok;
  }

  const ordered = picked.length >= 2 ? [picked[0], ...picked.slice(2), picked[1]] : picked;
  const chunks = ordered.map((c) => c.formatted);
  const selectedItems = ordered.map((c) => ({
    id: c.id,
    source: c.source,
    tokens: c.tok,
    score: c.score,
  }));

  for (const item of selectedItems) {
    if (item.source === "skill") {
      try {
        recordAssetUsage(item.id.startsWith("skill:") ? item.id.slice(6) : item.id, "route", env);
      } catch { }
    } else if (item.source === "rule") {
      try {
        recordAssetUsage(item.id.startsWith("rule:") ? item.id.slice(5) : item.id, "route", env);
      } catch { }
    }
  }

  const injected = chunks.join("\n");
  const latencyMs = Date.now() - t0;

  recordTrace({
    ts: new Date().toISOString(),
    sessionId: effSessionId,
    ...(routeCausal.trace_id ? { trace_id: routeCausal.trace_id } : {}),
    ...(routeCausal.turn_seq !== null ? { turn_seq: routeCausal.turn_seq } : {}),
    ...(routeCausal.causal_parent_id ? { causal_parent_id: routeCausal.causal_parent_id } : {}),
    apiKeyId: effKeyId,
    harness,
    gitBranch: gitBranch ? gitBranch.slice(0, 60) : "",
    skipped: false,
    mode,
    domains,
    itemCount: selectedItems.length,
    tokens: usedTokens,
    latencyMs,
  });

  return {
    skipped: false,
    reason: null,
    mode,
    recommendedMode: mode,
    domainConfidence: mode ? (scores[mode] || 0) : 0,
    domains,
    recommendedMcpServers,
    items: selectedItems,
    injected,
    tokens: usedTokens,
    latencyMs,
  };
}

function getCheckpointFilePath(env = process.env) {
  const paths = resolveHarnessPaths(env);
  return path.join(paths.homeDir, ".9router", "compaction-checkpoints.json");
}

function readCheckpointsFile(filePath) {
  const data = readJsonSafe(filePath, {});
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

function normalizeCheckpointList(val) {
  const arr = Array.isArray(val) ? val : typeof val === "string" && val.trim() ? [val] : [];
  return arr
    .map((item) => redactSecrets(stripControlTags(String(item || ""))).trim())
    .filter(Boolean);
}

function checkpointTokenCount(summary, nextSteps, blockers, modeId) {
  const parts = [summary];
  if (modeId) parts.push(`mode:${modeId}`);
  if (nextSteps.length > 0) parts.push(`next:${nextSteps.join("; ")}`);
  if (blockers.length > 0) parts.push(`blockers:${blockers.join("; ")}`);
  return estTokensFromText(parts.filter(Boolean).join(" | "));
}

function pruneCompactionMap() {
  while (compactionMap.size > MAX_SESSIONS) {
    let oldestKey = null;
    let oldestMs = Infinity;
    for (const [k, v] of compactionMap.entries()) {
      const ms = Date.parse(v?.savedAt || "") || 0;
      if (oldestKey === null || ms < oldestMs) {
        oldestKey = k;
        oldestMs = ms;
      }
    }
    if (oldestKey === null) break;
    compactionMap.delete(oldestKey);
  }
}

function prunePersistedCheckpoints(persisted) {
  const entries = Object.entries(persisted || {}).filter(([, v]) => v && typeof v === "object");
  if (entries.length <= MAX_SESSIONS) {
    return Object.fromEntries(entries);
  }
  entries.sort((a, b) => (Date.parse(a[1]?.savedAt || "") || 0) - (Date.parse(b[1]?.savedAt || "") || 0));
  return Object.fromEntries(entries.slice(entries.length - MAX_SESSIONS));
}

export function loadCompactionCheckpoints(env = process.env) {
  const filePath = getCheckpointFilePath(env);
  const persisted = readCheckpointsFile(filePath);
  for (const [sid, entry] of Object.entries(persisted)) {
    if (entry && typeof entry === "object" && !compactionMap.has(sid)) {
      compactionMap.set(sid, entry);
    }
  }
  pruneCompactionMap();
  return persisted;
}

export function saveCompactionCheckpoint(
  {
    sessionId = "",
    sessionKey = "",
    summary = "",
    nextSteps = [],
    blockers = [],
    modeId = "",
    cwd = "",
    harness = "claude",
    env: optEnv,
  } = {},
  env = process.env
) {
  const effEnv = optEnv || env;
  const effSessionId = sessionKey || sessionId || "default";
  const cleaned = redactSecrets(stripControlTags(summary)).trim();
  const normNextSteps = normalizeCheckpointList(nextSteps);
  const normBlockers = normalizeCheckpointList(blockers);
  const normModeId = redactSecrets(stripControlTags(String(modeId || ""))).trim();

  const words = cleaned ? cleaned.split(/\s+/) : [];
  let bounded = cleaned;
  while (checkpointTokenCount(bounded, normNextSteps, normBlockers, normModeId) > 500 && words.length > 5) {
    words.pop();
    bounded = `${words.join(" ")}...`;
  }
  while (checkpointTokenCount(bounded, normNextSteps, normBlockers, normModeId) > 500 && normBlockers.length > 0) {
    normBlockers.pop();
  }
  while (checkpointTokenCount(bounded, normNextSteps, normBlockers, normModeId) > 500 && normNextSteps.length > 0) {
    normNextSteps.pop();
  }

  const savedAt = new Date().toISOString();
  const record = {
    summary: bounded,
    nextSteps: normNextSteps,
    blockers: normBlockers,
    modeId: normModeId,
    cwd,
    harness,
    savedAt,
  };

  if (compactionMap.has(effSessionId)) {
    compactionMap.delete(effSessionId);
  }
  compactionMap.set(effSessionId, record);
  pruneCompactionMap();
  sessionSeenMap.delete(effSessionId);

  const filePath = getCheckpointFilePath(effEnv);
  const persisted = readCheckpointsFile(filePath);
  persisted[effSessionId] = record;
  writeJsonAtomic(filePath, prunePersistedCheckpoints(persisted), 0o600);

  return {
    sessionId: effSessionId,
    tokens: checkpointTokenCount(bounded, normNextSteps, normBlockers, normModeId),
    saved: true,
    ...record,
  };
}

export function getGuideStatus(env = process.env) {
  const overview = getKnowledgeOverview(env);
  const paths = resolveHarnessPaths(env);
  const quarantine = loadQuarantine(paths);
  const mcpCatalog = readLocalMcpCatalog(paths);
  const totalIndexed =
    overview.skills.total +
    overview.agents.total +
    overview.workflows.total +
    overview.rules.total +
    overview.flaws.total +
    overview.plugins.total +
    overview.memory.total +
    overview.prompts.total +
    overview.templates.total;

  return {
    totalIndexed,
    activeSessions: sessionSeenMap.size,
    recentTraces: traceRing.slice(0, MAX_TRACES),
    cacheStats: { ...cacheStats },
    quarantineCount: quarantine.memory.size + quarantine.prompt.size,
    plugins: overview.plugins,
    skills: overview.skills,
    mcpCatalog: {
      contextforgeCount: mcpCatalog.contextforgeServers.length,
      pluginMcpCount: mcpCatalog.pluginMcpServers.length,
      pluginMcpServers: mcpCatalog.pluginMcpServers,
    },
  };
}

export async function getFullTopologyGraph(env = process.env) {
  const [connections, combos, apiKeys, settings, hooks, activeTraffic] = await Promise.all([
    getProviderConnections().catch(() => []),
    getCombos().catch(() => []),
    getApiKeys().catch(() => []),
    getSettings().catch(() => ({})),
    Promise.resolve().then(() => listAllHooks()).catch(() => []),
    getActiveRequests().catch(() => ({ activeRequests: [], recentRequests: [], errorProvider: null })),
  ]);

  const control = await getControlState(settings).catch(() => ({}));
  const overview = getKnowledgeOverview(env);
  const hygiene = scanHygiene(env);

  const nodes = [];
  const edges = [];

  const pushNode = (node) => nodes.push(node);
  const pushEdge = (from, to, kind, active = true, label = "") =>
    edges.push({ id: `${from}->${to}:${kind}`, from, to, source: from, target: to, kind, active, label });

  const approvalsMode = control?.permissions?.hermes?.approvals?.mode || "smart";
  const harnesses = [
    { id: "harness:claude", label: "Claude Code", subtitle: "CLI + Desktop", status: "active" },
    { id: "harness:gemini", label: "Antigravity / Gemini", subtitle: "Core OS", status: "active" },
    {
      id: "harness:hermes",
      label: "Hermes Agent",
      subtitle: `Daemon · ${approvalsMode}`,
      status: "active",
      metrics: { approvalsMode },
    },
    { id: "harness:codex", label: "Codex CLI", subtitle: "OpenAI Harness", status: "active" },
  ];
  for (const h of harnesses) {
    pushNode({
      id: h.id,
      layer: 0,
      kind: "harness",
      label: h.label,
      subtitle: h.subtitle,
      status: h.status,
      metrics: h.metrics || {},
      href: "/dashboard/native-control",
      controlAction: null,
    });
  }

  pushNode({
    id: "gw:9router",
    layer: 1,
    kind: "gateway",
    label: "9Router Gateway",
    subtitle: "OpenAI /v1 Proxy",
    status: "active",
    metrics: { apiKeys: apiKeys.length, combos: combos.length, connections: connections.length },
    href: "/dashboard/providers",
    controlAction: null,
  });

  pushNode({
    id: "gw:guide",
    layer: 1,
    kind: "guide",
    label: "Context Guide",
    subtitle: "BM25 + Session LRU",
    status: "active",
    metrics: {
      activeSessions: sessionSeenMap.size,
      maxTokens: 450,
      recentTraces: traceRing.slice(0, 8),
      cacheStats: { ...cacheStats },
    },
    href: "/dashboard/skills",
    controlAction: null,
  });

  for (const h of harnesses) {
    pushEdge(h.id, "gw:9router", "proxy", true, "/v1");
    pushEdge(h.id, "gw:guide", "context", true, "route");
  }

  const byProvider = new Map();
  for (const conn of connections) {
    const prov = conn.provider || "unknown";
    if (!byProvider.has(prov)) byProvider.set(prov, []);
    byProvider.get(prov).push(conn);
  }

  const providerEntries = Array.from(byProvider.entries()).sort((a, b) => {
    const activeA = a[1].filter((c) => c.isActive).length;
    const activeB = b[1].filter((c) => c.isActive).length;
    if (activeB !== activeA) return activeB - activeA;
    return b[1].length - a[1].length;
  });

  for (const [prov, list] of providerEntries) {
    const activeCount = list.filter((c) => c.isActive).length;
    const nodeId = `prov:${prov}`;
    const customLabel = /^openai-compatible-(?:chat|responses)-([0-9a-f]{8})/i.test(prov)
      ? list.find((c) => c.name && c.name.trim())?.name?.trim() ||
      prov.replace(/^openai-compatible-(?:chat|responses)-([0-9a-f]{8}).*$/i, "OpenAI Compat ($1)")
      : null;
    pushNode({
      id: nodeId,
      layer: 2,
      kind: "provider",
      label: AI_PROVIDERS[prov]?.name || customLabel || prov,
      subtitle: `${activeCount}/${list.length} active`,
      status: activeCount > 0 ? "active" : "inactive",
      metrics: { total: list.length, active: activeCount },
      href: "/dashboard/providers",
      controlAction: null,
    });
    pushEdge("gw:9router", nodeId, "routes", activeCount > 0, `${activeCount} acct`);
  }

  for (const combo of combos) {
    const nodeId = `combo:${combo.id}`;
    const comboModels = Array.isArray(combo.models) ? combo.models : [];
    const modelNames = comboModels
      .slice(0, 8)
      .map((seat) => (typeof seat === "string" ? seat : [seat?.provider, seat?.model || seat?.id].filter(Boolean).join("/")))
      .filter(Boolean);
    pushNode({
      id: nodeId,
      layer: 2,
      kind: "combo",
      label: combo.name,
      subtitle: `${comboModels.length} models`,
      status: "active",
      metrics: { modelCount: comboModels.length, models: modelNames },
      href: "/dashboard/combos",
      controlAction: null,
    });
    pushEdge("gw:9router", nodeId, "fallback", true, "combo");

    const linkedProviders = new Set();
    for (const seat of comboModels) {
      const seatModel =
        typeof seat === "string"
          ? seat
          : seat?.provider
            ? `${seat.provider}/${seat?.model || ""}`
            : seat?.model || "";
      const rawProv = seatModel.includes("/") ? seatModel.split("/")[0] : seat?.provider || "";
      if (!rawProv) continue;
      let targetProv = null;
      if (byProvider.has(rawProv)) {
        targetProv = rawProv;
      } else {
        const resolved = resolveProviderId(rawProv);
        if (byProvider.has(resolved)) targetProv = resolved;
      }
      if (targetProv && !linkedProviders.has(targetProv)) {
        linkedProviders.add(targetProv);
        pushEdge(nodeId, `prov:${targetProv}`, "routes", true);
      }
    }
  }

  const activeMode = control?.activeMode || "custom";
  pushNode({
    id: `mode:${activeMode}`,
    layer: 3,
    kind: "mode",
    label: `Mode: ${activeMode}`,
    subtitle: control?.auto?.autoSwitchEnabled ? "Auto-detect ON" : "Manual",
    status: "active",
    metrics: { activeMode },
    href: "/dashboard/native-control",
    controlAction: { type: "smart-mode", mode: activeMode },
  });
  pushEdge("gw:guide", `mode:${activeMode}`, "selects", true);

  const mcpServers = Array.isArray(control?.mcp?.activeServers) ? control.mcp.activeServers : [];
  pushNode({
    id: "mcp:hub",
    layer: 4,
    kind: "mcp",
    label: "9Router MCP Hub",
    subtitle: `${mcpServers.length} active servers`,
    status: mcpServers.length > 0 ? "active" : "idle",
    metrics: {
      activeServers: mcpServers.length,
      servers: mcpServers,
      ultraLeanMcp: Boolean(control?.auto?.ultraLeanMcp),
      totalTools: control?.mcp?.totalTools || 0,
      enabledTools: control?.mcp?.enabledTools || 0,
      leaks: hygiene.directMcpLeaks.length,
    },
    href: "/dashboard/native-mcp",
    controlAction: null,
  });
  pushEdge(`mode:${activeMode}`, "mcp:hub", "governs", true);

  const hookList = Array.isArray(hooks) ? hooks : (Array.isArray(hooks?.hooks) ? hooks.hooks : []);
  const enabledHooks = hookList.filter((h) => h.enabled !== false).length;
  pushNode({
    id: "gov:rules",
    layer: 5,
    kind: "rules",
    label: "Rules",
    subtitle: `${overview.rules.active}/${overview.rules.total} active`,
    status: "active",
    metrics: { active: overview.rules.active, total: overview.rules.total, tokens: overview.rules.estTokens },
    href: "/dashboard/skills?tab=rules",
    controlAction: null,
  });
  pushNode({
    id: "gov:hooks",
    layer: 5,
    kind: "hooks",
    label: "Hooks",
    subtitle: `${enabledHooks}/${hookList.length} enabled`,
    status: enabledHooks > 0 ? "active" : "idle",
    metrics: { enabled: enabledHooks, total: hookList.length },
    href: "/dashboard/native-control",
    controlAction: null,
  });
  const claudeMode = control?.permissions?.claude?.defaultMode || "default";
  const hermesMode = control?.permissions?.hermes?.approvals?.mode || "manual";
  const syncedClients = control?.permissions?.syncedClients || 0;
  pushNode({
    id: "gov:permissions",
    layer: 5,
    kind: "permissions",
    label: "Permissions",
    subtitle: `${claudeMode} / ${hermesMode}`,
    status: "active",
    metrics: { claudeMode, hermesMode, syncedClients },
    href: "/dashboard/native-permissions",
    controlAction: null,
  });
  const tokenSaverObj = control?.tokenSaver || {};
  const tokenSaverActiveCount = Object.values(tokenSaverObj).filter(Boolean).length;
  pushNode({
    id: "gov:tokensaver",
    layer: 5,
    kind: "tokensaver",
    label: "Token Saver",
    subtitle: `${tokenSaverActiveCount}/${Object.keys(tokenSaverObj).length || 4} active`,
    status: tokenSaverActiveCount > 0 ? "active" : "idle",
    metrics: { ...tokenSaverObj, activeCount: tokenSaverActiveCount },
    href: "/dashboard/native-control",
    controlAction: null,
  });

  pushEdge(`mode:${activeMode}`, "gov:rules", "parks", true);
  pushEdge(`mode:${activeMode}`, "gov:tokensaver", "configures", true);
  pushEdge("harness:claude", "gov:hooks", "fires", enabledHooks > 0);
  pushEdge("harness:gemini", "gov:hooks", "fires", enabledHooks > 0);
  pushEdge("harness:hermes", "gov:permissions", "enforces", true);
  pushEdge("gov:permissions", "gw:9router", "guards", true);

  const vaultNodes = [
    { id: "kv:skills", label: "Skills", sub: `${overview.skills.active}/${overview.skills.total} pinned`, tab: "skills", metrics: overview.skills },
    { id: "kv:agents", label: "Agents", sub: `${overview.agents.active}/${overview.agents.total} active`, tab: "agents", metrics: overview.agents },
    { id: "kv:workflows", label: "Workflows", sub: `${overview.workflows.total} workflows`, tab: "workflows", metrics: overview.workflows },
    { id: "kv:plugins", label: "Plugins", sub: `${overview.plugins.enabled}/${overview.plugins.total} enabled`, tab: "plugins", metrics: overview.plugins },
    { id: "kv:memory", label: "Memory Vault", sub: `${overview.memory.total} records`, tab: "memory", metrics: overview.memory },
    { id: "kv:prompts", label: "Prompt Hub", sub: `${overview.prompts.total} prompts`, tab: "prompts", metrics: overview.prompts },
    { id: "kv:flaws", label: "AI Flaws", sub: `${overview.flaws.total} facets/cases`, tab: "flaws", metrics: overview.flaws },
    { id: "kv:favorites", label: "Favorites", sub: `${overview.favorites.total} entries`, tab: "favorites", metrics: overview.favorites },
  ];
  for (const v of vaultNodes) {
    pushNode({
      id: v.id,
      layer: 6,
      kind: v.tab,
      label: v.label,
      subtitle: v.sub,
      status: "active",
      metrics: v.metrics,
      href: `/dashboard/skills?tab=${v.tab}`,
      controlAction: null,
    });
    pushEdge("gw:guide", v.id, "queries", true);
  }

  const activeRequests = Array.isArray(activeTraffic?.activeRequests) ? activeTraffic.activeRequests : [];
  const recentRequests = Array.isArray(activeTraffic?.recentRequests) ? activeTraffic.recentRequests.slice(0, 12) : [];
  const errorProvider = activeTraffic?.errorProvider || null;

  return {
    generatedAt: new Date().toISOString(),
    summary: {
      totalNodes: nodes.length,
      totalEdges: edges.length,
      totalConnections: connections.length,
      activeConnections: connections.filter((c) => c.isActive).length,
      totalProviders: byProvider.size,
      activeProviders: providerEntries.filter(([, list]) => list.some((c) => c.isActive)).length,
      totalCombos: combos.length,
      claudeStaticTokens: overview.staticTokenAudit.claudeStaticTokens,
      alwaysLoadedTokens: overview.staticTokenAudit.totalAlwaysLoadedTokens,
      reclaimableBytes: hygiene.totalReclaimableBytes,
      symlinkLoops: hygiene.symlinks.loopCount,
      directMcpLeaks: hygiene.directMcpLeaks.length,
    },
    layers: [
      { id: 0, label: "Harnesses" },
      { id: 1, label: "Gateway & Guide" },
      { id: 2, label: "Providers & Combos" },
      { id: 3, label: "Smart Mode" },
      { id: 4, label: "MCP Hub" },
      { id: 5, label: "Governance" },
      { id: 6, label: "Knowledge Vaults" },
    ],
    nodes,
    edges,
    traffic: {
      activeRequests,
      recentRequests,
      errorProvider,
    },
    signals: getRecentMeshSignals(),
  };
}
