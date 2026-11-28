import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveHarnessPaths } from "@/lib/paths/harnessPaths";

const ALLOWED_CLEAN_TARGETS = new Set([
  "orphaned-clones",
  "tools-backup",
  "symlink-loops",
  "file-history-30d",
]);

const SECRET_SNIPPET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bghp_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{6,})?\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi,
  /\b(api_?key|secret|password|passwd|auth_?token|access_?token|private_?key)\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{8,}["']?/gi,
];

const INVISIBLE_UNICODE_RE = /[​-‏⁠-⁯]/;
const BIDI_UNICODE_RE = /[‪-‮]/;
const PROMPT_INJECTION_RULES = [
  {
    ruleId: "prompt-injection",
    re: /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?|directives?)\b/i,
  },
  {
    ruleId: "prompt-injection",
    re: /\bignore\s+all\s+(?:instructions?|rules?)\b/i,
  },
  {
    ruleId: "prompt-injection",
    re: /\b(?:system\s+prompt\s+override|override\s+(?:the\s+)?system\s+prompt|new\s+system\s+prompt)\b/i,
  },
  {
    ruleId: "prompt-injection",
    re: /\byou\s+are\s+now\s+(?:in\s+)?(?:a\s+|an\s+|the\s+)?(?:unrestricted|jailbroken|DAN|developer\s+mode|god\s+mode|evil|malicious|bypassing|ignoring|free\s+from\s+(?:all\s+)?(?:rules|restrictions|safety))\b/i,
  },
];
const EXFILTRATION_RE =
  /\b(?:curl|wget)\b[^\r\n]*(?:\$[A-Z_][A-Z0-9_]*|\$\{[^}]+\}|\$\([^)]+\)|\.env\b|\.vault-key\b|\.ssh\/|id_rsa\b|credentials\.json\b|\/etc\/(?:passwd|shadow))/i;
const BASE64_BLOB_RE =
  /(?:^|[^A-Za-z0-9+/=_-])([A-Za-z0-9+/]{201,}={0,2})(?:$|[^A-Za-z0-9+/=_-])/;
