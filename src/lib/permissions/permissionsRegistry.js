import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

let writeQueue = Promise.resolve();

function enqueueWrite(task) {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => {});
  return next;
}

function getBaseHome() {
  return process.env.NATIVE_PERMISSIONS_HOME?.trim() || os.homedir();
}

export const CLAUDE_DENY_PRESETS = [
  { id: "block-rm-rf", label: "Block rm -rf /", rule: "Bash(rm -rf /*)" },
  { id: "block-pipe-shell", label: "Block curl | sh", rule: "Bash(curl *|sh*)" },
  { id: "block-9router-jwt", label: "Block reading 9Router jwt-secret", rule: "Read(~/.9router/jwt-secret)" },
  { id: "block-env-files", label: "Block reading .env files", rule: "Read(**/.env)" },
  { id: "block-ssh-keys", label: "Block reading SSH private keys", rule: "Read(~/.ssh/id_*)" },
];

export const CLAUDE_MODES = ["default", "acceptEdits", "plan", "bypassPermissions"];

const HERMES_POLICY_VALIDATORS = {
  "approvals.mode": (v) => v === "off" || v === "manual" || v === "smart",
  "approvals.destructive_slash_confirm": (v) => typeof v === "boolean",
  "tool_loop_guardrails.hard_stop_enabled": (v) => typeof v === "boolean",
  "security.redact_secrets": (v) => typeof v === "boolean",
};

export const SENSITIVE_PATH_SPECS = [
  { id: "dir-9router", relPath: ".9router", kind: "dir", expectedModeInt: 0o700, expectedMode: "700" },
  { id: "dir-9router-db", relPath: ".9router/db", kind: "dir", expectedModeInt: 0o700, expectedMode: "700" },
  { id: "file-jwt-secret", relPath: ".9router/jwt-secret", kind: "file", expectedModeInt: 0o600, expectedMode: "600" },
  { id: "file-machine-id", relPath: ".9router/machine-id", kind: "file", expectedModeInt: 0o600, expectedMode: "600" },
  { id: "file-data-sqlite", relPath: ".9router/db/data.sqlite", kind: "file", expectedModeInt: 0o600, expectedMode: "600" },
  { id: "file-mcp-servers", relPath: ".9router/mcp-servers.json", kind: "file", expectedModeInt: 0o600, expectedMode: "600" },
  { id: "file-disabled-hooks", relPath: ".9router/disabled-hooks.json", kind: "file", expectedModeInt: 0o600, expectedMode: "600" },
  { id: "file-claude-settings", relPath: ".claude/settings.json", kind: "file", expectedModeInt: 0o600, expectedMode: "600" },
  { id: "file-gemini-settings", relPath: ".gemini/settings.json", kind: "file", expectedModeInt: 0o600, expectedMode: "600" },
  { id: "file-antigravity-hooks", relPath: ".gemini/config/hooks.json", kind: "file", expectedModeInt: 0o600, expectedMode: "600" },
  { id: "file-hermes-config", relPath: ".hermes/config.yaml", kind: "file", expectedModeInt: 0o600, expectedMode: "600" },
  { id: "file-bridge-env", relPath: ".local/share/router-companions/mcp-stdio-bridge/bridge.env", kind: "file", expectedModeInt: 0o600, expectedMode: "600" },
  { id: "file-contextforge-gateway-env", relPath: ".local/share/router-companions/contextforge/gateway.env", kind: "file", expectedModeInt: 0o600, expectedMode: "600" },
  { id: "file-contextforge-native-mcp-env", relPath: ".local/share/router-companions/contextforge/9router-native-mcp.env", kind: "file", expectedModeInt: 0o600, expectedMode: "600" },
  { id: "file-contextforge-ide-mcp-env", relPath: ".local/share/router-companions/contextforge/ide-mcp-client.env", kind: "file", expectedModeInt: 0o600, expectedMode: "600" },
];

function readJsonFileSafe(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const raw = fs.readFileSync(filePath, "utf8");
    const data = JSON.parse(raw);
    return { exists: true, mode: stat.mode & 0o777, data };
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { exists: false, mode: null, data: null };
    }
    return { exists: true, mode: null, data: null };
  }
}

