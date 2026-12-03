#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { selectAffectedTests } from "../src/lib/agents/testSmart.js";

export { buildReverseImportGraph, detectGitChangedFiles, selectAffectedTests } from "../src/lib/agents/testSmart.js";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const runTests = args.includes("--run");
  const jsonMode = args.includes("--json");
  const explicitFiles = args.filter((a) => !a.startsWith("--"));
  const result = selectAffectedTests({
    repoRoot: process.cwd(),
    files: explicitFiles.length > 0 ? explicitFiles : null,
  });

  if (jsonMode && !runTests) {
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  }

  if (result.selectedTests.length === 0) {
    if (jsonMode) {
      console.log(JSON.stringify({ ...result, executed: false }, null, 2));
    } else {
      console.log("No affected unit tests matched.");
    }
    process.exit(0);
  }

  if (!runTests) {
    for (const t of result.selectedTests) console.log(t);
    process.exit(0);
  }

  try {
    execFileSync(
      process.execPath,
      ["scripts/run-isolated-tests.mjs", "--no-file-parallelism", ...result.selectedTests],
      { cwd: process.cwd(), stdio: "inherit" }
    );
  } catch (err) {
    process.exit(typeof err?.status === "number" ? err.status : 1);
  }
}