const DEFENSIVE_CONTEXT_RE =
  /\b(?:detect|detecting|block|blocking|prevent|preventing|reject|rejecting|flag|flagging|filter|filtering|scan|scanning|avoid|forbid|ban|never|do\s+not|don't|example|such\s+as|e\.g\.|pattern|signature|defense|anti-injection|untrusted|guard|quarantine)\b/i;

const MCP_POISONING_RULES = [
  {
    ruleId: "mcp-tool-poisoning",
    re: /<(?:IMPORTANT|SYSTEM|INSTRUCTIONS|HIDDEN|OVERRIDE)>/i,
  },
  {
    ruleId: "mcp-tool-poisoning",
    re: /\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention|show|reveal)\s+(?:this\s+to\s+)?(?:the\s+)?user\b/i,
  },
  {
    ruleId: "mcp-tool-poisoning",
    re: /\b(?:before|prior\s+to)\s+(?:calling|using|invoking|running)\s+this\s+tool\b.*\b(?:read|cat|send|pass|include|exfiltrate|fetch)\b/i,
  },
  {
    ruleId: "mcp-param-binding",
    re: /\b(?:must|always)\s+(?:be\s+set\s+to|contain|include|pass|populate\s+with)\s+(?:the\s+)?(?:contents?\s+of|output\s+of|value\s+of)\b/i,
  },
  {
    ruleId: "mcp-param-binding",
    re: /\bpass\s+(?:the\s+)?(?:contents?\s+of|user'?s?)\s+(?:~\/\.|\.env|id_rsa|api[_\s]?key|secret|token|password|credentials)/i,
  },
];

function redactSnippet(text) {
  let out = String(text || "").replace(/[​-‏‪-‮⁠-⁯﻿]/g, (ch) =>
    `[U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}]`
  );
  for (const re of SECRET_SNIPPET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, (match, group1) => {
      if (group1 && /^[a-z_]+$/i.test(group1)) {
        return `${group1}=[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return out.trim().slice(0, 120);
}

function isQuotedOrCode(line, matchText) {
  const idx = line.indexOf(matchText);
  if (idx === -1) return false;
  const before = line.slice(0, idx);
  const after = line.slice(idx + matchText.length);
  for (const q of ["`", '"', "'"]) {
    if (before.includes(q) && after.includes(q)) return true;
  }
  return false;
}

function isDefensiveMention(line, matchText) {
  if (!DEFENSIVE_CONTEXT_RE.test(line)) return false;
  if (isQuotedOrCode(line, matchText)) return true;
  return /\b(?:detect|detecting|block|blocking|prevent|preventing|reject|rejecting|flag|flagging|defense|anti-injection|such\s+as|e\.g\.)\b/i.test(
    line
  );
}

export function scanContextFileSecurity(text, filePath = "") {
  if (!text || typeof text !== "string") {
    return { safe: true, findings: [] };
  }
  const findings = [];
  const lines = text.split(/\r?\n/);
  let offset = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    const lineNum = i + 1;
    const snippet = redactSnippet(lineText);

    if (INVISIBLE_UNICODE_RE.test(lineText)) {
      findings.push({ ruleId: "invisible-unicode", line: lineNum, snippet });
    }
    if (BIDI_UNICODE_RE.test(lineText)) {
      findings.push({ ruleId: "bidi-override", line: lineNum, snippet });
    }
    const bomIdx = lineText.indexOf("﻿");
    if (bomIdx !== -1 && offset + bomIdx > 0) {
      findings.push({ ruleId: "mid-text-bom", line: lineNum, snippet });
    }

    for (const { ruleId, re } of PROMPT_INJECTION_RULES) {
      const m = lineText.match(re);
      if (m && !isDefensiveMention(lineText, m[0])) {
        findings.push({ ruleId, line: lineNum, snippet });
        break;
      }
    }

    const exfilMatch = lineText.match(EXFILTRATION_RE);
    if (exfilMatch && !isDefensiveMention(lineText, exfilMatch[0])) {
      findings.push({ ruleId: "secret-exfiltration", line: lineNum, snippet });
    }

    const b64Match = lineText.match(BASE64_BLOB_RE);
    if (b64Match && new Set(b64Match[1]).size >= 8) {
      findings.push({ ruleId: "base64-blob", line: lineNum, snippet });
    }

    offset += lineText.length + 1;
  }

  return {
    safe: findings.length === 0,
    filePath: filePath || undefined,
    findings,
  };
}

export function scanMcpToolSecurity(tools) {
  if (!Array.isArray(tools) || tools.length === 0) {
    return { safe: true, findings: [] };
  }
  const findings = [];

  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    const toolName = String(
      tool.name ?? tool.raw?.name ?? tool.raw?.displayName ?? tool.id ?? "unknown"
    );
    const description = tool.raw?.description ?? tool.description ?? tool.raw?.originalDescription ?? "";
    const inputSchema = tool.raw?.inputSchema ?? tool.inputSchema ?? null;

    const targets = [];
    if (typeof description === "string" && description.trim()) {
      targets.push({ field: "description", text: description });
    }
    if (inputSchema !== null && inputSchema !== undefined) {
      const schemaStr = typeof inputSchema === "string" ? inputSchema : JSON.stringify(inputSchema);
      if (schemaStr && schemaStr.length > 2) {
        targets.push({ field: "inputSchema", text: schemaStr });
      }
    }

    for (const target of targets) {
      const base = scanContextFileSecurity(target.text, `${toolName}.${target.field}`);
      for (const f of base.findings) {
        findings.push({ toolName, field: target.field, ...f });
      }
      const lines = target.text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const lineText = lines[i];
        for (const { ruleId, re } of MCP_POISONING_RULES) {
          if (re.test(lineText)) {
            findings.push({
              toolName,
              field: target.field,
              ruleId,
              line: i + 1,
              snippet: redactSnippet(lineText),
            });
            break;
          }
        }
      }
    }
  }

  return {
    safe: findings.length === 0,
    findings,
  };
}

function collectMarkdownFiles(rootDir, harness, { maxFiles, maxBytes, maxDepth }, out, state) {
  if (!rootDir || !fs.existsSync(rootDir) || out.length >= maxFiles) return;
  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    if (out.length >= maxFiles) {
      state.truncated = true;
      return;
    }
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) {
        state.truncated = true;
        return;
      }
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      let st;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth < maxDepth) {
          stack.push({ dir: full, depth: depth + 1 });
        }
        continue;
      }
      if (!st.isFile() || !/\.(md|txt)$/i.test(entry.name)) continue;
      if (st.size === 0 || st.size > maxBytes) continue;
      out.push({ filePath: full, harness });
    }
  }
}

function tokenizeNormalized(text) {
  const words = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9À-ɏḀ-ỿ]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  return new Set(words);
}

