import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { describe, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

const NATIVE_CONTROL_PAGE_PATH = path.join(
  REPO_ROOT,
  "src/app/(dashboard)/dashboard/native-control/page.js"
);
const WORKFLOW_PANEL_PATH = path.join(
  REPO_ROOT,
  "src/app/(dashboard)/dashboard/agents/components/AgentWorkflowToolsPanel.js"
);

const NATIVE_AGENT_ENDPOINTS = [
  {
    slug: "adr-lock",
    path: "/api/native-agents/adr-lock",
    requiredTokens: ['action: "lock"', 'action: "release"', "repoRoot"],
  },
  {
    slug: "dag",
    path: "/api/native-agents/dag",
    requiredTokens: ['action: "slice"', "goalText", "availableDirs"],
  },
  {
    slug: "scope-fence",
    path: "/api/native-agents/scope-fence",
    requiredTokens: ["allowedDirs", "paths", "projectRoot"],
  },
  {
    slug: "sym-refactor",
    path: "/api/native-agents/sym-refactor",
    requiredTokens: ['action: "find"', "rootDir", "symbol"],
  },
  {
    slug: "worktree-hydrate",
    path: "/api/native-agents/worktree-hydrate",
    requiredTokens: ["repoRoot", "worktreeRoot", "dryRun: true"],
  },
  {
    slug: "ephemeral-state",
    path: "/api/native-agents/ephemeral-state",
    requiredTokens: ['action: "reap"', "rootDir"],
  },
  {
    slug: "silent-spin",
    path: "/api/native-agents/silent-spin",
    requiredTokens: ['action: "evaluate"', "events"],
  },
  {
    slug: "auto-bisect",
    path: "/api/native-agents/auto-bisect",
    requiredTokens: ['action: "classify"', "testCmd", "args", "cwd"],
  },
];

function parseJsxModule(filePath) {
  const source = fs.readFileSync(filePath, "utf8");
  const ast = parse(source, {
    sourceType: "module",
    plugins: ["jsx"],
  });
  return { source, ast };
}

describe("Wave-next UI wiring and syntax verification", () => {
  it("parses native-control/page.js with zero syntax errors, zero comments, and wires /api/native-control/canary", () => {
    const { source, ast } = parseJsxModule(NATIVE_CONTROL_PAGE_PATH);
    assert.equal(ast.type, "File");
    assert.equal(ast.comments.length, 0, "native-control/page.js must have zero comments");

    const canaryRoutePath = path.join(REPO_ROOT, "src/app/api/native-control/canary/route.js");
    assert.equal(fs.existsSync(canaryRoutePath), true);

    assert.match(source, /\/api\/native-control\/canary\?healthUrl=/);
    assert.match(source, /fetch\("\/api\/native-control\/canary"/);
    assert.match(source, /action:\s*"watch"/);
    assert.match(source, /sampleCount:/);
    assert.match(source, /sampleIntervalMs:\s*500/);
    assert.match(source, /maxRssMb:/);
    assert.match(source, /Canary Health Guard/);
    assert.match(source, /Probe \/api\/health/);
    assert.match(source, /Run Canary Watch/);
    assert.match(source, /observedRestarts/);
    assert.match(source, /observed5xxRate/);
    assert.match(source, /rssSlopeMb/);
  });

  it("parses AgentWorkflowToolsPanel.js with zero syntax errors, zero comments, valid PropTypes, and wires all 8 /api/native-agents/* endpoints", () => {
    const { source, ast } = parseJsxModule(WORKFLOW_PANEL_PATH);
    assert.equal(ast.type, "File");
    assert.equal(ast.comments.length, 0, "AgentWorkflowToolsPanel.js must have zero comments");

    assert.match(source, /import PropTypes from "prop-types";/);
    assert.match(source, /AgentWorkflowToolsPanel\.propTypes\s*=\s*\{/);
    assert.match(source, /selectedProject:\s*PropTypes\.string/);

    for (const endpoint of NATIVE_AGENT_ENDPOINTS) {
      const routePath = path.join(
        REPO_ROOT,
        "src/app/api/native-agents",
        endpoint.slug,
        "route.js"
      );
      assert.equal(fs.existsSync(routePath), true, `Missing route file for ${endpoint.slug}`);
      assert.equal(
        source.includes(endpoint.path),
        true,
        `AgentWorkflowToolsPanel.js must wire ${endpoint.path}`
      );
      for (const token of endpoint.requiredTokens) {
        assert.equal(
          source.includes(token),
          true,
          `AgentWorkflowToolsPanel.js must include payload token ${token} for ${endpoint.path}`
        );
      }
    }
  });

  it("parses all 9 fixed dashboard UI components and verifies required wiring", () => {
    const checks = [
      {
        file: "src/shared/components/EditConnectionModal.js",
        tokens: ["<EditConnectionForm", 'key={`${connection.id || "conn"}:${isOpen ? "1" : "0"}`}'],
        absent: ["useEffect"],
      },
      {
        file: "src/shared/components/NineRemoteButton.js",
        tokens: ["visibilityState", "401", "403", "setAlertCount(openAlerts)"],
        absent: ["pendingApprovals"],
      },
      {
        file: "src/shared/components/NineRemotePromoModal.js",
        tokens: ["mergeQueue", "merge.process", "Process Merge Queue", "buildLocks", "portLeases"],
      },
      {
        file: "src/shared/components/Sidebar.js",
        tokens: ["shutdownTimerRef", "cancelledRef", "onClick={onCancel} disabled={isDisconnected}"],
      },
      {
        file: "src/shared/components/Header.js",
        tokens: ['"/agents"', "Agent Board", '"/telegram"', "Telegram Bot"],
      },
      {
        file: "src/app/(dashboard)/dashboard/token-saver/TokenSaverClient.js",
        tokens: ["settingError", "setSettingError", "if (!res.ok)"],
      },
      {
        file: "src/app/(dashboard)/dashboard/usage/components/ProviderLimits/index.js",
        tokens: ["parkError", "setParkError", "if (!res.ok)"],
      },
      {
        file: "src/app/(dashboard)/dashboard/providers/components/ProviderHealthHeatmap.js",
        tokens: ["probe_quarantined", "Probe Quarantined", '"expired"'],
      },
      {
        file: "src/app/(dashboard)/dashboard/providers/[id]/ConnectionRow.js",
        tokens: ["activeLockUntil", "setTimeout", "clearTimeout", "<CooldownTimer until={activeLockUntil}"],
        absent: ["setInterval"],
      },
    ];

    for (const check of checks) {
      const { source, ast } = parseJsxModule(path.join(REPO_ROOT, check.file));
      assert.equal(ast.type, "File", `${check.file} must parse cleanly`);
      for (const token of check.tokens) {
        assert.equal(source.includes(token), true, `${check.file} missing token: ${token}`);
      }
      for (const forbidden of check.absent || []) {
        assert.equal(source.includes(forbidden), false, `${check.file} must not include: ${forbidden}`);
      }
    }
  });
});
