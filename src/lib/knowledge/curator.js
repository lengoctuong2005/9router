import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { extractCausalEnvelope } from "open-sse/utils/sessionManager.js";
import { resolveHarnessPaths } from "@/lib/paths/harnessPaths";
import { scanContextFileSecurity } from "@/lib/knowledge/hygieneScanner";

const MS_PER_DAY = 86_400_000;
const MAX_SCAN_BYTES = 262_144;

function getCuratorPaths(env = process.env) {
  const paths = resolveHarnessPaths(env);
  const routerHome = path.join(paths.homeDir, ".9router");
  return {
    paths,
    routerHome,
    usagePath: path.join(routerHome, "skill-usage.json"),
    approvalsPath: path.join(routerHome, "curator-approvals.json"),
    ledgerPath: path.join(routerHome, "curator-ledger.jsonl"),
    archiveDir: path.join(routerHome, "parked-harness", "curator-archive"),
  };
}

function getKnownHarnessRoots(paths) {
  const candidates = [
    paths.geminiRoot,
    paths.claudeRoot,
    paths.hermesRoot,
    paths.opencodeRoot,
    path.join(paths.homeDir, ".9router"),
    paths.routerDataDir,
    path.join(paths.homeDir, ".config", "Claude-3p"),
  ].filter(Boolean);
  return [...new Set(candidates.map((root) => path.resolve(root)))];
}

function isStrictSubPath(candidate, root) {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveRealPathWithMissing(targetPath) {
  const resolved = path.resolve(targetPath);
  const missingParts = [];
  let cursor = resolved;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingParts.unshift(path.basename(cursor));
    cursor = parent;
  }
  const baseReal = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return missingParts.length > 0 ? path.join(baseReal, ...missingParts) : baseReal;
}

function assertWithinHarnessRoots(targetPath, paths) {
  if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0")) {
    throw new Error("Invalid path");
  }
  const resolvedTarget = path.resolve(targetPath);
  const realTarget = resolveRealPathWithMissing(resolvedTarget);
  const roots = getKnownHarnessRoots(paths);

  const inResolvedRoot = roots.some((root) => isStrictSubPath(resolvedTarget, root));
  const inRealRoot = roots.some((root) => {
    const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : root;
    return isStrictSubPath(realTarget, realRoot);
  });

  if (!inResolvedRoot || !inRealRoot) {
    const err = new Error(`Path outside known harness roots: ${targetPath}`);
    err.code = "ERR_PATH_OUTSIDE_HARNESS_ROOTS";
    throw err;
  }
  return resolvedTarget;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic0600(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
}