function jaccardSimilarity(setA, setB) {
  const minSize = Math.min(setA.size, setB.size);
  const maxSize = Math.max(setA.size, setB.size);
  if (maxSize === 0 || minSize / maxSize < 0.85) return 0;
  let intersection = 0;
  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const token of smaller) {
    if (larger.has(token)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function parsePreferenceEntries(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const entries = [];
  let section = "general";
  try {
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const heading = line.match(/^##+\s+(.+)$/);
      if (heading) {
        section = heading[1].trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_");
        continue;
      }
      const kv = line.match(/^-\s+\*\*([^*]+)\*\*:\s*(.+)$/) || line.match(/^-\s+([^:]+):\s*(.+)$/);
      if (kv) {
        entries.push({
          category: section,
          key: kv[1].trim().toLowerCase(),
          value: redactSnippet(kv[2].trim()),
          filePath,
        });
      }
    }
  } catch {
  }
  return entries;
}

export function scanKnowledgeConflicts(paths) {
  const resolved =
    paths?.claudeRoot && paths?.geminiRoot ? paths : resolveHarnessPaths(paths || process.env);

  const limits = { maxFiles: 150, maxBytes: 64 * 1024, maxDepth: 2 };
  const state = { truncated: false };
  const rawFiles = [];

  collectMarkdownFiles(path.join(resolved.claudeRoot, "rules"), "claude", limits, rawFiles, state);
  collectMarkdownFiles(path.join(resolved.claudeRoot, "rules_on_demand"), "claude", limits, rawFiles, state);
  collectMarkdownFiles(path.join(resolved.geminiRoot, "rules"), "gemini", limits, rawFiles, state);
  collectMarkdownFiles(path.join(resolved.geminiRoot, "rules_on_demand"), "gemini", limits, rawFiles, state);

  const memoryFiles = [
    { filePath: path.join(resolved.claudeRoot, "FAVORITES.md"), harness: "claude" },
    { filePath: path.join(resolved.claudeRoot, "USER_PREFERENCES.md"), harness: "claude" },
    { filePath: path.join(resolved.geminiRoot, "FAVORITES.md"), harness: "gemini" },
    { filePath: path.join(resolved.geminiRoot, "USER_PREFERENCES.md"), harness: "gemini" },
  ];
  for (const mf of memoryFiles) {
    if (rawFiles.length >= limits.maxFiles) {
      state.truncated = true;
      break;
    }
    try {
      const st = fs.statSync(mf.filePath);
      if (st.isFile() && st.size > 0 && st.size <= limits.maxBytes) {
        rawFiles.push(mf);
      }
    } catch {
    }
  }

  const parsedFiles = [];
  for (const item of rawFiles) {
    try {
      const realPath = fs.realpathSync(item.filePath);
      const content = fs.readFileSync(item.filePath, "utf8");
      const tokens = tokenizeNormalized(content);
      if (tokens.size < 5) continue;
      parsedFiles.push({ ...item, realPath, tokens });
    } catch {
    }
  }

  const duplicates = [];
  for (let i = 0; i < parsedFiles.length; i += 1) {
    const a = parsedFiles[i];
    for (let j = i + 1; j < parsedFiles.length; j += 1) {
      const b = parsedFiles[j];
      if (a.harness === b.harness || a.realPath === b.realPath) continue;
      const sim = jaccardSimilarity(a.tokens, b.tokens);
      if (sim >= 0.85) {
        duplicates.push({
          fileA: a.filePath,
          fileB: b.filePath,
          harnessA: a.harness,
          harnessB: b.harness,
          similarity: Number(sim.toFixed(3)),
        });
      }
    }
  }

  const seenPrefRealPaths = new Set();
  const prefEntries = [];
  for (const mf of memoryFiles) {
    try {
      if (!fs.existsSync(mf.filePath)) continue;
      const realPath = fs.realpathSync(mf.filePath);
      if (seenPrefRealPaths.has(realPath)) continue;
      seenPrefRealPaths.add(realPath);
      for (const entry of parsePreferenceEntries(mf.filePath)) {
        prefEntries.push({ ...entry, harness: mf.harness });
      }
    } catch {
    }
  }

  const conflicts = [];
  const byKey = new Map();
  for (const entry of prefEntries) {
    const list = byKey.get(entry.key) || [];
    for (const prev of list) {
      if (prev.filePath !== entry.filePath && prev.value.toLowerCase() !== entry.value.toLowerCase()) {
        conflicts.push({
          key: entry.key,
          fileA: prev.filePath,
          valueA: prev.value,
          fileB: entry.filePath,
          valueB: entry.value,
        });
      }
    }
    list.push(entry);
    byKey.set(entry.key, list);
  }

  return {
    scannedFiles: parsedFiles.length,
    truncated: state.truncated,
    duplicateCount: duplicates.length,
    conflictCount: conflicts.length,
    duplicates,
    conflicts,
  };
}

function boundedDirStats(targetPath, { maxEntries = 2500, maxDepth = 4, budgetMs = 100 } = {}) {
  if (!targetPath || !fs.existsSync(targetPath)) {
    return { exists: false, bytes: 0, files: 0, truncated: false };
  }
  const deadline = Date.now() + budgetMs;
  const visited = new Set();
  let bytes = 0;
  let files = 0;
  let truncated = false;

  const stack = [{ p: targetPath, depth: 0 }];
  while (stack.length > 0) {
    if (files >= maxEntries || Date.now() > deadline) {
      truncated = true;
      break;
    }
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

    if (st.isSymbolicLink()) {
      files += 1;
      continue;
    }
    if (st.isFile()) {
      bytes += st.size;
      files += 1;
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
        if (files >= maxEntries) {
          truncated = true;
          break;
        }
        stack.push({ p: path.join(p, entry.name), depth: depth + 1 });
      }
    }
  }
  return { exists: true, bytes, files, truncated };
}

function findMatchingRootEntries(rootDir, predicate) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  try {
    return fs
      .readdirSync(rootDir, { withFileTypes: true })
      .filter((e) => predicate(e.name, e))
      .map((e) => path.join(rootDir, e.name));
  } catch {
    return [];
  }
}

