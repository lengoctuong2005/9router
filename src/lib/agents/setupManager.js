import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CLAUDE_EVENTS = [
  ["SessionStart", "session_start", ""],
  ["UserPromptSubmit", "user_prompt", ""],
  ["PreToolUse", "pre_tool", "*"],
  ["PostToolUse", "post_tool", "*"],
  ["Stop", "stop", ""],
  ["SessionEnd", "session_end", ""],
];

const GEMINI_EVENTS = [
  ["SessionStart", "session_start", ""],
  ["BeforeAgent", "user_prompt", ""],
  ["BeforeTool", "pre_tool", "*"],
  ["AfterTool", "post_tool", "*"],
  ["SessionEnd", "session_end", ""],
];

export const TOGGLEABLE_COMPONENTS = new Set([
  "claude_hooks",
  "gemini_hooks",
  "rust_hook",
  "mcp_server",
  "rust_mcp",
  "rust_hub_client",
  "cli_symlink",
  "watchdog_auto",
  "rust_activity_hook",
  "rust_guide_hook",
  "rust_auto_mode",
  "rust_post_verifier",
  "rust_pretool_guard",
  "rust_agents_cli",
  "prompt_vault",
]);

function createError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolvePaths(options = {}) {
  const homeDir = path.resolve(options.homeDir || process.env.NATIVE_CONTROL_HOME || os.homedir());
  const shareDir = path.join(homeDir, ".local", "share", "9router", "agent-board");
  const binDir = path.join(homeDir, ".local", "bin");
  const backupDir = path.join(homeDir, ".9router", "config-backups");
  const binRust = path.join(binDir, "9router-agent-hook");
  const shareRust = path.join(shareDir, "9router-agent-hook");
  const binRustReady = isExecutableFile(binRust);
  const shareRustReady = isExecutableFile(shareRust);
  const rustBinaryReady = binRustReady || shareRustReady;
  const rustBinaryPath = binRustReady ? binRust : shareRustReady ? shareRust : binRust;
  const binRustMcp = path.join(binDir, "9router-agent-mcp");
  const shareRustMcp = path.join(shareDir, "9router-agent-mcp");
  const binRustMcpReady = isExecutableFile(binRustMcp);
  const shareRustMcpReady = isExecutableFile(shareRustMcp);
  const rustMcpReady = binRustMcpReady || shareRustMcpReady;
  const rustMcpPath = binRustMcpReady ? binRustMcp : shareRustMcpReady ? shareRustMcp : binRustMcp;
  const hubSymlinkPath = path.join(binDir, "9router-mcp-hub");
  const rustHubPath = path.join(shareDir, "9router-mcp-hub");
  const rustHubReady = isExecutableFile(rustHubPath);
  const nodeHubPath = path.join(homeDir, ".local", "share", "router-companions", "mcp-stdio-bridge", "hub-client.mjs");
  const nodeHubReady = fs.existsSync(nodeHubPath);
  const rustActivityHookPath = path.join(shareDir, "9router-activity-hook");
  const rustActivityHookReady = isExecutableFile(rustActivityHookPath);
  const pythonActivityHookPath = path.join(homeDir, ".gemini", "hooks", "activity_logger.py");
  const rustGuideHookPath = path.join(shareDir, "9router-guide-hook");
  const rustGuideHookReady = isExecutableFile(rustGuideHookPath);
  const pythonGuideHookPath = path.join(homeDir, ".gemini", "scripts", "hook_9router_guide.py");
  const rustAutoModePath = path.join(shareDir, "9router-auto-mode");
  const rustAutoModeReady = isExecutableFile(rustAutoModePath);
  const pythonAutoModePath = path.join(homeDir, ".gemini", "hooks", "auto_mode_router.py");
  const rustPostVerifierPath = path.join(shareDir, "9router-post-verifier");
  const rustPostVerifierReady = isExecutableFile(rustPostVerifierPath);
  const pythonPostVerifierPath = path.join(homeDir, ".gemini", "scripts", "hook_post_tool_verifier.py");
  const useRepoFallback = !options.homeDir && !process.env.NATIVE_CONTROL_HOME;
  const shareRustPretoolGuard = path.join(shareDir, "9router-pretool-guard");
  const repoRustPretoolGuard = path.resolve(
    process.cwd(),
    "rust",
    "agent-board-hook",
    "target",
    "release",
    "9router-pretool-guard"
  );
  const rustPretoolGuardPath = isExecutableFile(shareRustPretoolGuard)
    ? shareRustPretoolGuard
    : useRepoFallback && isExecutableFile(repoRustPretoolGuard)
      ? repoRustPretoolGuard
      : shareRustPretoolGuard;
  const rustPretoolGuardReady = isExecutableFile(rustPretoolGuardPath);
  const pythonPretoolGuardPath = path.join(homeDir, ".gemini", "hooks", "pretooluse_pretool_guard.py");
  const shareRustAgentsCli = path.join(shareDir, "9router-agents-rs");
  const repoRustAgentsCli = path.resolve(
    process.cwd(),
    "rust",
    "agent-board-hook",
    "target",
    "release",
    "9router-agents"
  );
  const rustAgentsCliPath = isExecutableFile(shareRustAgentsCli)
    ? shareRustAgentsCli
    : useRepoFallback && isExecutableFile(repoRustAgentsCli)
      ? repoRustAgentsCli
      : shareRustAgentsCli;
  const rustAgentsCliReady = isExecutableFile(rustAgentsCliPath);

  return {
    homeDir,
    shareDir,
    binDir,
    backupDir,
    claudeSettingsPath: path.join(homeDir, ".claude", "settings.json"),
    geminiSettingsPath: path.join(homeDir, ".gemini", "settings.json"),
    mcpServersPath: path.join(homeDir, ".9router", "mcp-servers.json"),
    cliSymlinkPath: path.join(binDir, "9router-agents"),
    cliTargetPath: path.join(shareDir, "9router-agents"),
    rustBinaryReady,
    rustBinaryPath,
    rustMcpReady,
    rustMcpPath,
    hubSymlinkPath,
    rustHubPath,
    rustHubReady,
    nodeHubPath,
    nodeHubReady,
    rustActivityHookPath,
    rustActivityHookReady,
    pythonActivityHookPath,
    rustGuideHookPath,
    rustGuideHookReady,
    pythonGuideHookPath,
    rustAutoModePath,
    rustAutoModeReady,
    pythonAutoModePath,
    rustPostVerifierPath,
    rustPostVerifierReady,
    pythonPostVerifierPath,
    rustPretoolGuardPath,
    rustPretoolGuardReady,
    pythonPretoolGuardPath,
    rustAgentsCliPath,
    rustAgentsCliReady,
    pythonHookPath: path.join(shareDir, "agent-board-hook.py"),
    mcpScriptPath: path.join(shareDir, "agent-board-mcp.mjs"),
    watchdogTimerPath: path.join(homeDir, ".config", "systemd", "user", "9router-ops-watchdog.timer"),
    promptDisabledPath: path.join(homeDir, ".9router", "prompt-vault.disabled"),
  };
}

