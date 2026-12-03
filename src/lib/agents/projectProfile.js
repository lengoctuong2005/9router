import fs from "node:fs";
import path from "node:path";
import { isWithinDir, resolveRealPathWithAncestors } from "./scopeFence.js";

const PROFILE_FILENAME = ".9router.json";
const ALLOWED_PROFILE_KEYS = new Set([
  "default_combo",
  "smart_mode",
  "mcp_working_set",
  "verify_fast_cmd",
  "allowed_dirs",
  "compression_flags",
]);

function assertProjectRootString(projectRoot) {
  if (typeof projectRoot !== "string" || !projectRoot.trim()) {
    throw new Error("projectRoot must be a non-empty string");
  }
}

function validateAllowedDirs(dirs, projectRoot) {
  assertProjectRootString(projectRoot);
  if (!Array.isArray(dirs)) {
    throw new Error("allowed_dirs must be an array of strings");
  }
  const realRoot = resolveRealPathWithAncestors(projectRoot);
  const out = [];
  for (const item of dirs) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error("allowed_dirs entries must be non-empty strings");
    }
    const trimmed = item.trim();
    const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(realRoot, trimmed);
    if (!isWithinDir(candidate, realRoot)) {
      throw new Error(`allowed_dirs entry escapes projectRoot: ${item}`);
    }
    const realCandidate = resolveRealPathWithAncestors(candidate);
    if (!isWithinDir(realCandidate, realRoot)) {
      throw new Error(`allowed_dirs symlink escapes projectRoot: ${item}`);
    }
    out.push(trimmed);
  }
  return out;
}

export function validateProjectProfile(raw, projectRoot = process.cwd()) {
  assertProjectRootString(projectRoot);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Project profile must be a plain object");
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_PROFILE_KEYS.has(key)) {
      throw new Error(`Unsupported project profile field: ${key}`);
    }
  }

  const profile = {};

  if (raw.default_combo !== undefined) {
    if (typeof raw.default_combo !== "string") {
      throw new Error("default_combo must be a string");
    }
    profile.default_combo = raw.default_combo;
  }

  if (raw.smart_mode !== undefined) {
    if (typeof raw.smart_mode !== "string") {
      throw new Error("smart_mode must be a string");
    }
    profile.smart_mode = raw.smart_mode;
  }

  if (raw.verify_fast_cmd !== undefined) {
    if (typeof raw.verify_fast_cmd !== "string") {
      throw new Error("verify_fast_cmd must be a string");
    }
    profile.verify_fast_cmd = raw.verify_fast_cmd;
  }

  if (raw.mcp_working_set !== undefined) {
    if (!Array.isArray(raw.mcp_working_set) || raw.mcp_working_set.some((v) => typeof v !== "string")) {
      throw new Error("mcp_working_set must be an array of strings");
    }
    profile.mcp_working_set = [...raw.mcp_working_set];
  }

  if (raw.allowed_dirs !== undefined) {
    profile.allowed_dirs = validateAllowedDirs(raw.allowed_dirs, projectRoot);
  }

  if (raw.compression_flags !== undefined) {
    if (!raw.compression_flags || typeof raw.compression_flags !== "object" || Array.isArray(raw.compression_flags)) {
      throw new Error("compression_flags must be a plain object");
    }
    profile.compression_flags = { ...raw.compression_flags };
  }

  return profile;
}

export function loadProjectProfile(cwd = process.cwd()) {
  assertProjectRootString(cwd);
  let current = path.resolve(cwd);
  try {
    if (fs.statSync(current).isFile()) {
      current = path.dirname(current);
    }
  } catch {
  }

  while (true) {
    const candidate = path.join(current, PROFILE_FILENAME);
    let stat = null;
    try {
      stat = fs.lstatSync(candidate);
    } catch {
      stat = null;
    }

    if (stat) {
      if (stat.isSymbolicLink()) {
        throw new Error(`Symlinked ${PROFILE_FILENAME} is rejected: ${candidate}`);
      }
      if (!stat.isFile()) {
        throw new Error(`${PROFILE_FILENAME} must be a regular file: ${candidate}`);
      }
      const realDir = fs.realpathSync(current);
      const realFile = fs.realpathSync(candidate);
      if (!isWithinDir(realFile, realDir)) {
        throw new Error(`${PROFILE_FILENAME} escapes project root: ${candidate}`);
      }
      const parsed = JSON.parse(fs.readFileSync(realFile, "utf8"));
      const profile = validateProjectProfile(parsed, realDir);
      return {
        found: true,
        projectRoot: realDir,
        profilePath: realFile,
        profile,
      };
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return {
        found: false,
        projectRoot: path.resolve(typeof cwd === "string" && cwd.trim() ? cwd : process.cwd()),
        profilePath: null,
        profile: null,
      };
    }
    current = parent;
  }
}

export function saveProjectProfile(projectRoot = process.cwd(), profile = {}) {
  assertProjectRootString(projectRoot);
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  const targetPath = path.join(realRoot, PROFILE_FILENAME);

  try {
    const existingStat = fs.lstatSync(targetPath);
    if (existingStat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked ${PROFILE_FILENAME}: ${targetPath}`);
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw err;
    }
  }

  const validated = validateProjectProfile(profile, realRoot);
  fs.writeFileSync(targetPath, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
  return {
    projectRoot: realRoot,
    profilePath: targetPath,
    profile: validated,
  };
}

export function resolveEffectiveProjectProfile(cwd = process.cwd(), boardSettings = {}) {
  const loaded = loadProjectProfile(cwd);
  const defaults = {};
  if (boardSettings && typeof boardSettings === "object") {
    for (const key of ALLOWED_PROFILE_KEYS) {
      if (boardSettings[key] !== undefined) {
        defaults[key] = boardSettings[key];
      }
    }
  }
  const validatedDefaults = validateProjectProfile(defaults, loaded.projectRoot);
  const effective = validateProjectProfile(
    {
      ...validatedDefaults,
      ...(loaded.profile || {}),
    },
    loaded.projectRoot
  );
  return {
    found: loaded.found,
    projectRoot: loaded.projectRoot,
    profilePath: loaded.profilePath,
    profile: effective,
  };
}