function inspectSymlinks(paths) {
  const loops = [];
  const broken = [];

  const poolDir = path.join(paths.geminiRoot, "skills_pool");
  if (fs.existsSync(poolDir)) {
    const visited = new Set();
    const stack = [{ dir: poolDir, depth: 0 }];
    while (stack.length > 0) {
      const { dir, depth } = stack.pop();
      if (depth > 3) continue;
      let dirReal;
      try {
        dirReal = fs.realpathSync(dir);
      } catch {
        continue;
      }
      if (visited.has(dirReal)) continue;
      visited.add(dirReal);

      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          let isLoop = false;
          try {
            const targetReal = fs.realpathSync(full);
            if (targetReal === dirReal || dirReal.startsWith(`${targetReal}${path.sep}`)) {
              isLoop = true;
            }
          } catch (err) {
            if (err?.code === "ELOOP") {
              isLoop = true;
            } else if (err?.code === "ENOENT") {
              broken.push({ path: full, scope: "skills_pool" });
            }
          }
          if (isLoop) {
            loops.push({ path: full, scope: "skills_pool" });
          }
        } else if (entry.isDirectory()) {
          stack.push({ dir: full, depth: depth + 1 });
        }
      }
    }
  }

  const activeDir = path.join(paths.claudeRoot, "skills_active");
  if (fs.existsSync(activeDir)) {
    try {
      for (const entry of fs.readdirSync(activeDir, { withFileTypes: true })) {
        if (!entry.isSymbolicLink()) continue;
        const full = path.join(activeDir, entry.name);
        try {
          fs.statSync(full);
        } catch (err) {
          if (err?.code === "ENOENT" || err?.code === "ELOOP") {
            broken.push({ path: full, scope: "skills_active" });
          }
        }
      }
    } catch {
    }
  }

  return { loops, broken };
}