function appendJsonl0600(filePath, entry) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const line = `${JSON.stringify(entry)}\n`;
  fs.appendFileSync(filePath, line, { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

function sanitizeAssetId(assetId) {
  const cleaned = String(assetId || "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^\.+/, "");
  return cleaned || "asset";
}

function computePathSha256(targetPath) {
  const hash = crypto.createHash("sha256");
  const stat = fs.lstatSync(targetPath);

  if (stat.isFile()) {
    hash.update("file\0");
    hash.update(fs.readFileSync(targetPath));
    return hash.digest("hex");
  }

  if (stat.isSymbolicLink()) {
    hash.update("symlink\0");
    hash.update(fs.readlinkSync(targetPath));
    return hash.digest("hex");
  }

  if (stat.isDirectory()) {
    const walk = (dirPath, relPrefix) => {
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const full = path.join(dirPath, entry.name);
        const entryStat = fs.lstatSync(full);
        if (entryStat.isDirectory()) {
          hash.update(`dir:${rel}\0`);
          walk(full, rel);
        } else if (entryStat.isSymbolicLink()) {
          hash.update(`symlink:${rel}\0`);
          hash.update(fs.readlinkSync(full));
          hash.update("\0");
        } else if (entryStat.isFile()) {
          const buf = fs.readFileSync(full);
          hash.update(`file:${rel}:${buf.length}\0`);
          hash.update(buf);
          hash.update("\0");
        }
      }
    };
    hash.update("rootdir\0");
    walk(targetPath, "");
    return hash.digest("hex");
  }

  throw new Error(`Unsupported file type at ${targetPath}`);
}

function parseTimestampMs(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function collectSkillScanTargets(item) {
  const targets = [];
  if (typeof item?.content === "string") {
    targets.push({ text: item.content, filePath: item.sourcePath || item.path || "" });
    return targets;
  }

  const candidatePath = item?.sourcePath || item?.path;
  if (!candidatePath || typeof candidatePath !== "string" || !fs.existsSync(candidatePath)) {
    return targets;
  }

  try {
    const st = fs.lstatSync(candidatePath);
    if (st.isFile()) {
      const raw = fs.readFileSync(candidatePath, "utf8").slice(0, MAX_SCAN_BYTES);
      targets.push({ text: raw, filePath: candidatePath });
    } else if (st.isDirectory()) {
      const entries = fs.readdirSync(candidatePath, { withFileTypes: true });
      const mdFiles = entries
        .filter((e) => e.isFile() && /\.(md|txt|ya?ml)$/i.test(e.name))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 10);
      for (const entry of mdFiles) {
        const full = path.join(candidatePath, entry.name);
        const raw = fs.readFileSync(full, "utf8").slice(0, MAX_SCAN_BYTES);
        targets.push({ text: raw, filePath: full });
      }
    }
  } catch {
    return targets;
  }
  return targets;
}

function runItemSecurityCheck(item) {
  if (item?.securityPassed === false || item?.scanResult?.safe === false) {
    return {
      safe: false,
      findings: Array.isArray(item?.scanResult?.findings) ? item.scanResult.findings : [],
    };
  }

  const targets = collectSkillScanTargets(item);
  if (targets.length === 0) {
    return { safe: true, findings: [] };
  }

  const allFindings = [];
  for (const target of targets) {
    const res = scanContextFileSecurity(target.text, target.filePath);
    if (!res.safe && Array.isArray(res.findings)) {
      allFindings.push(...res.findings);
    }
  }
  return {
    safe: allFindings.length === 0,
    findings: allFindings,
  };
}

export function getCuratorUsage(env = process.env) {
  const { usagePath } = getCuratorPaths(env);
  const data = readJsonSafe(usagePath, { version: 1, assets: {} });
  return data.assets && typeof data.assets === "object" ? data.assets : {};
}

export function readCuratorLedger(env = process.env) {
  const { ledgerPath } = getCuratorPaths(env);
  if (!fs.existsSync(ledgerPath)) return [];
  const lines = fs.readFileSync(ledgerPath, "utf8").split(/\r?\n/);
  const entries = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
    }
  }
  return entries;
}

export function recordAssetUsage(assetId, actionType = "use", env = process.env) {
  if (typeof assetId !== "string" || !assetId.trim()) {
    throw new Error("assetId is required");
  }
  const id = assetId.trim();
  const action = typeof actionType === "string" && actionType.trim() ? actionType.trim() : "use";
  const { usagePath } = getCuratorPaths(env);
  const doc = readJsonSafe(usagePath, { version: 1, assets: {} });
  if (!doc.assets || typeof doc.assets !== "object") {
    doc.assets = {};
  }

  const nowIso = new Date().toISOString();
  const prev = doc.assets[id] && typeof doc.assets[id] === "object" ? doc.assets[id] : {};
  const prevActions = prev.actions && typeof prev.actions === "object" ? prev.actions : {};

  const nextEntry = {
    count: Number(prev.count || 0) + 1,
    firstUsedAt: prev.firstUsedAt || nowIso,
    lastUsedAt: nowIso,
    actions: {
      ...prevActions,
      [action]: Number(prevActions[action] || 0) + 1,
    },
  };

  doc.version = 1;
  doc.assets[id] = nextEntry;
  writeJsonAtomic0600(usagePath, doc);

  return { assetId: id, ...nextEntry };
}

export function approveAsset(assetId, env = process.env) {
  if (typeof assetId !== "string" || !assetId.trim()) {
    throw new Error("assetId is required");
  }
  const id = assetId.trim();
  const { approvalsPath } = getCuratorPaths(env);
  const doc = readJsonSafe(approvalsPath, { version: 1, assets: {} });
  if (!doc.assets || typeof doc.assets !== "object") {
    doc.assets = {};
  }

  const approvedAt = new Date().toISOString();
  doc.version = 1;
  doc.assets[id] = { approvedAt };
  writeJsonAtomic0600(approvalsPath, doc);

  return { ok: true, assetId: id, approvedAt };
}