function isOurHook(hookObj) {
  if (!hookObj || typeof hookObj !== "object") return false;
  const cmd = String(hookObj.command || "");
  return cmd.includes("9router-agent-hook") || cmd.includes("agent-board-hook.py");
}

function hookUsesRust(hookObj) {
  if (!hookObj || typeof hookObj !== "object") return false;
  return String(hookObj.command || "").includes("9router-agent-hook");
}

function readJsonObject(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, data: {}, valid: true };
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return { exists: true, data: {}, valid: true };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { exists: true, data: {}, valid: false };
    }
    return { exists: true, data: parsed, valid: true };
  } catch {
    return { exists: true, data: {}, valid: false };
  }
}

let atomicWriteSeq = 0;

function atomicWriteJson(filePath, data, backupDir) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  let backupPath = null;
  let existingMode = 0o600;

  if (fs.existsSync(filePath)) {
    existingMode = fs.statSync(filePath).mode & 0o777;
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const parentTag = path
      .basename(path.dirname(filePath))
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .replace(/^\.+/, "");
    const baseTag = path.basename(filePath).replace(/[^A-Za-z0-9._-]/g, "_");
    const safeName = parentTag ? `${parentTag}-${baseTag}` : baseTag;
    atomicWriteSeq += 1;
    backupPath = path.join(backupDir, `${safeName}.${stamp}.${process.pid}.${atomicWriteSeq}.bak`);
    fs.copyFileSync(filePath, backupPath);
    fs.chmodSync(backupPath, 0o600);
  }

  const tmpPath = path.join(
    path.dirname(filePath),
    `${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}`
  );
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: existingMode || 0o600,
  });
  fs.renameSync(tmpPath, filePath);
  return backupPath;
}

function buildHookEntry(useRust, paths, mode, harness) {
  const command = useRust
    ? `${paths.rustBinaryPath} ${mode} --harness ${harness}`
    : `python3 -I ${paths.pythonHookPath} ${mode} --harness ${harness}`;
  if (harness === "gemini") {
    return {
      type: "command",
      command,
      timeout: 10000,
      name: `9router-agent-board-${mode}`,
    };
  }
  return {
    type: "command",
    command,
    timeout: 10,
  };
}

function mergeHarnessHooks(settings, harness, events, paths, useRust) {
  const updated = structuredClone(settings && typeof settings === "object" ? settings : {});
  if (!updated.hooks || typeof updated.hooks !== "object" || Array.isArray(updated.hooks)) {
    updated.hooks = {};
  }

  for (const [eventName, mode, matcher] of events) {
    const desired = buildHookEntry(useRust, paths, mode, harness);
    const groups = Array.isArray(updated.hooks[eventName]) ? updated.hooks[eventName] : [];
    let foundExact = false;
    const cleanedGroups = [];

    for (const grp of groups) {
      if (!grp || typeof grp !== "object") {
        cleanedGroups.push(grp);
        continue;
      }
      if (!Array.isArray(grp.hooks)) {
        if (typeof grp.command === "string" && isOurHook(grp)) {
          if (
            !foundExact &&
            JSON.stringify(grp) === JSON.stringify(desired) &&
            (grp.matcher ?? "") === matcher
          ) {
            foundExact = true;
            cleanedGroups.push(grp);
          }
          continue;
        }
        cleanedGroups.push(grp);
        continue;
      }
      const nextHooks = [];
      for (const h of grp.hooks) {
        if (isOurHook(h)) {
          if (
            !foundExact &&
            JSON.stringify(h) === JSON.stringify(desired) &&
            (grp.matcher ?? "") === matcher
          ) {
            foundExact = true;
            nextHooks.push(h);
          }
          continue;
        }
        nextHooks.push(h);
      }
      if (nextHooks.length > 0) {
        cleanedGroups.push({ ...grp, hooks: nextHooks });
      }
    }

    if (!foundExact) {
      cleanedGroups.push({ matcher, hooks: [desired] });
    }
    updated.hooks[eventName] = cleanedGroups;
  }

  return updated;
}

function removeHarnessHooks(settings, events) {
  const updated = structuredClone(settings && typeof settings === "object" ? settings : {});
  if (!updated.hooks || typeof updated.hooks !== "object" || Array.isArray(updated.hooks)) {
    return updated;
  }

  for (const [eventName] of events) {
    const groups = updated.hooks[eventName];
    if (!Array.isArray(groups)) continue;
    const cleanedGroups = [];
    for (const grp of groups) {
      if (!grp || typeof grp !== "object") {
        cleanedGroups.push(grp);
        continue;
      }
      if (!Array.isArray(grp.hooks)) {
        if (typeof grp.command === "string" && isOurHook(grp)) {
          continue;
        }
        cleanedGroups.push(grp);
        continue;
      }
      const kept = grp.hooks.filter((h) => !isOurHook(h));
      if (kept.length > 0) {
        cleanedGroups.push({ ...grp, hooks: kept });
      }
    }
    if (cleanedGroups.length > 0) {
      updated.hooks[eventName] = cleanedGroups;
    } else {
      delete updated.hooks[eventName];
    }
  }

  return updated;
}

function inspectHooks(settingsPath, events) {
  const { exists, data, valid } = readJsonObject(settingsPath);
  const hooksRoot = data.hooks && typeof data.hooks === "object" ? data.hooks : {};
  let installedCount = 0;
  let rustCount = 0;
  let pythonCount = 0;

  for (const [eventName] of events) {
    const groups = Array.isArray(hooksRoot[eventName]) ? hooksRoot[eventName] : [];
    let matched = false;
    for (const grp of groups) {
      const grpHooks = Array.isArray(grp?.hooks)
        ? grp.hooks
        : grp && typeof grp === "object" && typeof grp.command === "string"
          ? [grp]
          : [];
      for (const h of grpHooks) {
        if (!isOurHook(h)) continue;
        matched = true;
        if (hookUsesRust(h)) {
          rustCount += 1;
        } else {
          pythonCount += 1;
        }
      }
    }
    if (matched) installedCount += 1;
  }

  return {
    exists,
    valid,
    installedCount,
    totalEvents: events.length,
    rustCount,
    pythonCount,
    enabled: valid && installedCount === events.length,
  };
}

function inspectMcp(mcpServersPath) {
  const { exists, data, valid } = readJsonObject(mcpServersPath);
  const servers = data.servers && typeof data.servers === "object" && !Array.isArray(data.servers)
    ? data.servers
    : {};
  const entry = servers["agent-board"];
  const enabled = Boolean(valid && entry && typeof entry === "object");
  let engine = "none";
  if (enabled) {
    const cmd = String(entry.command || "");
    const argsStr = Array.isArray(entry.args) ? entry.args.join(" ") : "";
    if (cmd.includes("9router-agent-mcp")) {
      engine = "rust";
    } else if (cmd.includes("node") || argsStr.includes("agent-board-mcp.mjs")) {
      engine = "node";
    }
  }
  return { exists, valid, enabled, engine, entry: enabled ? entry : null };
}