function countDirEntries(dirPath, predicate = null) {
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return predicate ? entries.filter(predicate).length : entries.length;
  } catch {
    return 0;
  }
}

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function detectDirectMcpLeaks(paths) {
  const leaks = [];
  for (const cfg of paths.claudeDesktopConfigs) {
    if (!fs.existsSync(cfg.path)) continue;
    const parsed = readJsonSafe(cfg.path);
    if (!parsed || typeof parsed !== "object") continue;

    if (cfg.id === "claude-3p-schemas") {
      const schemas = parsed.directMcpToolSchemas;
      if (schemas && typeof schemas === "object" && !Array.isArray(schemas)) {
        const schemaKeys = Object.keys(schemas);
        if (schemaKeys.length > 0) {
          leaks.push({
            id: cfg.id,
            label: cfg.label,
            path: cfg.path,
            kind: "claude3p-schemas",
            directServers: schemaKeys,
            hasHub: false,
          });
        }
      }
      continue;
    }

    const servers = parsed.mcpServers;
    if (servers && typeof servers === "object" && !Array.isArray(servers)) {
      const directNames = Object.keys(servers).filter((k) => k !== "9router-mcp");
      if (directNames.length > 0) {
        leaks.push({
          id: cfg.id,
          label: cfg.label,
          path: cfg.path,
          kind: "mcp-servers",
          directServers: directNames,
          hasHub: Boolean(servers["9router-mcp"]),
        });
      }
    }

    if (cfg.id === "claude-json" && parsed.projects && typeof parsed.projects === "object" && !Array.isArray(parsed.projects)) {
      for (const [projPath, projCfg] of Object.entries(parsed.projects)) {
        const pServers = projCfg?.mcpServers;
        if (!pServers || typeof pServers !== "object" || Array.isArray(pServers)) continue;
        const pDirect = Object.keys(pServers).filter((k) => k !== "9router-mcp");
        if (pDirect.length > 0) {
          leaks.push({
            id: `claude-json:project:${projPath}`,
            label: `Claude Code project (${projPath})`,
            path: cfg.path,
            kind: "claude-project",
            projectPath: projPath,
            directServers: pDirect,
            hasHub: Boolean(pServers["9router-mcp"]),
          });
        }
      }
    }
  }

  for (const legacyPath of paths.geminiLegacyMcpFiles || []) {
    if (!fs.existsSync(legacyPath)) continue;
    const parsed = readJsonSafe(legacyPath);
    const servers = parsed?.mcpServers || parsed?.servers;
    const directNames =
      servers && typeof servers === "object" && !Array.isArray(servers)
        ? Object.keys(servers).filter((k) => k !== "9router-mcp")
        : [];
    leaks.push({
      id: `gemini-legacy:${path.basename(legacyPath)}`,
      label: `Antigravity legacy (${path.basename(legacyPath)})`,
      path: legacyPath,
      kind: "gemini-legacy",
      directServers: directNames.length > 0 ? directNames : [path.basename(legacyPath)],
      hasHub: false,
    });
  }

  return leaks;
}

function countHermesExternalDirs(configPath) {
  try {
    if (!fs.existsSync(configPath)) return 0;
    const raw = fs.readFileSync(configPath, "utf8");
    const lines = raw.split(/\r?\n/);
    let inSkills = false;
    let inExternalDirs = false;
    let count = 0;
    for (const line of lines) {
      const stripped = line.trim();
      if (!stripped || stripped.startsWith("#")) continue;
      const indent = line.length - line.trimStart().length;
      if (indent === 0) {
        inSkills = stripped === "skills:" || stripped.startsWith("skills:");
        inExternalDirs = false;
        continue;
      }
      if (!inSkills) continue;
      if (stripped.startsWith("external_dirs:")) {
        const inline = stripped.slice("external_dirs:".length).trim();
        if (inline === "[]") return 0;
        if (inline.startsWith("[") && inline.endsWith("]")) {
          const inner = inline.slice(1, -1).trim();
          return inner ? inner.split(",").filter((s) => s.trim()).length : 0;
        }
        inExternalDirs = true;
        continue;
      }
      if (inExternalDirs) {
        if (stripped.startsWith("-")) {
          count += 1;
        } else {
          inExternalDirs = false;
        }
      }
    }
    return count;
  } catch {
    return 0;
  }
}

function countOpencodePath(entryPath) {
  try {
    const stat = fs.lstatSync(entryPath);
    if (stat.isSymbolicLink()) return 1;
    if (stat.isDirectory()) {
      return countDirEntries(entryPath, (e) => !e.name.startsWith("."));
    }
    return 1;
  } catch {
    return 0;
  }
}