export function evaluateCuratorLifecycle(
  items = [],
  { staleDays = 14, archiveDays = 30, now } = {},
  env = process.env
) {
  const nowMs = parseTimestampMs(now) ?? Date.now();
  const { usagePath, approvalsPath } = getCuratorPaths(env);
  const usageDoc = readJsonSafe(usagePath, { version: 1, assets: {} });
  const approvalsDoc = readJsonSafe(approvalsPath, { version: 1, assets: {} });
  const usageMap = usageDoc.assets && typeof usageDoc.assets === "object" ? usageDoc.assets : {};
  const approvalMap =
    approvalsDoc.assets && typeof approvalsDoc.assets === "object" ? approvalsDoc.assets : {};

  const counts = {
    total: 0,
    active: 0,
    stale: 0,
    archived: 0,
    quarantined: 0,
    pinned: 0,
  };

  const evaluated = (Array.isArray(items) ? items : []).map((item) => {
    const id = String(item?.id || item?.name || "").trim();
    const pinned = Boolean(item?.pinned);
    const approved = Boolean((id && approvalMap[id]) || item?.approved);
    const createdBy = item?.created_by ?? item?.createdBy ?? "";
    const isSkill =
      item?.kind === "skill" ||
      item?.type === "skill" ||
      id.startsWith("skill:") ||
      createdBy === "agent";

    let quarantineReason = null;
    let securityFindings = [];

    if (!approved) {
      if (createdBy === "agent") {
        quarantineReason = "created_by_agent";
      } else if (isSkill || typeof item?.content === "string" || item?.sourcePath || item?.path) {
        const sec = runItemSecurityCheck(item);
        if (!sec.safe) {
          quarantineReason = "security_scan_failed";
          securityFindings = sec.findings;
        }
      }
    }

    const usageLastMs = id ? parseTimestampMs(usageMap[id]?.lastUsedAt) : null;
    const itemLastMs = parseTimestampMs(item?.lastUsedAt ?? item?.updatedAt ?? item?.createdAt);
    const effectiveLastMs =
      usageLastMs !== null && itemLastMs !== null
        ? Math.max(usageLastMs, itemLastMs)
        : usageLastMs ?? itemLastMs;

    const ageDays =
      effectiveLastMs !== null ? Math.max(0, (nowMs - effectiveLastMs) / MS_PER_DAY) : null;

    let lifecycle = "active";
    if (quarantineReason) {
      lifecycle = "quarantined";
    } else if (pinned) {
      lifecycle = "active";
    } else if (ageDays !== null) {
      if (ageDays >= archiveDays) {
        lifecycle = "archived";
      } else if (ageDays >= staleDays) {
        lifecycle = "stale";
      }
    }

    counts.total += 1;
    counts[lifecycle] += 1;
    if (pinned) counts.pinned += 1;

    return {
      ...item,
      id,
      pinned,
      approved,
      lifecycle,
      ageDays,
      lastUsedAt: effectiveLastMs !== null ? new Date(effectiveLastMs).toISOString() : null,
      ...(quarantineReason ? { quarantineReason } : {}),
      ...(securityFindings.length > 0 ? { securityFindings } : {}),
    };
  });

  return {
    items: evaluated,
    counts,
    thresholds: { staleDays, archiveDays },
    evaluatedAt: new Date(nowMs).toISOString(),
  };
}