function inspectCliSymlink(paths) {
  try {
    const stat = fs.lstatSync(paths.cliSymlinkPath);
    if (!stat.isSymbolicLink()) {
      return { enabled: false, pointsToTarget: false, exists: true };
    }
    const rawTarget = fs.readlinkSync(paths.cliSymlinkPath);
    const resolvedTarget = path.resolve(path.dirname(paths.cliSymlinkPath), rawTarget);
    const pointsToTarget =
      resolvedTarget === paths.cliTargetPath ||
      (paths.rustAgentsCliReady && resolvedTarget === paths.rustAgentsCliPath) ||
      path.basename(resolvedTarget) === "9router-agents-rs";
    const targetExists = fs.existsSync(resolvedTarget);
    return {
      enabled: pointsToTarget && targetExists,
      pointsToTarget,
      exists: true,
    };
  } catch {
    return { enabled: false, pointsToTarget: false, exists: false };
  }
}

function inspectAgentsCli(paths) {
  try {
    const stat = fs.lstatSync(paths.cliSymlinkPath);
    if (!stat.isSymbolicLink()) {
      return { enabled: false, engine: "file", target: paths.cliSymlinkPath };
    }
    const rawTarget = fs.readlinkSync(paths.cliSymlinkPath);
    const target = path.resolve(path.dirname(paths.cliSymlinkPath), rawTarget);
    if (
      target === paths.rustAgentsCliPath ||
      path.basename(target) === "9router-agents-rs"
    ) {
      return { enabled: true, engine: "rust", target };
    }
    if (target === paths.cliTargetPath) {
      return { enabled: false, engine: "python", target };
    }
    return { enabled: false, engine: "custom", target };
  } catch {
    return { enabled: false, engine: "none", target: null };
  }
}

function inspectWatchdog(paths, options = {}) {
  if (
    process.env.NATIVE_PERMISSIONS_SKIP_PROBES !== "1" &&
    !options.homeDir &&
    !process.env.NATIVE_CONTROL_HOME
  ) {
    try {
      execFileSync("systemctl", ["--user", "is-enabled", "9router-ops-watchdog.timer"], {
        timeout: 3000,
        stdio: "pipe",
      });
      return true;
    } catch (err) {
      if (err?.code === "ENOENT") {
        return fs.existsSync(paths.watchdogTimerPath);
      }
      return false;
    }
  }
  return fs.existsSync(paths.watchdogTimerPath);
}

function getScriptHookSpecs(paths) {
  return {
    rust_activity_hook: {
      ready: paths.rustActivityHookReady,
      binaryPath: paths.rustActivityHookPath,
      pythonPath: paths.pythonActivityHookPath,
      missingError: "Rust activity hook binary is not available",
      rustMarker: "9router-activity-hook",
      pythonMarker: "activity_logger.py",
      targets: [
        {
          settingsPath: paths.claudeSettingsPath,
          events: [{ eventName: "PostToolUse", matcher: "*" }],
          timeout: 10,
          buildCommand: (useRust) =>
            useRust
              ? `${paths.rustActivityHookPath} --source claude`
              : `python3 -I ${paths.pythonActivityHookPath} --source claude`,
        },
        {
          settingsPath: paths.geminiSettingsPath,
          events: [{ eventName: "AfterTool", fallbackEventName: "PostToolUse", matcher: "*" }],
          timeout: 10000,
          buildCommand: (useRust) =>
            useRust
              ? `${paths.rustActivityHookPath} --source gemini`
              : `python3 -I ${paths.pythonActivityHookPath} --source gemini`,
        },
      ],
    },
    rust_guide_hook: {
      ready: paths.rustGuideHookReady,
      binaryPath: paths.rustGuideHookPath,
      pythonPath: paths.pythonGuideHookPath,
      missingError: "Rust guide hook binary is not available",
      rustMarker: "9router-guide-hook",
      pythonMarker: "hook_9router_guide.py",
      targets: [
        {
          settingsPath: paths.claudeSettingsPath,
          events: [
            { eventName: "UserPromptSubmit", matcher: "", arg: "user_prompt" },
            { eventName: "PreCompact", matcher: "", arg: "pre_compact" },
          ],
          timeout: 5,
          buildCommand: (useRust, evt) =>
            useRust
              ? `${paths.rustGuideHookPath} ${evt.arg}`
              : `python3 -I ${paths.pythonGuideHookPath} ${evt.arg}`,
        },
      ],
    },
    rust_auto_mode: {
      ready: paths.rustAutoModeReady,
      binaryPath: paths.rustAutoModePath,
      pythonPath: paths.pythonAutoModePath,
      missingError: "Rust auto-mode hook binary is not available",
      rustMarker: "9router-auto-mode",
      pythonMarker: "auto_mode_router.py",
      targets: [
        {
          settingsPath: paths.claudeSettingsPath,
          events: [{ eventName: "SessionStart", matcher: "" }],
          timeout: 10,
          buildCommand: (useRust) =>
            useRust
              ? `${paths.rustAutoModePath} session`
              : `python3 -I ${paths.pythonAutoModePath} session`,
        },
      ],
    },
    rust_post_verifier: {
      ready: paths.rustPostVerifierReady,
      binaryPath: paths.rustPostVerifierPath,
      pythonPath: paths.pythonPostVerifierPath,
      missingError: "Rust post-verifier hook binary is not available",
      rustMarker: "9router-post-verifier",
      pythonMarker: "hook_post_tool_verifier.py",
      targets: [
        {
          settingsPath: paths.claudeSettingsPath,
          events: [{ eventName: "PostToolUse", matcher: "*" }],
          timeout: 10,
          buildCommand: (useRust) =>
            useRust
              ? paths.rustPostVerifierPath
              : `python3 -I ${paths.pythonPostVerifierPath}`,
        },
        {
          settingsPath: paths.geminiSettingsPath,
          events: [{ eventName: "AfterTool", fallbackEventName: "PostToolUse", matcher: "*" }],
          timeout: 10000,
          buildCommand: (useRust) =>
            useRust
              ? paths.rustPostVerifierPath
              : `python3 -I ${paths.pythonPostVerifierPath}`,
        },
      ],
    },
    rust_pretool_guard: {
      ready: paths.rustPretoolGuardReady,
      binaryPath: paths.rustPretoolGuardPath,
      pythonPath: paths.pythonPretoolGuardPath,
      missingError: "Rust pretool guard binary is not available",
      rustMarker: "9router-pretool-guard",
      pythonMarker: "pretooluse_pretool_guard.py",
      targets: [
        {
          settingsPath: paths.claudeSettingsPath,
          events: [
            {
              eventName: "PreToolUse",
              matcher:
                "Edit|MultiEdit|Write|NotebookEdit|Bash|write_file|edit_file|run_command|replace_file_content|multi_replace_file_content|write_to_file",
            },
          ],
          timeout: 10,
          buildCommand: (useRust) =>
            useRust
              ? paths.rustPretoolGuardPath
              : `python3 ${paths.pythonPretoolGuardPath}`,
        },
        {
          settingsPath: paths.geminiSettingsPath,
          events: [
            {
              eventName: "BeforeTool",
              fallbackEventName: "PreToolUse",
              matcher:
                "Edit|MultiEdit|Write|NotebookEdit|Bash|write_file|edit_file|run_command|replace_file_content|multi_replace_file_content|write_to_file",
            },
          ],
          timeout: 10000,
          buildCommand: (useRust) =>
            useRust
              ? paths.rustPretoolGuardPath
              : `python3 ${paths.pythonPretoolGuardPath}`,
        },
      ],
    },
  };
}