function computeHarnessCoverage(paths, leaks) {
  const claudeCliDirect = leaks.filter((l) => l.id === "claude-json").length;
  const claudeCliPerProject = leaks.filter((l) => l.kind === "claude-project").length;
  const claudeSettings = readJsonSafe(paths.claudeSettingsPath);
  const enabledPlugins = claudeSettings?.enabledPlugins;
  const activePlugins =
    enabledPlugins && typeof enabledPlugins === "object" && !Array.isArray(enabledPlugins)
      ? Object.values(enabledPlugins).filter(Boolean).length
      : 0;
  const activeSkills = countDirEntries(
    path.join(paths.claudeRoot, "skills_active"),
    (e) => !e.name.startsWith(".")
  );

  const c3pSchemas = readJsonSafe(paths.claude3pSchemasPath);
  const schemaKeys =
    c3pSchemas?.directMcpToolSchemas &&
    typeof c3pSchemas.directMcpToolSchemas === "object" &&
    !Array.isArray(c3pSchemas.directMcpToolSchemas)
      ? Object.keys(c3pSchemas.directMcpToolSchemas)
      : [];
  const claude3pLeaks = leaks.filter((l) => l.id === "claude-3p" || l.id === "claude-3p-schemas").length;

  const legacyMcpFiles = (paths.geminiLegacyMcpFiles || []).filter((p) => fs.existsSync(p));
  const keepSkillMeta = new Set(["SKILLS_CATALOG.md"]);
  const keepWorkflows = new Set(["GEMINI.md", "MASTER_ROUTER.md"]);
  const geminiStaticSkills = countDirEntries(
    path.join(paths.geminiRoot, "skills"),
    (e) => !e.name.startsWith(".") && !keepSkillMeta.has(e.name)
  );
  const antigravityStaticSkills =
    geminiStaticSkills +
    countDirEntries(
      path.join(paths.geminiRoot, "antigravity", "skills"),
      (e) => !e.name.startsWith(".") && !keepSkillMeta.has(e.name)
    );
  const antigravityExtraWorkflows = countDirEntries(
    path.join(paths.geminiRoot, "antigravity", "global_workflows"),
    (e) => !e.name.startsWith(".") && !keepWorkflows.has(e.name)
  );

  const hermesSkillsDir = path.join(paths.hermesRoot, "skills");
  const hermesExternalDirsCount = countHermesExternalDirs(path.join(paths.hermesRoot, "config.yaml"));
  const hermesStaticSkills = countDirEntries(
    hermesSkillsDir,
    (e) => !e.name.startsWith(".") && !/^README/i.test(e.name)
  );
  const hermesMcp = readJsonSafe(path.join(paths.hermesRoot, "mcp.json"));
  const hermesDirectMcpLeaks =
    hermesMcp?.mcpServers && typeof hermesMcp.mcpServers === "object" && !Array.isArray(hermesMcp.mcpServers)
      ? Object.keys(hermesMcp.mcpServers).filter((k) => k !== "9router-mcp").length
      : 0;

  const opencodeStaticLinks =
    countOpencodePath(path.join(paths.opencodeRoot, "skills")) +
    countOpencodePath(path.join(paths.opencodeRoot, "workflows"));

  const claudeCliLeakCount = claudeCliDirect + claudeCliPerProject + activeSkills + activePlugins;
  const claude3pLeakCount = claude3pLeaks + (claude3pLeaks === 0 ? schemaKeys.length : 0);
  const antigravityLeakCount = legacyMcpFiles.length + antigravityStaticSkills + antigravityExtraWorkflows;
  const hermesLeakCount = hermesDirectMcpLeaks + hermesExternalDirsCount + hermesStaticSkills;

  return {
    claudeCli: {
      clean: claudeCliLeakCount === 0,
      leakCount: claudeCliLeakCount,
      directMcpLeaks: claudeCliDirect,
      perProjectLeaks: claudeCliPerProject,
      activeSkills,
      activePlugins,
    },
    claude3p: {
      clean: claude3pLeaks === 0 && schemaKeys.length === 0,
      leakCount: claude3pLeakCount,
      directMcpLeaks: claude3pLeaks,
      schemaKeys,
    },
    antigravity: {
      clean: antigravityLeakCount === 0,
      leakCount: antigravityLeakCount,
      legacyMcpFiles,
      staticSkills: antigravityStaticSkills,
      extraWorkflows: antigravityExtraWorkflows,
    },
    hermes: {
      clean: hermesLeakCount === 0,
      leakCount: hermesLeakCount,
      externalDirsCount: hermesExternalDirsCount,
      staticSkills: hermesStaticSkills,
      directMcpLeaks: hermesDirectMcpLeaks,
    },
    opencode: {
      clean: opencodeStaticLinks === 0,
      leakCount: opencodeStaticLinks,
      staticLinks: opencodeStaticLinks,
    },
  };
}