export function archiveStaleAsset(
  assetId,
  {
    reason = "stale",
    srcPath,
    dryRun = false,
    causalEnvelope,
    sessionId,
    session_id,
    traceId,
    trace_id,
    turnSeq,
    turn_seq,
    causalParentId,
    causal_parent_id,
  } = {},
  env = process.env
) {
  if (typeof assetId !== "string" || !assetId.trim()) {
    throw new Error("assetId is required");
  }
  const { paths, ledgerPath, archiveDir } = getCuratorPaths(env);
  const resolvedSrc = assertWithinHarnessRoots(srcPath, paths);

  if (!fs.existsSync(resolvedSrc)) {
    throw new Error(`Source asset not found: ${resolvedSrc}`);
  }

  const sha256 = computePathSha256(resolvedSrc);
  const opId = `cur_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const ts = new Date().toISOString();
  const safeId = sanitizeAssetId(assetId);
  let archivePath = path.join(archiveDir, safeId);
  if (fs.existsSync(archivePath)) {
    archivePath = path.join(archiveDir, `${safeId}-${opId}`);
  }
  assertWithinHarnessRoots(archivePath, paths);

  const causal = extractCausalEnvelope(
    causalEnvelope || { sessionId, session_id, traceId, trace_id, turnSeq, turn_seq, causalParentId, causal_parent_id }
  );

  const record = {
    opId,
    ts,
    action: "archive",
    assetId: assetId.trim(),
    reason: String(reason || "stale"),
    srcPath: resolvedSrc,
    archivePath,
    sha256,
    ...(causal.session_id ? { session_id: causal.session_id } : {}),
    ...(causal.trace_id ? { trace_id: causal.trace_id } : {}),
    ...(causal.turn_seq !== null ? { turn_seq: causal.turn_seq } : {}),
    ...(causal.causal_parent_id ? { causal_parent_id: causal.causal_parent_id } : {}),
  };

  if (dryRun) {
    return { ok: true, dryRun: true, ...record };
  }

  fs.mkdirSync(archiveDir, { recursive: true });
  fs.renameSync(resolvedSrc, archivePath);
  appendJsonl0600(ledgerPath, record);

  return { ok: true, dryRun: false, ...record };
}

export function rollbackCuratorOperation(opId, env = process.env, causalInput = null) {
  if (typeof opId !== "string" || !opId.trim()) {
    throw new Error("opId is required");
  }
  const targetId = opId.trim();
  const { paths, ledgerPath } = getCuratorPaths(env);
  const ledger = readCuratorLedger(env);

  const archiveEntry = ledger.find(
    (entry) => entry.opId === targetId && entry.action === "archive"
  );
  if (!archiveEntry) {
    throw new Error(`Curator operation not found: ${targetId}`);
  }

  const alreadyRolledBack = ledger.some(
    (entry) => entry.action === "rollback" && entry.targetOpId === targetId
  );
  if (alreadyRolledBack) {
    throw new Error(`Curator operation already rolled back: ${targetId}`);
  }

  const safeSrcPath = assertWithinHarnessRoots(archiveEntry.srcPath, paths);
  const safeArchivePath = assertWithinHarnessRoots(archiveEntry.archivePath, paths);

  if (!fs.existsSync(safeArchivePath)) {
    throw new Error(`Archived asset missing: ${safeArchivePath}`);
  }

  const actualSha256 = computePathSha256(safeArchivePath);
  if (actualSha256 !== archiveEntry.sha256) {
    throw new Error(
      `SHA-256 verification failed for ${targetId}: expected ${archiveEntry.sha256}, got ${actualSha256}`
    );
  }

  if (fs.existsSync(safeSrcPath)) {
    throw new Error(`Restore destination already exists: ${safeSrcPath}`);
  }

  fs.mkdirSync(path.dirname(safeSrcPath), { recursive: true });
  fs.renameSync(safeArchivePath, safeSrcPath);

  const restoredSha256 = computePathSha256(safeSrcPath);
  if (restoredSha256 !== archiveEntry.sha256) {
    throw new Error(`Post-restore SHA-256 mismatch for ${targetId}`);
  }

  const rollbackOpId = `cur_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const ts = new Date().toISOString();
  const causal = extractCausalEnvelope(causalInput || archiveEntry);
  appendJsonl0600(ledgerPath, {
    opId: rollbackOpId,
    ts,
    action: "rollback",
    targetOpId: targetId,
    assetId: archiveEntry.assetId,
    srcPath: safeSrcPath,
    archivePath: safeArchivePath,
    sha256: archiveEntry.sha256,
    ...(causal.session_id ? { session_id: causal.session_id } : {}),
    ...(causal.trace_id ? { trace_id: causal.trace_id } : {}),
    ...(causal.turn_seq !== null ? { turn_seq: causal.turn_seq } : {}),
    ...(causal.causal_parent_id ? { causal_parent_id: causal.causal_parent_id } : {}),
  });

  return {
    ok: true,
    opId: rollbackOpId,
    rolledBackOpId: targetId,
    assetId: archiveEntry.assetId,
    restoredPath: safeSrcPath,
    sha256: archiveEntry.sha256,
  };
}