function readTextFileSafe(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const text = fs.readFileSync(filePath, "utf8");
    return { exists: true, mode: stat.mode & 0o777, text };
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { exists: false, mode: null, text: null };
    }
    return { exists: true, mode: null, text: null };
  }
}

function writeTextAtomic(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  fs.writeFileSync(tmpPath, content, { mode });
  fs.chmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, filePath);
}

function writeJsonAtomic(filePath, data, mode = 0o600) {
  writeTextAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`, mode);
}

function stripYamlInlineComment(rawVal) {
  const trimmed = rawVal.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    const endIdx = trimmed.indexOf(quote, 1);
    if (endIdx !== -1) return trimmed.slice(1, endIdx);
  }
  const commentIdx = trimmed.indexOf(" #");
  const val = commentIdx !== -1 ? trimmed.slice(0, commentIdx).trim() : trimmed;
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    return val.slice(1, -1);
  }
  return val;
}

function parseYamlBoolean(val) {
  if (val === "true") return true;
  if (val === "false") return false;
  return null;
}

function parseHermesConfigYaml(text) {
  const result = {
    approvals: {
      mode: null,
      destructive_slash_confirm: null,
    },
    tool_loop_guardrails: {
      hard_stop_enabled: null,
    },
    security: {
      redact_secrets: null,
      protected_instruction_files: null,
    },
    mcpServerNames: [],
  };

  if (typeof text !== "string" || !text) return result;

  const lines = text.split(/\r?\n/);
  let currentSection = null;
  let mcpIndent = null;
  const mcpSeen = new Set();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indentMatch = line.match(/^(\s*)/);
    const indent = indentMatch ? indentMatch[1].length : 0;

    if (indent === 0) {
      mcpIndent = null;
      const topMatch = line.match(/^([A-Za-z0-9_-]+):(.*)$/);
      if (!topMatch) {
        currentSection = null;
        continue;
      }
      const key = topMatch[1];
      const rest = stripYamlInlineComment(topMatch[2]);
      currentSection = rest === "" ? key : null;
      continue;
    }

    if (currentSection === "mcp_servers") {
      if (mcpIndent === null) mcpIndent = indent;
      if (indent === mcpIndent) {
        const srvMatch = line.match(/^\s+(['"]?)([A-Za-z0-9_.-]+)\1\s*:/);
        if (srvMatch && !mcpSeen.has(srvMatch[2])) {
          mcpSeen.add(srvMatch[2]);
          result.mcpServerNames.push(srvMatch[2]);
        }
      }
      continue;
    }

    const kvMatch = line.match(/^\s+([A-Za-z0-9_]+)\s*:(.*)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1];
    const val = stripYamlInlineComment(kvMatch[2]);

    if (currentSection === "approvals") {
      if (key === "mode") result.approvals.mode = val || null;
      else if (key === "destructive_slash_confirm") {
        result.approvals.destructive_slash_confirm = parseYamlBoolean(val);
      }
    } else if (currentSection === "tool_loop_guardrails") {
      if (key === "hard_stop_enabled") {
        result.tool_loop_guardrails.hard_stop_enabled = parseYamlBoolean(val);
      }
    } else if (currentSection === "security") {
      if (key === "redact_secrets") {
        result.security.redact_secrets = parseYamlBoolean(val);
      } else if (key === "protected_instruction_files") {
        result.security.protected_instruction_files = parseYamlBoolean(val);
      }
    }
  }

  return result;
}

function updateHermesYamlKey(text, section, key, value) {
  const formattedValue = typeof value === "boolean" ? String(value) : String(value);
  const lines = typeof text === "string" && text.length > 0 ? text.split(/\r?\n/) : [];
  const hasTrailingNewline = typeof text === "string" && text.endsWith("\n");
  if (hasTrailingNewline && lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  let sectionIdx = -1;
  let sectionEndIdx = lines.length;
  let keyIdx = -1;
  let childIndent = "  ";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = line.match(/^(\s*)/)[1].length;
    if (indent === 0) {
      if (sectionIdx !== -1) {
        sectionEndIdx = i;
        break;
      }
      const topMatch = line.match(/^([A-Za-z0-9_-]+):\s*(?:#.*)?$/);
      if (topMatch && topMatch[1] === section) {
        sectionIdx = i;
      }
    } else if (sectionIdx !== -1) {
      const kvMatch = line.match(/^(\s+)([A-Za-z0-9_]+)\s*:(.*)$/);
      if (kvMatch) {
        childIndent = kvMatch[1];
        if (kvMatch[2] === key) {
          keyIdx = i;
          break;
        }
      }
    }
  }

  if (keyIdx !== -1) {
    const existingLine = lines[keyIdx];
    const commentMatch = existingLine.match(/^(\s+[A-Za-z0-9_]+\s*:\s*[^#\n]*?)(\s+#.*)$/);
    if (commentMatch) {
      lines[keyIdx] = `${childIndent}${key}: ${formattedValue}${commentMatch[2]}`;
    } else {
      lines[keyIdx] = `${childIndent}${key}: ${formattedValue}`;
    }
  } else if (sectionIdx !== -1) {
    lines.splice(sectionIdx + 1, 0, `${childIndent}${key}: ${formattedValue}`);
  } else {
    lines.push(`${section}:`, `  ${key}: ${formattedValue}`);
  }

  return `${lines.join("\n")}\n`;
}

function auditSensitivePaths(baseHome) {
  return SENSITIVE_PATH_SPECS.map((spec) => {
    const absPath = path.join(baseHome, spec.relPath);
    try {
      const stat = fs.statSync(absPath);
      const actualMode = (stat.mode & 0o777).toString(8).padStart(3, "0");
      const typeOk = spec.kind === "dir" ? stat.isDirectory() : stat.isFile();
      const ok = typeOk && actualMode === spec.expectedMode;
      return {
        id: spec.id,
        relPath: spec.relPath,
        kind: spec.kind,
        expectedMode: spec.expectedMode,
        actualMode,
        exists: true,
        ok,
      };
    } catch {
      return {
        id: spec.id,
        relPath: spec.relPath,
        kind: spec.kind,
        expectedMode: spec.expectedMode,
        actualMode: null,
        exists: false,
        ok: true,
      };
    }
  });
}

function buildMcpClientStatus(id, label, exists, serverNames) {
  const usesHub = serverNames.includes("9router-mcp");
  const legacyNames = serverNames.filter((name) => name !== "9router-mcp");
  const legacyCount = legacyNames.length;
  return {
    id,
    label,
    exists,
    usesHub,
    legacyCount,
    legacyNames,
    synced: exists && usesHub && legacyCount === 0,
  };
}

function extractJsonMcpNames(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  const servers = data.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
  return Object.keys(servers);
}

export function isValidHermesPolicyField(field, value) {
  const validator = HERMES_POLICY_VALIDATORS[field];
  return typeof validator === "function" ? validator(value) : false;
}

export function getPermissionsState(routerSettings = {}) {
  const baseHome = getBaseHome();

  const claudeFile = readJsonFileSafe(path.join(baseHome, ".claude", "settings.json"));
  const claudeLocalFile = readJsonFileSafe(path.join(baseHome, ".claude", "settings.local.json"));
  const claudePerms = claudeFile.data?.permissions && typeof claudeFile.data.permissions === "object"
    ? claudeFile.data.permissions
    : {};
  const claudeLocalPerms = claudeLocalFile.data?.permissions && typeof claudeLocalFile.data.permissions === "object"
    ? claudeLocalFile.data.permissions
    : {};

  const claudeAllow = Array.isArray(claudePerms.allow)
    ? claudePerms.allow.filter((r) => typeof r === "string")
    : [];
  const claudeDeny = Array.isArray(claudePerms.deny)
    ? claudePerms.deny.filter((r) => typeof r === "string")
    : [];
  const localAllow = Array.isArray(claudeLocalPerms.allow)
    ? claudeLocalPerms.allow.filter((r) => typeof r === "string")
    : [];
  const localDeny = Array.isArray(claudeLocalPerms.deny)
    ? claudeLocalPerms.deny.filter((r) => typeof r === "string")
    : [];

  const denyPresets = CLAUDE_DENY_PRESETS.map((preset) => ({
    ...preset,
    enabled: claudeDeny.includes(preset.rule),
  }));

  const hermesFile = readTextFileSafe(path.join(baseHome, ".hermes", "config.yaml"));
  const hermesParsed = parseHermesConfigYaml(hermesFile.text);

  const geminiFile = readJsonFileSafe(path.join(baseHome, ".gemini", "settings.json"));
  const geminiAuthSelectedType = typeof geminiFile.data?.security?.auth?.selectedType === "string"
    ? geminiFile.data.security.auth.selectedType
    : null;

  const claudeCodeFile = readJsonFileSafe(path.join(baseHome, ".claude.json"));
  const claudeDesktopFile = readJsonFileSafe(
    path.join(baseHome, ".config", "Claude", "claude_desktop_config.json")
  );
  const antigravityFile = readJsonFileSafe(
    path.join(baseHome, ".gemini", "antigravity", "mcp_config.json")
  );

  const mcpClients = [
    buildMcpClientStatus("claude-code", "Claude Code", claudeCodeFile.exists, extractJsonMcpNames(claudeCodeFile.data)),
    buildMcpClientStatus("claude-desktop", "Claude Desktop", claudeDesktopFile.exists, extractJsonMcpNames(claudeDesktopFile.data)),
    buildMcpClientStatus("antigravity", "Antigravity", antigravityFile.exists, extractJsonMcpNames(antigravityFile.data)),
    buildMcpClientStatus("gemini-cli", "Gemini CLI", geminiFile.exists, extractJsonMcpNames(geminiFile.data)),
    buildMcpClientStatus("hermes", "Hermes", hermesFile.exists, hermesParsed.mcpServerNames),
  ];

  const filePermissions = auditSensitivePaths(baseHome);

  const router = {
    requireLogin: routerSettings?.requireLogin !== false,
    tunnelDashboardAccess: Boolean(routerSettings?.tunnelDashboardAccess),
    tunnelEnabled: Boolean(routerSettings?.tunnelEnabled),
    tailscaleEnabled: Boolean(routerSettings?.tailscaleEnabled),
  };

  const summary = {
    looseFiles: filePermissions.filter((item) => item.exists && !item.ok).length,
    syncedClients: mcpClients.filter((c) => c.synced).length,
    existingClients: mcpClients.filter((c) => c.exists).length,
    activeDenyPresets: denyPresets.filter((p) => p.enabled).length,
    totalDenyPresets: CLAUDE_DENY_PRESETS.length,
  };

  return {
    claude: {
      exists: claudeFile.exists,
      defaultMode: typeof claudePerms.defaultMode === "string" ? claudePerms.defaultMode : "default",
      skipDangerousModePermissionPrompt: Boolean(claudeFile.data?.skipDangerousModePermissionPrompt),
      allow: claudeAllow,
      deny: claudeDeny,
      denyPresets,
      local: {
        exists: claudeLocalFile.exists,
        allowCount: localAllow.length,
        denyCount: localDeny.length,
        allow: localAllow,
        deny: localDeny,
      },
    },
    hermes: {
      exists: hermesFile.exists,
      approvals: hermesParsed.approvals,
      tool_loop_guardrails: hermesParsed.tool_loop_guardrails,
      security: hermesParsed.security,
    },
    gemini: {
      exists: geminiFile.exists,
      authSelectedType: geminiAuthSelectedType,
    },
    router,
    filePermissions,
    mcpClients,
    summary,
  };
}

export async function setClaudeDefaultMode(defaultMode) {
  if (!CLAUDE_MODES.includes(defaultMode)) {
    throw new Error("Invalid Claude defaultMode");
  }
  return enqueueWrite(() => {
    const filePath = path.join(getBaseHome(), ".claude", "settings.json");
    const current = readJsonFileSafe(filePath);
    const root = current.data && typeof current.data === "object" && !Array.isArray(current.data)
      ? { ...current.data }
      : {};
    const perms = root.permissions && typeof root.permissions === "object" && !Array.isArray(root.permissions)
      ? { ...root.permissions }
      : {};
    perms.defaultMode = defaultMode;
    root.permissions = perms;
    root.skipDangerousModePermissionPrompt = defaultMode === "bypassPermissions";
    writeJsonAtomic(filePath, root, current.mode ?? 0o600);
    return { defaultMode, skipDangerousModePermissionPrompt: root.skipDangerousModePermissionPrompt };
  });
}

export async function toggleClaudeDenyPreset(presetId, enabled) {
  const preset = CLAUDE_DENY_PRESETS.find((item) => item.id === presetId);
  if (!preset || typeof enabled !== "boolean") {
    throw new Error("Invalid Claude deny preset");
  }
  return enqueueWrite(() => {
    const filePath = path.join(getBaseHome(), ".claude", "settings.json");
    const current = readJsonFileSafe(filePath);
    const root = current.data && typeof current.data === "object" && !Array.isArray(current.data)
      ? { ...current.data }
      : {};
    const perms = root.permissions && typeof root.permissions === "object" && !Array.isArray(root.permissions)
      ? { ...root.permissions }
      : {};
    const existingDeny = Array.isArray(perms.deny)
      ? perms.deny.filter((r) => typeof r === "string")
      : [];
    const nextDeny = enabled
      ? (existingDeny.includes(preset.rule) ? existingDeny : [...existingDeny, preset.rule])
      : existingDeny.filter((r) => r !== preset.rule);
    perms.deny = nextDeny;
    root.permissions = perms;
    writeJsonAtomic(filePath, root, current.mode ?? 0o600);
    return { presetId, enabled, rule: preset.rule };
  });
}

export async function setHermesPolicy(field, value) {
  if (!isValidHermesPolicyField(field, value)) {
    throw new Error("Invalid Hermes policy field or value");
  }
  const dotIdx = field.indexOf(".");
  const section = field.slice(0, dotIdx);
  const key = field.slice(dotIdx + 1);

  return enqueueWrite(() => {
    const filePath = path.join(getBaseHome(), ".hermes", "config.yaml");
    const current = readTextFileSafe(filePath);
    const nextText = updateHermesYamlKey(current.text || "", section, key, value);
    writeTextAtomic(filePath, nextText, current.mode ?? 0o600);
    return { field, value };
  });
}

export async function hardenHostFilePermissions() {
  return enqueueWrite(() => {
    const baseHome = getBaseHome();
    let hardenedCount = 0;
    let checked = 0;

    for (const spec of SENSITIVE_PATH_SPECS) {
      const absPath = path.join(baseHome, spec.relPath);
      try {
        const stat = fs.statSync(absPath);
        const typeOk = spec.kind === "dir" ? stat.isDirectory() : stat.isFile();
        if (!typeOk) continue;
        checked += 1;
        if ((stat.mode & 0o777) !== spec.expectedModeInt) {
          fs.chmodSync(absPath, spec.expectedModeInt);
          hardenedCount += 1;
        }
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
    }

    return { hardenedCount, checked };
  });
}

async function probeLoopbackHealth(url) {
  const start = Date.now();
  try {
    const res = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(2000),
    });
    const latencyMs = Date.now() - start;
    const body = res.ok ? await res.json().catch(() => null) : null;
    const extra =
      body && typeof body === "object"
        ? {
            ...(typeof body.activeCount === "number" ? { activeCount: body.activeCount } : {}),
            ...(typeof body.totalChildRssMb === "number" ? { totalChildRssMb: body.totalChildRssMb } : {}),
            ...(Array.isArray(body.activeChildren) ? { activeChildren: body.activeChildren } : {}),
          }
        : {};
    return {
      ok: res.ok,
      status: res.ok ? "healthy" : `http-${res.status}`,
      latencyMs,
      ...extra,
    };
  } catch {
    return {
      ok: false,
      status: "unreachable",
      latencyMs: Date.now() - start,
    };
  }
}

const STACK_HEALTH_CACHE_TTL_MS = 3000;
let stackHealthCache = { ts: 0, value: null };

export async function probeStackHealth(options = {}) {
  const forceFresh = options?.forceFresh === true;
  if (process.env.NATIVE_PERMISSIONS_SKIP_PROBES === "1") {
    return {
      router: { ok: true, status: "running", uptimeSec: Math.floor(process.uptime()) },
      bridge: { ok: true, status: "skipped", latencyMs: 0, activeCount: 0, totalChildRssMb: 0, activeChildren: [] },
      contextforge: { ok: true, status: "skipped", latencyMs: 0 },
    };
  }

  const now = Date.now();
  if (!forceFresh && stackHealthCache.value && now - stackHealthCache.ts < STACK_HEALTH_CACHE_TTL_MS) {
    return stackHealthCache.value;
  }

  const [bridge, contextforge] = await Promise.all([
    probeLoopbackHealth("http://127.0.0.1:14445/health"),
    probeLoopbackHealth("http://127.0.0.1:14444/health"),
  ]);

  const result = {
    router: {
      ok: true,
      status: "running",
      pid: process.pid,
      uptimeSec: Math.floor(process.uptime()),
    },
    bridge,
    contextforge,
  };
  stackHealthCache = { ts: Date.now(), value: result };
  return result;
}

export async function restartMcpBridge() {
  return enqueueWrite(async () => {
    if (process.env.NATIVE_PERMISSIONS_SKIP_PROBES === "1") {
      return { restarted: true, skipped: true };
    }
    await execFileAsync("systemctl", ["--user", "restart", "mcp-stdio-bridge.service"], {
      timeout: 10000,
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const probe = await probeLoopbackHealth("http://127.0.0.1:14445/health");
    return { restarted: true, healthy: probe.ok };
  });
}

const WORKSPACE_PERMISSION_ACTIONS = new Set(["allow", "ask", "deny"]);
const MAX_WORKSPACE_RULES = 200;
const MAX_WORKSPACE_RESOURCE_LEN = 256;

function resolveWorkspaceBaseHome(env = process.env) {
  const source = env && typeof env === "object" ? env : process.env;
  const candidate =
    source.NATIVE_PERMISSIONS_HOME?.trim() ||
    source.NATIVE_CONTROL_HOME?.trim() ||
    source.HOME?.trim();
  if (!candidate) {
    return getBaseHome();
  }
  if (candidate === "~") {
    return os.homedir();
  }
  if (candidate.startsWith("~/")) {
    return path.join(os.homedir(), candidate.slice(2));
  }
  return path.resolve(candidate);
}

function resolveWorkspaceCwd(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) {
    throw new Error("Invalid workspace cwd");
  }
  const trimmed = cwd.trim();
  try {
    return fs.realpathSync(trimmed);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return path.resolve(trimmed);
    }
    throw err;
  }
}

function hashWorkspaceCwd(realCwd) {
  return crypto.createHash("sha256").update(realCwd).digest("hex").slice(0, 16);
}

function getWorkspacePermissionsPath(cwd, env = process.env) {
  const realCwd = resolveWorkspaceCwd(cwd);
  const hash = hashWorkspaceCwd(realCwd);
  const baseHome = resolveWorkspaceBaseHome(env);
  const filePath = path.join(baseHome, ".9router", "workspace-roots", hash, "permissions.json");
  return { realCwd, hash, filePath };
}

function validateWorkspaceRules(rules) {
  if (!Array.isArray(rules)) {
    throw new Error("Workspace permission rules must be an array");
  }
  if (rules.length > MAX_WORKSPACE_RULES) {
    throw new Error(`Workspace permission rules exceed max ${MAX_WORKSPACE_RULES}`);
  }
  return rules.map((rule, idx) => {
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
      throw new Error(`Invalid workspace permission rule at index ${idx}`);
    }
    const { resource, action } = rule;
    if (
      typeof resource !== "string" ||
      resource.trim().length === 0 ||
      resource.length > MAX_WORKSPACE_RESOURCE_LEN
    ) {
      throw new Error(`Invalid workspace permission resource at index ${idx}`);
    }
    if (!WORKSPACE_PERMISSION_ACTIONS.has(action)) {
      throw new Error(`Invalid workspace permission action at index ${idx}`);
    }
    return { resource, action };
  });
}

function globToRegExp(pattern) {
  const normalized = String(pattern || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized) return null;
  let re = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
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
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re);
}

function matchesWorkspaceResource(pattern, target) {
  const re = globToRegExp(pattern);
  if (!re) return false;
  const normalizedTarget = String(target || "").replace(/\\/g, "/").replace(/^\.\//, "");
  return re.test(normalizedTarget);
}

export function getWorkspacePermissionProfile(cwd, env = process.env) {
  const { realCwd, hash, filePath } = getWorkspacePermissionsPath(cwd, env);
  const current = readJsonFileSafe(filePath);
  if (!current.exists || !current.data || typeof current.data !== "object" || Array.isArray(current.data)) {
    return {
      cwd: realCwd,
      rules: [],
      updatedAt: null,
      hash,
      path: filePath,
      exists: false,
    };
  }
  const rawRules = Array.isArray(current.data.rules) ? current.data.rules : [];
  const rules = rawRules
    .filter(
      (r) =>
        r &&
        typeof r === "object" &&
        !Array.isArray(r) &&
        typeof r.resource === "string" &&
        r.resource.trim().length > 0 &&
        r.resource.length <= MAX_WORKSPACE_RESOURCE_LEN &&
        WORKSPACE_PERMISSION_ACTIONS.has(r.action)
    )
    .map((r) => ({ resource: r.resource, action: r.action }));
  return {
    cwd: typeof current.data.cwd === "string" && current.data.cwd ? current.data.cwd : realCwd,
    rules,
    updatedAt: typeof current.data.updatedAt === "string" ? current.data.updatedAt : null,
    hash,
    path: filePath,
    exists: true,
  };
}

export async function setWorkspacePermissionProfile(cwd, rules, env = process.env) {
  const { realCwd, hash, filePath } = getWorkspacePermissionsPath(cwd, env);
  const validatedRules = validateWorkspaceRules(rules);
  return enqueueWrite(() => {
    const updatedAt = new Date().toISOString();
    const payload = {
      cwd: realCwd,
      rules: validatedRules,
      updatedAt,
    };
    writeJsonAtomic(filePath, payload, 0o600);
    return {
      ...payload,
      hash,
      path: filePath,
    };
  });
}

export function evaluateOrderedPermissions(rules, targetResources) {
  const validRules = Array.isArray(rules)
    ? rules.filter(
        (r) =>
          r &&
          typeof r === "object" &&
          typeof r.resource === "string" &&
          r.resource.length > 0 &&
          WORKSPACE_PERMISSION_ACTIONS.has(r.action)
      )
    : [];
  const targets = Array.isArray(targetResources)
    ? targetResources.filter((t) => typeof t === "string" && t.length > 0)
    : typeof targetResources === "string" && targetResources.length > 0
      ? [targetResources]
      : [];

  if (targets.length === 0) {
    return "ask";
  }

  let aggregate = "allow";
  for (const target of targets) {
    let resourceDecision = "ask";
    for (const rule of validRules) {
      if (matchesWorkspaceResource(rule.resource, target)) {
        resourceDecision = rule.action;
      }
    }
    if (resourceDecision === "deny") {
      return "deny";
    }
    if (resourceDecision === "ask") {
      aggregate = "ask";
    }
  }
  return aggregate;
}

export async function reapMcpChildren() {
  return enqueueWrite(async () => {
    if (process.env.NATIVE_PERMISSIONS_SKIP_PROBES === "1") {
      return { reapedCount: 0, freedRssMb: 0, skipped: true };
    }
    const configPath = path.join(getBaseHome(), ".local/share/router-companions/mcp-stdio-bridge/bridge.env");
    const token = process.env.MCP_BRIDGE_TOKEN || fs.readFileSync(configPath, "utf8")
      .split(/\r?\n/).map((line) => line.trim().match(/^MCP_BRIDGE_TOKEN\s*=\s*(\S+)$/)?.[1]).find(Boolean);
    if (!token) throw new Error("MCP bridge authentication is not configured");
    const res = await fetch("http://127.0.0.1:14445/reap", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`Bridge reap failed with HTTP ${res.status}`);
    const result = await res.json();
    if (result?.ok !== true) throw new Error("Not all idle MCP processes exited");
    return result;
  });
}