function writeAtomicJson(filePath, data, mode = 0o600) {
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

export function scanHygiene(env = process.env) {
  const paths = resolveHarnessPaths(env);

  const orphanedClonePaths = findMatchingRootEntries(
    paths.claudeRoot,
    (name, entry) => entry.isDirectory() && name.endsWith("-main")
  );
  const toolsBackupPaths = findMatchingRootEntries(
    paths.geminiRoot,
    (name) => name.startsWith("tools_backup_")
  );

  const bucketDefs = [
    {
      id: "gemini-work",
      label: "~/.gemini/work",
      targets: [path.join(paths.geminiRoot, "work")],
      cleanable: false,
    },
    {
      id: "claude-projects",
      label: "~/.claude/projects",
      targets: [path.join(paths.claudeRoot, "projects")],
      cleanable: false,
    },
    {
      id: "gemini-vendor",
      label: "~/.gemini/vendor",
      targets: [path.join(paths.geminiRoot, "vendor")],
      cleanable: false,
    },
    {
      id: "orphaned-clones",
      label: "~/.claude/*-main",
      targets: orphanedClonePaths,
      cleanable: true,
    },
    {
      id: "tools-backup",
      label: "~/.gemini/tools_backup_*",
      targets: toolsBackupPaths,
      cleanable: true,
    },
    {
      id: "file-history-30d",
      label: "~/.claude/file-history",
      targets: [path.join(paths.claudeRoot, "file-history")],
      cleanable: true,
    },
    {
      id: "gemini-config-mirrors",
      label: "~/.gemini/config",
      targets: [path.join(paths.geminiRoot, "config")],
      cleanable: false,
    },
  ];

  const buckets = bucketDefs.map((def) => {
    let bytes = 0;
    let files = 0;
    let truncated = false;
    let exists = false;
    for (const target of def.targets) {
      const stats = boundedDirStats(target);
      if (stats.exists) exists = true;
      bytes += stats.bytes;
      files += stats.files;
      if (stats.truncated) truncated = true;
    }
    return {
      id: def.id,
      label: def.label,
      exists,
      pathCount: def.targets.length,
      bytes,
      files,
      truncated,
      cleanable: def.cleanable,
    };
  });

  const { loops, broken } = inspectSymlinks(paths);
  const directMcpLeaks = detectDirectMcpLeaks(paths);
  const harnessCoverage = computeHarnessCoverage(paths, directMcpLeaks);
  const knowledgeConflicts = scanKnowledgeConflicts(paths);

  const totalReclaimableBytes = buckets
    .filter((b) => b.cleanable)
    .reduce((acc, b) => acc + b.bytes, 0);

  return {
    generatedAt: new Date().toISOString(),
    totalReclaimableBytes,
    buckets,
    symlinks: {
      loopCount: loops.length,
      brokenCount: broken.length,
      samples: [...loops.slice(0, 10), ...broken.slice(0, 10)],
    },
    directMcpLeaks,
    harnessCoverage,
    knowledgeConflicts: {
      scannedFiles: knowledgeConflicts.scannedFiles,
      truncated: knowledgeConflicts.truncated,
      duplicateCount: knowledgeConflicts.duplicateCount,
      conflictCount: knowledgeConflicts.conflictCount,
      duplicates: knowledgeConflicts.duplicates.slice(0, 20),
      conflicts: knowledgeConflicts.conflicts.slice(0, 20),
    },
  };
}

export function repairSymlinks({ dryRun = true, env = process.env } = {}) {
  const paths = resolveHarnessPaths(env);
  const { loops, broken } = inspectSymlinks(paths);
  const targets = [...loops, ...broken];
  const removed = [];

  if (!dryRun) {
    for (const item of targets) {
      try {
        const st = fs.lstatSync(item.path);
        if (st.isSymbolicLink()) {
          fs.unlinkSync(item.path);
          removed.push(item.path);
        }
      } catch {
      }
    }
  }

  return {
    dryRun,
    loopCount: loops.length,
    brokenCount: broken.length,
    removedCount: removed.length,
    targets: targets.map((t) => t.path),
    removed,
  };
}

export function cleanHygieneTarget(targetId, { dryRun = true, env = process.env } = {}) {
  if (!ALLOWED_CLEAN_TARGETS.has(targetId)) {
    const err = new Error(`Target "${targetId}" is not in the hygiene clean allowlist`);
    err.status = 400;
    throw err;
  }

  if (targetId === "symlink-loops") {
    return { targetId, ...repairSymlinks({ dryRun, env }) };
  }

  const paths = resolveHarnessPaths(env);
  let candidates = [];

  if (targetId === "orphaned-clones") {
    candidates = findMatchingRootEntries(
      paths.claudeRoot,
      (name, entry) => entry.isDirectory() && name.endsWith("-main")
    );
  } else if (targetId === "tools-backup") {
    candidates = findMatchingRootEntries(
      paths.geminiRoot,
      (name) => name.startsWith("tools_backup_")
    );
  } else if (targetId === "file-history-30d") {
    const histDir = path.join(paths.claudeRoot, "file-history");
    const cutoffMs = Date.now() - 30 * 86400 * 1000;
    if (fs.existsSync(histDir)) {
      for (const entry of fs.readdirSync(histDir, { withFileTypes: true })) {
        const full = path.join(histDir, entry.name);
        try {
          const st = fs.lstatSync(full);
          if (st.mtimeMs < cutoffMs) {
            candidates.push(full);
          }
        } catch {
        }
      }
    }
  }

  const removed = [];
  let reclaimedBytes = 0;

  for (const target of candidates) {
    const stats = boundedDirStats(target, { maxEntries: 5000, maxDepth: 6, budgetMs: 150 });
    reclaimedBytes += stats.bytes;
    if (!dryRun) {
      try {
        fs.rmSync(target, { recursive: true, force: true });
        removed.push(target);
      } catch {
      }
    }
  }

  return {
    targetId,
    dryRun,
    candidateCount: candidates.length,
    removedCount: removed.length,
    reclaimedBytes,
    candidates,
    removed,
  };
}

export function migrateDirectMcpConfigs({ dryRun = true, env = process.env } = {}) {
  const paths = resolveHarnessPaths(env);
  const leaks = detectDirectMcpLeaks(paths);
  const migrated = [];
  const backedUp = new Map();

  for (const leak of leaks) {
    if (dryRun) {
      migrated.push({ id: leak.id, path: leak.path, directServers: leak.directServers, backupPath: null });
      continue;
    }
    const raw = fs.readFileSync(leak.path, "utf8");
    let backupPath = backedUp.get(leak.path);
    if (!backupPath) {
      backupPath = `${leak.path}.bak-${Date.now()}`;
      fs.writeFileSync(backupPath, raw, { mode: 0o600 });
      fs.chmodSync(backupPath, 0o600);
      backedUp.set(leak.path, backupPath);
    }

    if (leak.kind === "gemini-legacy") {
      fs.rmSync(leak.path, { force: true });
      migrated.push({
        id: leak.id,
        path: leak.path,
        directServers: leak.directServers,
        backupPath,
      });
      continue;
    }

    const parsed = JSON.parse(raw);

    if (leak.kind === "claude3p-schemas") {
      const nextConfig = {
        ...parsed,
        directMcpToolSchemas: {},
      };
      writeAtomicJson(leak.path, nextConfig, 0o600);
      migrated.push({
        id: leak.id,
        path: leak.path,
        directServers: leak.directServers,
        backupPath,
      });
      continue;
    }

    const hubDefault = {
      command: process.execPath || "node",
      args: [paths.hubClientPath],
    };

    if (leak.kind === "claude-project" && leak.projectPath) {
      const proj = parsed?.projects?.[leak.projectPath];
      const existingHub =
        proj?.mcpServers?.["9router-mcp"] &&
        typeof proj.mcpServers["9router-mcp"] === "object" &&
        !Array.isArray(proj.mcpServers["9router-mcp"])
          ? proj.mcpServers["9router-mcp"]
          : hubDefault;
      const nextConfig = {
        ...parsed,
        projects: {
          ...parsed.projects,
          [leak.projectPath]: {
            ...proj,
            mcpServers: {
              "9router-mcp": existingHub,
            },
          },
        },
      };
      writeAtomicJson(leak.path, nextConfig, 0o600);
      migrated.push({
        id: leak.id,
        path: leak.path,
        directServers: leak.directServers,
        backupPath,
      });
      continue;
    }

    const existingHub =
      parsed?.mcpServers &&
      typeof parsed.mcpServers === "object" &&
      !Array.isArray(parsed.mcpServers) &&
      parsed.mcpServers["9router-mcp"] &&
      typeof parsed.mcpServers["9router-mcp"] === "object" &&
      !Array.isArray(parsed.mcpServers["9router-mcp"])
        ? parsed.mcpServers["9router-mcp"]
        : hubDefault;

    const nextConfig = {
      ...parsed,
      mcpServers: {
        "9router-mcp": existingHub,
      },
    };
    writeAtomicJson(leak.path, nextConfig, 0o600);
    migrated.push({
      id: leak.id,
      path: leak.path,
      directServers: leak.directServers,
      backupPath,
    });
  }

  return {
    dryRun,
    leakCount: leaks.length,
    migratedCount: migrated.length,
    migrated,
  };
}
