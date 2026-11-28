import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function expandHome(rawPath, homeDir) {
  if (!rawPath) return "";
  const trimmed = String(rawPath).trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) return path.join(homeDir, trimmed.slice(2));
  return path.resolve(trimmed);
}

export function resolveHarnessPaths(env = process.env) {
  const homeDir = expandHome(env.NATIVE_CONTROL_HOME, os.homedir()) || os.homedir();
  const geminiRoot = expandHome(env.AG_ROOT, homeDir) || path.join(homeDir, ".gemini");
  const claudeRoot = expandHome(env.CLAUDE_CONFIG_DIR, homeDir) || path.join(homeDir, ".claude");
  const routerDataDir = expandHome(env.DATA_DIR, homeDir) || path.join(homeDir, ".9router");
  const hermesRoot = expandHome(env.HERMES_HOME, homeDir) || path.join(homeDir, ".hermes");
  const opencodeRoot = expandHome(env.OPENCODE_CONFIG_DIR, homeDir) || path.join(homeDir, ".config", "opencode");

  const controlStatePath =
    expandHome(env.NATIVE_CONTROL_STATE_PATH, homeDir) ||
    path.join(routerDataDir, "control-state.json");
  const mcpRevPath =
    expandHome(env.MCP_TOOLS_REV_FILE, homeDir) ||
    path.join(routerDataDir, "mcp-tools.rev");

  const disabledRulesDir = path.join(routerDataDir, "disabled-rules");
  const disabledHooksPath = path.join(routerDataDir, "disabled-hooks.json");
  const quarantinePath = path.join(routerDataDir, "knowledge-quarantine.json");
  const slimBackupPath = path.join(routerDataDir, "slim-backup");

  const vaultDir = path.join(geminiRoot, "memory", "vault");
  const antigravityDbPath = path.join(vaultDir, "antigravity.db");
  const promptHubDbPath = path.join(vaultDir, "prompt_hub.db");
  const aiFlawsDbPath = path.join(vaultDir, "ai_flaws.db");
  const complianceDbPath =
    expandHome(env.COMPLIANCE_DB_PATH, homeDir) ||
    path.join(vaultDir, "compliance.db");
  const turnQueueDbPath =
    expandHome(env.TURN_QUEUE_DB_PATH, homeDir) ||
    path.join(vaultDir, "turn_queue.db");
  const hermesStateDbPath =
    expandHome(env.HERMES_STATE_DB_PATH, homeDir) ||
    path.join(hermesRoot, "state.db");

  const companionHub = path.join(
    homeDir,
    ".local",
    "share",
    "router-companions",
    "mcp-stdio-bridge",
    "hub-client.mjs"
  );
  const hubClientPath =
    expandHome(env.MCP_HUB_CLIENT_PATH, homeDir) ||
    (fs.existsSync(companionHub) ? companionHub : path.join(routerDataDir, "mcp-hub-client.mjs"));
  const claudeSettingsPath = path.join(claudeRoot, "settings.json");
  const claude3pSchemasPath = path.join(homeDir, ".config", "Claude-3p", "custom3p-mcp-schemas.json");
  const geminiLegacyMcpFiles = [
    path.join(geminiRoot, "mcp.core.json"),
    path.join(geminiRoot, "mcp.json"),
    path.join(geminiRoot, "mcp.full.json"),
    path.join(geminiRoot, "mcp_servers.json"),
  ];

  const claudeDesktopConfigs = [
    { id: "claude-json", label: "Claude Code (~/.claude.json)", path: path.join(homeDir, ".claude.json") },
    { id: "claude-desktop", label: "Claude Desktop", path: path.join(homeDir, ".config", "Claude", "claude_desktop_config.json") },
    { id: "claude-3p", label: "Claude 3P Desktop", path: path.join(homeDir, ".config", "Claude-3p", "claude_desktop_config.json") },
    { id: "claude-3p-schemas", label: "Claude 3P Schemas", path: path.join(homeDir, ".config", "Claude-3p", "custom3p-mcp-schemas.json") },
    { id: "gemini-mcp", label: "Gemini MCP Config", path: path.join(geminiRoot, "config", "mcp_config.json") },
    { id: "antigravity-mcp", label: "Antigravity MCP Config", path: path.join(geminiRoot, "antigravity", "mcp_config.json") },
  ];

  return {
    homeDir,
    geminiRoot,
    claudeRoot,
    routerDataDir,
    hermesRoot,
    opencodeRoot,
    controlStatePath,
    mcpRevPath,
    disabledRulesDir,
    disabledHooksPath,
    quarantinePath,
    slimBackupPath,
    antigravityDbPath,
    promptHubDbPath,
    aiFlawsDbPath,
    complianceDbPath,
    turnQueueDbPath,
    hermesStateDbPath,
    hubClientPath,
    claudeSettingsPath,
    claude3pSchemasPath,
    geminiLegacyMcpFiles,
    claudeDesktopConfigs,
  };
}