function matchesScriptHook(hookObj, rustMarker, pythonMarker) {
  if (!hookObj || typeof hookObj !== "object") return false;
  const cmd = String(hookObj.command || "");
  return cmd.includes(rustMarker) || cmd.includes(pythonMarker);
}

function groupHasMatchingScriptHook(grp, rustMarker, pythonMarker) {
  if (!grp || typeof grp !== "object") return false;
  if (Array.isArray(grp.hooks)) {
    return grp.hooks.some((h) => matchesScriptHook(h, rustMarker, pythonMarker));
  }
  return typeof grp.command === "string" && matchesScriptHook(grp, rustMarker, pythonMarker);
}

function removeMatchingScriptHooksFromList(groups, rustMarker, pythonMarker) {
  const kept = [];
  for (const grp of groups) {
    if (!grp || typeof grp !== "object") {
      kept.push(grp);
      continue;
    }
    if (Array.isArray(grp.hooks)) {
      const nextHooks = grp.hooks.filter((h) => !matchesScriptHook(h, rustMarker, pythonMarker));
      if (nextHooks.length > 0) {
        kept.push({ ...grp, hooks: nextHooks });
      }
      continue;
    }
    if (typeof grp.command === "string" && matchesScriptHook(grp, rustMarker, pythonMarker)) {
      continue;
    }
    kept.push(grp);
  }
  return kept;
}

function inspectScriptHook(spec) {
  let rustCount = 0;
  let pythonCount = 0;
  let totalEvents = 0;
  let installedEvents = 0;

  for (const target of spec.targets) {
    const { data, valid } = readJsonObject(target.settingsPath);
    const hooksRoot = valid && data.hooks && typeof data.hooks === "object" ? data.hooks : {};
    for (const evt of target.events) {
      totalEvents += 1;
      const eventKeys = evt.fallbackEventName ? [evt.eventName, evt.fallbackEventName] : [evt.eventName];
      let matched = false;
      for (const key of eventKeys) {
        const groups = Array.isArray(hooksRoot[key]) ? hooksRoot[key] : [];
        for (const grp of groups) {
          if (Array.isArray(grp?.hooks)) {
            for (const h of grp.hooks) {
              if (!matchesScriptHook(h, spec.rustMarker, spec.pythonMarker)) continue;
              matched = true;
              if (String(h.command || "").includes(spec.rustMarker)) {
                rustCount += 1;
              } else {
                pythonCount += 1;
              }
            }
          } else if (grp && typeof grp === "object" && typeof grp.command === "string") {
            if (!matchesScriptHook(grp, spec.rustMarker, spec.pythonMarker)) continue;
            matched = true;
            if (String(grp.command || "").includes(spec.rustMarker)) {
              rustCount += 1;
            } else {
              pythonCount += 1;
            }
          }
        }
      }
      if (matched) installedEvents += 1;
    }
  }

  const engine =
    rustCount > 0 && pythonCount === 0
      ? "rust"
      : pythonCount > 0 && rustCount === 0
        ? "python"
        : rustCount > 0 && pythonCount > 0
          ? "mixed"
          : "none";

  return { engine, rustCount, pythonCount, installedEvents, totalEvents };
}

function toggleScriptHook(spec, enabled, backupDir) {
  let changed = false;
  let backup = null;

  for (const target of spec.targets) {
    const { data, valid } = readJsonObject(target.settingsPath);
    if (!valid) throw createError(`Invalid JSON in ${path.basename(target.settingsPath)}`, 422);

    const hooksRoot = data.hooks && typeof data.hooks === "object" && !Array.isArray(data.hooks) ? data.hooks : {};
    let hasAnyInstalled = false;
    for (const evt of target.events) {
      const eventKeys = evt.fallbackEventName ? [evt.eventName, evt.fallbackEventName] : [evt.eventName];
      for (const key of eventKeys) {
        const groups = Array.isArray(hooksRoot[key]) ? hooksRoot[key] : [];
        if (groups.some((grp) => groupHasMatchingScriptHook(grp, spec.rustMarker, spec.pythonMarker))) {
          hasAnyInstalled = true;
        }
      }
    }

    if (!enabled && !hasAnyInstalled) {
      continue;
    }

    const updated = structuredClone(data);
    if (!updated.hooks || typeof updated.hooks !== "object" || Array.isArray(updated.hooks)) {
      updated.hooks = {};
    }

    const canFallbackToPython = !enabled && (!spec.pythonPath || fs.existsSync(spec.pythonPath));

    for (const evt of target.events) {
      const nextCmd = target.buildCommand(enabled, evt);
      const primaryGroups = Array.isArray(updated.hooks[evt.eventName]) ? updated.hooks[evt.eventName] : [];
      const fallbackGroups =
        evt.fallbackEventName && Array.isArray(updated.hooks[evt.fallbackEventName])
          ? updated.hooks[evt.fallbackEventName]
          : [];
      const hasPrimary = primaryGroups.some((g) =>
        groupHasMatchingScriptHook(g, spec.rustMarker, spec.pythonMarker)
      );
      const hasFallback = fallbackGroups.some((g) =>
        groupHasMatchingScriptHook(g, spec.rustMarker, spec.pythonMarker)
      );
      const useKey = evt.fallbackEventName && hasFallback && !hasPrimary ? evt.fallbackEventName : evt.eventName;

      if (evt.fallbackEventName && useKey === evt.eventName && hasFallback) {
        const cleanedFallback = removeMatchingScriptHooksFromList(
          fallbackGroups,
          spec.rustMarker,
          spec.pythonMarker
        );
        if (cleanedFallback.length > 0) {
          updated.hooks[evt.fallbackEventName] = cleanedFallback;
        } else {
          delete updated.hooks[evt.fallbackEventName];
        }
      }

      const groups = Array.isArray(updated.hooks[useKey]) ? updated.hooks[useKey] : [];
      let replaced = false;
      const nextGroups = [];
      for (const grp of groups) {
        if (!grp || typeof grp !== "object") {
          nextGroups.push(grp);
          continue;
        }
        if (Array.isArray(grp.hooks)) {
          const nextHooks = [];
          for (const h of grp.hooks) {
            if (!matchesScriptHook(h, spec.rustMarker, spec.pythonMarker)) {
              nextHooks.push(h);
              continue;
            }
            if (!enabled && !canFallbackToPython) {
              continue;
            }
            if (!replaced) {
              replaced = true;
              nextHooks.push({
                ...h,
                type: "command",
                command: nextCmd,
                timeout: h.timeout || target.timeout,
              });
            }
          }
          if (nextHooks.length > 0) {
            nextGroups.push({ ...grp, hooks: nextHooks });
          }
          continue;
        }
        if (typeof grp.command === "string" && matchesScriptHook(grp, spec.rustMarker, spec.pythonMarker)) {
          if (!enabled && !canFallbackToPython) {
            continue;
          }
          if (!replaced) {
            replaced = true;
            nextGroups.push({
              ...grp,
              command: nextCmd,
              timeout: grp.timeout || target.timeout,
            });
          }
          continue;
        }
        nextGroups.push(grp);
      }

      if (!replaced && enabled) {
        nextGroups.push({
          matcher: evt.matcher,
          hooks: [{ type: "command", command: nextCmd, timeout: target.timeout }],
        });
      }
      if (nextGroups.length > 0) {
        updated.hooks[useKey] = nextGroups;
      } else {
        delete updated.hooks[useKey];
      }
    }

    if (JSON.stringify(updated) !== JSON.stringify(data)) {
      backup = atomicWriteJson(target.settingsPath, updated, backupDir) || backup;
      changed = true;
    }
  }

  return { changed, backup };
}

