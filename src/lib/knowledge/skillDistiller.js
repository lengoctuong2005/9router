import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "@/lib/knowledge/knowledgeBroker";
import { scanContextFileSecurity } from "@/lib/knowledge/hygieneScanner";

function slugify(value) {
  const base = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return base || "distilled-skill";
}

function normalizeList(items) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => redactSecrets(String(item || "").trim())).filter(Boolean);
}

function isProtectedHarnessPath(targetRealPath) {
  const home = os.homedir();
  const protectedDirs = [
    path.join(home, ".claude"),
    path.join(home, ".gemini"),
  ];
  for (const dir of protectedDirs) {
    let realProtected = path.resolve(dir);
    try {
      if (fs.existsSync(dir)) realProtected = fs.realpathSync(dir);
    } catch {}
    if (
      targetRealPath === realProtected ||
      targetRealPath.startsWith(realProtected + path.sep)
    ) {
      return true;
    }
  }
  return false;
}

function sanitizeFrontmatterScalar(value) {
  return String(value || "").replace(/[\r\n]+/g, " ").trim();
}

function resolveCandidateRealPath(targetPath) {
  let current = path.resolve(targetPath);
  const tail = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  const realBase = fs.existsSync(current) ? fs.realpathSync(current) : current;
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

export function distillSessionToSkillDraft({
  sessionId,
  title,
  goal,
  steps,
  commands,
  filesTouched,
  checks,
  draftDir = null,
} = {}) {
  const cleanSessionId = typeof sessionId === "string" ? sanitizeFrontmatterScalar(redactSecrets(sessionId)) : "";
  if (!cleanSessionId) {
    return { eligible: false, reason: "Missing sessionId" };
  }

  const cleanSteps = normalizeList(steps);
  if (cleanSteps.length < 3) {
    return {
      eligible: false,
      reason: "Requires at least 3 non-empty steps",
    };
  }

  const cleanTitle = sanitizeFrontmatterScalar(redactSecrets(String(title || goal || cleanSessionId)));
  const cleanGoal = sanitizeFrontmatterScalar(redactSecrets(String(goal || cleanTitle)));
  const cleanCommands = normalizeList(commands);
  const cleanFiles = normalizeList(filesTouched);
  const cleanChecks = normalizeList(checks);
  const skillName = slugify(cleanTitle);

  const lines = [
    "---",
    `name: ${skillName}`,
    `description: ${cleanGoal.replace(/\r?\n/g, " ").slice(0, 200)}`,
    `source_session: ${cleanSessionId}`,
    "status: draft",
    "requires_approval: true",
    "---",
    "",
    `# ${cleanTitle}`,
    "",
    "## Goal",
    cleanGoal,
    "",
    "## Steps",
    ...cleanSteps.map((s, idx) => `${idx + 1}. ${s}`),
  ];

  if (cleanCommands.length > 0) {
    lines.push("", "## Commands", ...cleanCommands.map((c) => `- \`${c}\``));
  }
  if (cleanFiles.length > 0) {
    lines.push("", "## Files Touched", ...cleanFiles.map((f) => `- \`${f}\``));
  }
  if (cleanChecks.length > 0) {
    lines.push("", "## Verification Checks", ...cleanChecks.map((c) => `- ${c}`));
  }
  lines.push("");

  const markdown = redactSecrets(lines.join("\n"));
  const scan = scanContextFileSecurity(markdown, "SKILL.md");
  if (!scan.safe) {
    return {
      eligible: true,
      blocked: true,
      findings: scan.findings,
      reason: "Draft failed security scan",
    };
  }

  let filePath = null;
  if (typeof draftDir === "string" && draftDir.trim()) {
    const resolved = path.resolve(draftDir.trim());
    const preCheckRealPath = resolveCandidateRealPath(resolved);
    if (isProtectedHarnessPath(resolved) || isProtectedHarnessPath(preCheckRealPath)) {
      return {
        eligible: true,
        blocked: true,
        findings: [{ ruleId: "protected-harness-dir", line: 1, snippet: preCheckRealPath }],
        reason: "Refusing to write inside protected harness directory",
      };
    }
    if (!fs.existsSync(resolved)) {
      fs.mkdirSync(resolved, { recursive: true });
    }
    const realDraftDir = fs.realpathSync(resolved);
    if (isProtectedHarnessPath(realDraftDir)) {
      return {
        eligible: true,
        blocked: true,
        findings: [{ ruleId: "protected-harness-dir", line: 1, snippet: realDraftDir }],
        reason: "Refusing to write inside protected harness directory",
      };
    }
    const stat = fs.statSync(realDraftDir);
    if (!stat.isDirectory()) {
      return {
        eligible: true,
        blocked: true,
        findings: [{ ruleId: "invalid-draft-dir", line: 1, snippet: realDraftDir }],
        reason: "draftDir is not a directory",
      };
    }
    filePath = path.join(realDraftDir, "SKILL.md");
    fs.writeFileSync(filePath, markdown, "utf8");
  }

  return {
    eligible: true,
    blocked: false,
    name: skillName,
    markdown,
    filePath,
    findings: [],
  };
}
