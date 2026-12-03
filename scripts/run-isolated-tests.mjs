import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { computeResourceBudget } from "../src/lib/workers/housekeeper.js";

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
    fs.symlinkSync(
      realGeminiScripts,
      path.join(homeDir, ".gemini", "scripts"),
      process.platform === "win32" ? "junction" : undefined
    );
  }
  const budget = computeResourceBudget();
  const nodeOptions = baseEnv.NODE_OPTIONS || budget.nodeOptions;
  return {
    rootDir,
    budget,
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
      CARGO_BUILD_JOBS: baseEnv.CARGO_BUILD_JOBS || budget.env.CARGO_BUILD_JOBS,
      VITEST_MAX_WORKERS: baseEnv.VITEST_MAX_WORKERS || budget.env.VITEST_MAX_WORKERS,
      NODE_OPTIONS: nodeOptions,
    },
    cleanup() {
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

export function runIsolatedVitest(targets = [], extraArgs = []) {
  const iso = createIsolatedTestEnv();
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const vitestEntry = path.join(repoRoot, "tests", "node_modules", "vitest", "vitest.mjs");
  const configPath = path.join(repoRoot, "tests", "vitest.config.js");
  try {
    if (!iso.budget.allowed && !extraArgs.includes("--allow-low-ram") && process.env.NINEROUTER_IGNORE_RAM_GUARD !== "1") {
      console.error(`[resource-governor] Deferred vitest run: ${iso.budget.reason} (free=${iso.budget.metrics.freeRamPct}%)`);
      return 75;
    }
    const filteredArgs = extraArgs.filter((a) => a !== "--allow-low-ram");
    const hasMaxWorkersArg = filteredArgs.some((a) => a === "--maxWorkers" || a.startsWith("--maxWorkers="));
    const workerArgs = hasMaxWorkersArg ? [] : [`--maxWorkers=${iso.env.VITEST_MAX_WORKERS}`];
    const res = spawnSync(process.execPath, [vitestEntry, "run", "--config", configPath, ...workerArgs, ...filteredArgs, ...targets], {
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