function inspectHubClient(paths) {
  try {
    const stat = fs.lstatSync(paths.hubSymlinkPath);
    if (!stat.isSymbolicLink()) {
      return { enabled: false, engine: "file", target: paths.hubSymlinkPath };
    }
    const rawTarget = fs.readlinkSync(paths.hubSymlinkPath);
    const target = path.resolve(path.dirname(paths.hubSymlinkPath), rawTarget);
    if (
      target === paths.rustHubPath ||
      (path.dirname(target) === paths.shareDir && path.basename(target) === "9router-mcp-hub")
    ) {
      return { enabled: true, engine: "rust", target };
    }
    if (target.endsWith("hub-client.mjs")) {
      return { enabled: false, engine: "node", target };
    }
    return { enabled: false, engine: "custom", target };
  } catch {
    return { enabled: false, engine: "none", target: null };
  }
}

export function getSetupStatus(options = {}) {
  const paths = resolvePaths(options);
  const claude = inspectHooks(paths.claudeSettingsPath, CLAUDE_EVENTS);
  const gemini = inspectHooks(paths.geminiSettingsPath, GEMINI_EVENTS);
  const mcp = inspectMcp(paths.mcpServersPath);
  const cli = inspectCliSymlink(paths);
  const hub = inspectHubClient(paths);
  const watchdogEnabled = inspectWatchdog(paths, options);
  const hookSpecs = getScriptHookSpecs(paths);
  const activity = inspectScriptHook(hookSpecs.rust_activity_hook);
  const guide = inspectScriptHook(hookSpecs.rust_guide_hook);
  const autoMode = inspectScriptHook(hookSpecs.rust_auto_mode);
  const postVerifier = inspectScriptHook(hookSpecs.rust_post_verifier);
  const pretoolGuard = inspectScriptHook(hookSpecs.rust_pretool_guard);
  const agentsCli = inspectAgentsCli(paths);

  const totalRust = claude.rustCount + gemini.rustCount;
  const totalPython = claude.pythonCount + gemini.pythonCount;
  const hookEngine =
    totalRust > 0 && totalPython === 0
      ? "rust"
      : totalPython > 0 && totalRust === 0
        ? "python"
        : totalRust > 0 && totalPython > 0
          ? "mixed"
          : "none";

  const rustEnabled = paths.rustBinaryReady && hookEngine === "rust";
  const rustMcpEnabled = paths.rustMcpReady && mcp.engine === "rust";
  const rustActivityEnabled = paths.rustActivityHookReady && activity.engine === "rust";
  const rustGuideEnabled = paths.rustGuideHookReady && guide.engine === "rust";
  const rustAutoModeEnabled = paths.rustAutoModeReady && autoMode.engine === "rust";
  const rustPostVerifierEnabled = paths.rustPostVerifierReady && postVerifier.engine === "rust";
  const rustPretoolGuardEnabled = paths.rustPretoolGuardReady && pretoolGuard.engine === "rust";
  const rustAgentsCliEnabled = paths.rustAgentsCliReady && agentsCli.engine === "rust";
  const promptVaultEnabled = !fs.existsSync(paths.promptDisabledPath);

  const components = [
    {
      id: "claude_hooks",
      label: "Claude Code Hooks",
      description: "6 lifecycle hooks in ~/.claude/settings.json",
      enabled: claude.enabled,
      available: true,
      toggleable: true,
      status: claude.enabled ? "ready" : claude.installedCount > 0 ? "partial" : "off",
      detail: `${claude.installedCount}/${claude.totalEvents} hooks`,
      targetPath: paths.claudeSettingsPath,
    },
    {
      id: "gemini_hooks",
      label: "Gemini CLI Hooks",
      description: "5 lifecycle hooks in ~/.gemini/settings.json",
      enabled: gemini.enabled,
      available: true,
      toggleable: true,
      status: gemini.enabled ? "ready" : gemini.installedCount > 0 ? "partial" : "off",
      detail: `${gemini.installedCount}/${gemini.totalEvents} hooks`,
      targetPath: paths.geminiSettingsPath,
    },
    {
      id: "rust_hook",
      label: "Rust Fast Hook Engine",
      description: "Native 9router-agent-hook binary (~3ms vs ~58ms Python)",
      enabled: rustEnabled,
      available: paths.rustBinaryReady,
      toggleable: paths.rustBinaryReady,
      status: !paths.rustBinaryReady ? "unavailable" : rustEnabled ? "ready" : "off",
      detail: !paths.rustBinaryReady ? "binary missing" : hookEngine,
      targetPath: paths.rustBinaryPath,
    },
    {
      id: "mcp_server",
      label: "Agent Board MCP Server",
      description: "agent-board entry in ~/.9router/mcp-servers.json",
      enabled: mcp.enabled,
      available: true,
      toggleable: true,
      status: mcp.enabled ? "ready" : "off",
      detail: mcp.enabled
        ? mcp.engine !== "none"
          ? `registered (${mcp.engine})`
          : "registered"
        : "not registered",
      targetPath: paths.mcpServersPath,
    },
    {
      id: "rust_mcp",
      label: "Rust MCP Server Engine",
      description: "Native 9router-agent-mcp binary (~2MB vs ~49MB Node)",
      enabled: rustMcpEnabled,
      available: paths.rustMcpReady,
      toggleable: paths.rustMcpReady,
      status: !paths.rustMcpReady ? "unavailable" : rustMcpEnabled ? "ready" : "off",
      detail: !paths.rustMcpReady ? "binary missing" : mcp.engine,
      targetPath: paths.rustMcpPath,
    },
    {
      id: "rust_hub_client",
      label: "Rust MCP Hub Client",
      description: "Native 9router-mcp-hub (~2MB vs ~35MB Node per IDE)",
      enabled: paths.rustHubReady && hub.engine === "rust",
      available: paths.rustHubReady,
      toggleable: paths.rustHubReady && hub.engine !== "file",
      status: !paths.rustHubReady ? "unavailable" : hub.engine === "rust" ? "ready" : "off",
      detail: !paths.rustHubReady ? "binary missing" : hub.engine,
      targetPath: paths.hubSymlinkPath,
    },
    {
      id: "rust_activity_hook",
      label: "Rust Activity Logger",
      description: "Native 9router-activity-hook for Claude & Gemini PostToolUse",
      enabled: rustActivityEnabled,
      available: paths.rustActivityHookReady,
      toggleable: paths.rustActivityHookReady,
      status: !paths.rustActivityHookReady ? "unavailable" : rustActivityEnabled ? "ready" : "off",
      detail: !paths.rustActivityHookReady ? "binary missing" : activity.engine,
      targetPath: paths.rustActivityHookPath,
    },
    {
      id: "rust_guide_hook",
      label: "Rust Guide Hook",
      description: "Native 9router-guide-hook for UserPromptSubmit & PreCompact",
      enabled: rustGuideEnabled,
      available: paths.rustGuideHookReady,
      toggleable: paths.rustGuideHookReady,
      status: !paths.rustGuideHookReady ? "unavailable" : rustGuideEnabled ? "ready" : "off",
      detail: !paths.rustGuideHookReady ? "binary missing" : guide.engine,
      targetPath: paths.rustGuideHookPath,
    },
    {
      id: "rust_auto_mode",
      label: "Rust Auto-Mode Hook",
      description: "Native 9router-auto-mode for SessionStart routing",
      enabled: rustAutoModeEnabled,
      available: paths.rustAutoModeReady,
      toggleable: paths.rustAutoModeReady,
      status: !paths.rustAutoModeReady ? "unavailable" : rustAutoModeEnabled ? "ready" : "off",
      detail: !paths.rustAutoModeReady ? "binary missing" : autoMode.engine,
      targetPath: paths.rustAutoModePath,
    },
    {
      id: "rust_post_verifier",
      label: "Rust Post-Tool Verifier",
      description: "Native 9router-post-verifier for Claude & Gemini PostToolUse",
      enabled: rustPostVerifierEnabled,
      available: paths.rustPostVerifierReady,
      toggleable: paths.rustPostVerifierReady,
      status: !paths.rustPostVerifierReady ? "unavailable" : rustPostVerifierEnabled ? "ready" : "off",
      detail: !paths.rustPostVerifierReady ? "binary missing" : postVerifier.engine,
      targetPath: paths.rustPostVerifierPath,
    },
    {
      id: "rust_pretool_guard",
      label: "Rust PreTool Guard",
      description: "Native 9router-pretool-guard for Claude & Gemini PreToolUse",
      enabled: rustPretoolGuardEnabled,
      available: paths.rustPretoolGuardReady,
      toggleable: paths.rustPretoolGuardReady,
      status: !paths.rustPretoolGuardReady ? "unavailable" : rustPretoolGuardEnabled ? "ready" : "off",
      detail: !paths.rustPretoolGuardReady ? "binary missing" : pretoolGuard.engine,
      targetPath: paths.rustPretoolGuardPath,
    },
    {
      id: "rust_agents_cli",
      label: "Rust 9router-agents CLI",
      description: "Switch ~/.local/bin/9router-agents symlink to native binary",
      enabled: rustAgentsCliEnabled,
      available: paths.rustAgentsCliReady,
      toggleable: paths.rustAgentsCliReady && agentsCli.engine !== "file",
      status: !paths.rustAgentsCliReady ? "unavailable" : rustAgentsCliEnabled ? "ready" : "off",
      detail: !paths.rustAgentsCliReady ? "binary missing" : agentsCli.engine,
      targetPath: paths.rustAgentsCliPath,
    },
    {
      id: "cli_symlink",
      label: "9router-agents CLI",
      description: "Symlink ~/.local/bin/9router-agents",
      enabled: cli.enabled,
      available: true,
      toggleable: true,
      status: cli.enabled ? "ready" : "off",
      detail: cli.enabled ? "linked" : "not linked",
      targetPath: paths.cliSymlinkPath,
    },
    {
      id: "watchdog_auto",
      label: "Auto-Heal Watchdog",
      description: "Periodic systemd health & stale session hygiene",
      enabled: watchdogEnabled,
      available: true,
      toggleable: true,
      status: watchdogEnabled ? "ready" : "off",
      detail: watchdogEnabled ? "timer active" : "not active",
      targetPath: paths.watchdogTimerPath,
    },
    {
      id: "prompt_vault",
      label: "Prompt Vault Capture",
      description: "Record sanitized prompt history per session (~/.9router/prompt-history.sqlite)",
      enabled: promptVaultEnabled,
      available: true,
      toggleable: true,
      status: promptVaultEnabled ? "ready" : "off",
      detail: promptVaultEnabled ? "capturing" : "disabled",
      targetPath: paths.promptDisabledPath,
    },
  ];

  const rustComponentIds = [
    "rust_hook",
    "rust_mcp",
    "rust_hub_client",
    "rust_activity_hook",
    "rust_guide_hook",
    "rust_auto_mode",
    "rust_post_verifier",
    "rust_pretool_guard",
    "rust_agents_cli",
  ];
  const readyCount = components.filter((c) => c.enabled).length;
  const rustEngineCount = components.filter(
    (c) => rustComponentIds.includes(c.id) && c.enabled
  ).length;

  return {
    readyCount,
    totalCount: components.length,
    rustEngineCount,
    rustEngineTotal: rustComponentIds.length,
    hookEngine,
    mcpEngine: mcp.engine,
    hubEngine: hub.engine,
    activityEngine: activity.engine,
    guideEngine: guide.engine,
    autoModeEngine: autoMode.engine,
    postVerifierEngine: postVerifier.engine,
    pretoolGuardEngine: pretoolGuard.engine,
    agentsCliEngine: agentsCli.engine,
    rustBinaryReady: paths.rustBinaryReady,
    rustBinaryPath: paths.rustBinaryPath,
    rustMcpReady: paths.rustMcpReady,
    rustMcpPath: paths.rustMcpPath,
    rustHubReady: paths.rustHubReady,
    rustHubPath: paths.rustHubPath,
    rustActivityHookReady: paths.rustActivityHookReady,
    rustActivityHookPath: paths.rustActivityHookPath,
    rustGuideHookReady: paths.rustGuideHookReady,
    rustGuideHookPath: paths.rustGuideHookPath,
    rustAutoModeReady: paths.rustAutoModeReady,
    rustAutoModePath: paths.rustAutoModePath,
    rustPostVerifierReady: paths.rustPostVerifierReady,
    rustPostVerifierPath: paths.rustPostVerifierPath,
    rustPretoolGuardReady: paths.rustPretoolGuardReady,
    rustPretoolGuardPath: paths.rustPretoolGuardPath,
    rustAgentsCliReady: paths.rustAgentsCliReady,
    rustAgentsCliPath: paths.rustAgentsCliPath,
    components,
  };
}

