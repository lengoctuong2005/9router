import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export function createIsolatedTestEnv(baseEnv = process.env) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-isolated-"));
  const homeDir = path.join(rootDir, "home");
  const dataDir = path.join(rootDir, "data");
  const shadowDir = path.join(dataDir, "shadow-backup");
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(shadowDir, { recursive: true, mode: 0o700 });
  const realGeminiScripts = path.join(os.homedir(), ".gemini", "scripts");
  if (fs.existsSync(realGeminiScripts)) {
    fs.mkdirSync(path.join(homeDir, ".gemini"), { recursive: true, mode: 0o700 });
    fs.symlinkSync(realGeminiScripts, path.join(homeDir, ".gemini", "scripts"));
  }
  return {
    rootDir,
    env: {
      ...baseEnv,
      HOME: homeDir,
      USERPROFILE: homeDir,
      DATA_DIR: dataDir,
      AGENT_BOARD_DB: path.join(dataDir, "agent-board.sqlite"),
      NINEROUTER_PROMPT_DB_PATH: path.join(dataDir, "prompt-history.sqlite"),
      NINEROUTER_SHADOW_ROOT: shadowDir,
      NEXT_TELEMETRY_DISABLED: "1",
      TZ: "UTC",
      NODE_OPTIONS: [baseEnv.NODE_OPTIONS, "--max-old-space-size=4096"].filter(Boolean).join(" "),
    },
    cleanup() {
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

export function runIsolatedVitest(targets = [], extraArgs = []) {
  const iso = createIsolatedTestEnv();
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const vitestBin = path.join(repoRoot, "tests", "node_modules", ".bin", "vitest");
  const configPath = path.join(repoRoot, "tests", "vitest.config.js");
  try {
    const res = spawnSync(vitestBin, ["run", "--config", configPath, ...extraArgs, ...targets], {
      cwd: repoRoot,
      env: iso.env,
      stdio: "inherit",
    });
    return res.status ?? 1;
  } finally {
    iso.cleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const targets = [];
  const extraArgs = [];
  for (const arg of args) {
    if (arg.startsWith("-")) extraArgs.push(arg);
    else targets.push(arg);
  }
  process.exit(runIsolatedVitest(targets, extraArgs));
}