export function toggleSetupComponent(component, enabled, options = {}) {
  if (!TOGGLEABLE_COMPONENTS.has(component)) {
    throw createError("Invalid setup component", 400);
  }
  if (typeof enabled !== "boolean") {
    throw createError("enabled must be a boolean", 400);
  }

  const paths = resolvePaths(options);
  let changed = false;
  let backup = null;

  if (component === "claude_hooks" || component === "gemini_hooks") {
    const isClaude = component === "claude_hooks";
    const settingsPath = isClaude ? paths.claudeSettingsPath : paths.geminiSettingsPath;
    const events = isClaude ? CLAUDE_EVENTS : GEMINI_EVENTS;
    const harness = isClaude ? "claude" : "gemini";
    const { data, valid } = readJsonObject(settingsPath);
    if (!valid) throw createError(`Invalid JSON in ${path.basename(settingsPath)}`, 422);

    const useRust = options.preferRust !== false && paths.rustBinaryReady;
    const updated = enabled
      ? mergeHarnessHooks(data, harness, events, paths, useRust)
      : removeHarnessHooks(data, events);

    if (JSON.stringify(updated) !== JSON.stringify(data)) {
      backup = atomicWriteJson(settingsPath, updated, paths.backupDir);
      changed = true;
    }
  } else if (component === "rust_hook") {
    if (enabled && !paths.rustBinaryReady) {
      throw createError("Rust hook binary is not available", 422);
    }
    const claude = inspectHooks(paths.claudeSettingsPath, CLAUDE_EVENTS);
    const gemini = inspectHooks(paths.geminiSettingsPath, GEMINI_EVENTS);
    const installBoth = enabled && claude.installedCount === 0 && gemini.installedCount === 0;

    for (const [shouldUpdate, settingsPath, harness, events] of [
      [installBoth || claude.installedCount > 0, paths.claudeSettingsPath, "claude", CLAUDE_EVENTS],
      [installBoth || gemini.installedCount > 0, paths.geminiSettingsPath, "gemini", GEMINI_EVENTS],
    ]) {
      if (!shouldUpdate) continue;
      const { data, valid } = readJsonObject(settingsPath);
      if (!valid) continue;
      const updated = mergeHarnessHooks(data, harness, events, paths, enabled);
      if (JSON.stringify(updated) !== JSON.stringify(data)) {
        backup = atomicWriteJson(settingsPath, updated, paths.backupDir) || backup;
        changed = true;
      }
    }
  } else if (component === "mcp_server") {
    const { data, valid } = readJsonObject(paths.mcpServersPath);
    if (!valid) throw createError("Invalid JSON in mcp-servers.json", 422);
    const updated = structuredClone(data);
    if (!updated.servers || typeof updated.servers !== "object" || Array.isArray(updated.servers)) {
      updated.servers = {};
    }
    if (enabled) {
      const port = options.port || process.env.PORT || "20128";
      const useRust = options.preferRust !== false && paths.rustMcpReady;
      const nextEntry = useRust
        ? {
            transport: "stdio",
            command: paths.rustMcpPath,
            args: [],
            env: { NINEROUTER_PORT: String(port) },
          }
        : {
            transport: "stdio",
            command: process.execPath,
            args: [paths.mcpScriptPath],
            env: { NINEROUTER_PORT: String(port) },
          };
      if (JSON.stringify(updated.servers["agent-board"]) !== JSON.stringify(nextEntry)) {
        updated.servers["agent-board"] = nextEntry;
        backup = atomicWriteJson(paths.mcpServersPath, updated, paths.backupDir);
        changed = true;
      }
    } else if (Object.prototype.hasOwnProperty.call(updated.servers, "agent-board")) {
      delete updated.servers["agent-board"];
      backup = atomicWriteJson(paths.mcpServersPath, updated, paths.backupDir);
      changed = true;
    }
  } else if (component === "rust_mcp") {
    if (enabled && !paths.rustMcpReady) {
      throw createError("Rust MCP binary is not available", 422);
    }
    const { data, valid } = readJsonObject(paths.mcpServersPath);
    if (!valid) throw createError("Invalid JSON in mcp-servers.json", 422);
    const updated = structuredClone(data);
    const hasServers =
      updated.servers && typeof updated.servers === "object" && !Array.isArray(updated.servers);
    if (!hasServers) {
      updated.servers = {};
    }
    const existing = updated.servers["agent-board"];
    const hasExisting = Object.prototype.hasOwnProperty.call(updated.servers, "agent-board");
    if (enabled || hasExisting) {
      const port =
        options.port ||
        existing?.env?.NINEROUTER_PORT ||
        process.env.PORT ||
        "20128";
      const nextEntry = enabled
        ? {
            transport: "stdio",
            command: paths.rustMcpPath,
            args: [],
            env: { NINEROUTER_PORT: String(port) },
          }
        : {
            transport: "stdio",
            command: process.execPath,
            args: [paths.mcpScriptPath],
            env: { NINEROUTER_PORT: String(port) },
          };
      if (JSON.stringify(existing) !== JSON.stringify(nextEntry)) {
        updated.servers["agent-board"] = nextEntry;
        backup = atomicWriteJson(paths.mcpServersPath, updated, paths.backupDir);
        changed = true;
      }
    }
  } else if (component === "rust_hub_client") {
    if (enabled && !paths.rustHubReady) {
      throw createError("Rust MCP Hub binary is not available", 422);
    }
    let currentTarget = null;
    let symlinkExists = false;
    try {
      const stat = fs.lstatSync(paths.hubSymlinkPath);
      if (!stat.isSymbolicLink()) {
        throw createError("Refusing to overwrite non-symlink 9router-mcp-hub", 422);
      }
      symlinkExists = true;
      currentTarget = path.resolve(
        path.dirname(paths.hubSymlinkPath),
        fs.readlinkSync(paths.hubSymlinkPath)
      );
    } catch (err) {
      if (err?.statusCode === 422) throw err;
      if (err?.code !== "ENOENT") throw err;
    }

    const desiredTarget = enabled ? paths.rustHubPath : paths.nodeHubPath;
    if (!enabled && !paths.nodeHubReady) {
      throw createError("Node hub-client.mjs fallback is not available", 422);
    }

    if (!symlinkExists || currentTarget !== desiredTarget) {
      fs.mkdirSync(paths.binDir, { recursive: true, mode: 0o755 });
      const tmpLink = path.join(paths.binDir, `.9router-mcp-hub.tmp.${process.pid}.${Date.now()}`);
      try {
        fs.symlinkSync(desiredTarget, tmpLink);
        fs.renameSync(tmpLink, paths.hubSymlinkPath);
      } catch (err) {
        try {
          fs.unlinkSync(tmpLink);
        } catch {}
        throw err;
      }
      changed = true;
    }
  } else if (component === "cli_symlink") {
    if (enabled) {
      const targetPath =
        options.preferRust !== false && paths.rustAgentsCliReady
          ? paths.rustAgentsCliPath
          : paths.cliTargetPath;
      if (fs.existsSync(targetPath)) {
        fs.mkdirSync(paths.binDir, { recursive: true, mode: 0o755 });
        const cur = inspectCliSymlink(paths);
        if (!cur.enabled) {
          if (cur.exists) {
            const stat = fs.lstatSync(paths.cliSymlinkPath);
            if (stat.isSymbolicLink()) {
              fs.unlinkSync(paths.cliSymlinkPath);
            } else {
              throw createError("Non-symlink file exists at CLI path", 409);
            }
          }
          fs.symlinkSync(targetPath, paths.cliSymlinkPath);
          changed = true;
        }
      }
    } else {
      try {
        const stat = fs.lstatSync(paths.cliSymlinkPath);
        if (stat.isSymbolicLink()) {
          const rawTarget = fs.readlinkSync(paths.cliSymlinkPath);
          const resolved = path.resolve(path.dirname(paths.cliSymlinkPath), rawTarget);
          if (
            resolved.startsWith(paths.shareDir + path.sep) ||
            resolved === paths.cliTargetPath ||
            resolved === paths.rustAgentsCliPath
          ) {
            fs.unlinkSync(paths.cliSymlinkPath);
            changed = true;
          }
        }
      } catch {
        changed = false;
      }
    }
  } else if (component === "rust_agents_cli") {
    if (enabled && !paths.rustAgentsCliReady) {
      throw createError("Rust 9router-agents CLI binary is not available", 422);
    }
    if (!enabled && !fs.existsSync(paths.cliTargetPath)) {
      throw createError("Fallback 9router-agents CLI is not available", 422);
    }
    let currentTarget = null;
    let symlinkExists = false;
    try {
      const stat = fs.lstatSync(paths.cliSymlinkPath);
      if (!stat.isSymbolicLink()) {
        throw createError("Refusing to overwrite non-symlink 9router-agents", 422);
      }
      symlinkExists = true;
      currentTarget = path.resolve(
        path.dirname(paths.cliSymlinkPath),
        fs.readlinkSync(paths.cliSymlinkPath)
      );
    } catch (err) {
      if (err?.statusCode === 422) throw err;
      if (err?.code !== "ENOENT") throw err;
    }

    const desiredTarget = enabled ? paths.rustAgentsCliPath : paths.cliTargetPath;
    if (!symlinkExists || currentTarget !== desiredTarget) {
      fs.mkdirSync(paths.binDir, { recursive: true, mode: 0o755 });
      const tmpLink = path.join(paths.binDir, `.9router-agents.tmp.${process.pid}.${Date.now()}`);
      try {
        fs.symlinkSync(desiredTarget, tmpLink);
        fs.renameSync(tmpLink, paths.cliSymlinkPath);
      } catch (err) {
        try {
          fs.unlinkSync(tmpLink);
        } catch {}
        throw err;
      }
      changed = true;
    }
  } else if (component === "watchdog_auto") {
    if (
      process.env.NATIVE_PERMISSIONS_SKIP_PROBES !== "1" &&
      !options.homeDir &&
      !process.env.NATIVE_CONTROL_HOME
    ) {
      try {
        execFileSync(
          "systemctl",
          ["--user", enabled ? "enable" : "disable", "--now", "9router-ops-watchdog.timer"],
          { timeout: 3000, stdio: "pipe" }
        );
        changed = true;
      } catch (err) {
        throw createError(err?.message || "Failed to toggle watchdog timer", 500);
      }
    }
  } else if (component === "prompt_vault") {
    if (enabled) {
      if (fs.existsSync(paths.promptDisabledPath)) {
        fs.unlinkSync(paths.promptDisabledPath);
        changed = true;
      }
    } else if (!fs.existsSync(paths.promptDisabledPath)) {
      fs.mkdirSync(path.dirname(paths.promptDisabledPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(paths.promptDisabledPath, `disabled:${Date.now()}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.chmodSync(paths.promptDisabledPath, 0o600);
      changed = true;
    }
  } else {
    const hookSpecs = getScriptHookSpecs(paths);
    const spec = hookSpecs[component];
    if (spec) {
      if (enabled && !spec.ready) {
        throw createError(spec.missingError, 422);
      }
      const res = toggleScriptHook(spec, enabled, paths.backupDir);
      changed = res.changed;
      backup = res.backup;
    }
  }

  return {
    ok: true,
    component,
    enabled,
    changed,
    backup,
    setup: getSetupStatus(options),
  };
}

export function runAutoSetupAll({ preferRust = true } = {}, options = {}) {
  const mergedOptions = { ...options, preferRust };
  const paths = resolvePaths(options);
  const hub = inspectHubClient(paths);
  const agentsCli = inspectAgentsCli(paths);
  const componentsToSetup = ["cli_symlink", "claude_hooks", "gemini_hooks", "mcp_server"];
  if (preferRust && paths.rustHubReady && hub.engine !== "file") {
    componentsToSetup.push("rust_hub_client");
  }
  if (preferRust && paths.rustActivityHookReady) {
    componentsToSetup.push("rust_activity_hook");
  }
  if (preferRust && paths.rustGuideHookReady) {
    componentsToSetup.push("rust_guide_hook");
  }
  if (preferRust && paths.rustAutoModeReady) {
    componentsToSetup.push("rust_auto_mode");
  }
  if (preferRust && paths.rustPostVerifierReady) {
    componentsToSetup.push("rust_post_verifier");
  }
  if (preferRust && paths.rustPretoolGuardReady) {
    componentsToSetup.push("rust_pretool_guard");
  }
  if (preferRust && paths.rustAgentsCliReady && agentsCli.engine !== "file") {
    componentsToSetup.push("rust_agents_cli");
  }
  const results = [];
  for (const component of componentsToSetup) {
    const res = toggleSetupComponent(component, true, mergedOptions);
    results.push({ component, changed: res.changed, backup: res.backup });
  }
  return {
    ok: true,
    results,
    setup: getSetupStatus(options),
  };
}
