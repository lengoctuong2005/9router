import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { buildTaskDag, sliceGoalByDirectories } from "@/lib/agents/taskDag";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_AGENTS_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const SLICE_ALLOWED_KEYS = new Set([
  "action",
  "goalText",
  "goal",
  "availableDirs",
  "dirs",
  "options",
  "projectRoot",
]);

const PLAN_ALLOWED_KEYS = new Set([
  "action",
  "tasks",
  "options",
  "projectRoot",
]);

const OPTIONS_ALLOWED_KEYS = new Set([
  "projectRoot",
  "preferWindowCombo",
  "strongestCombo",
  "fastCombo",
  "cheapCombo",
  "windowCombo",
  "fiveHourCombo",
  "balancedCombo",
  "defaultCombo",
]);

const OPTIONS_COMBO_KEYS = new Set([
  "strongestCombo",
  "fastCombo",
  "cheapCombo",
  "windowCombo",
  "fiveHourCombo",
  "balancedCombo",
  "defaultCombo",
]);

const PLAN_TASK_ALLOWED_KEYS = new Set([
  "id",
  "title",
  "name",
  "goal",
  "description",
  "layer",
  "role",
  "type",
  "allowedDirs",
  "dirs",
  "relDir",
  "dependsOn",
  "duration",
  "weight",
  "estimate",
  "preferWindowCombo",
]);

const MAX_PLAN_TASKS = 100;
const MAX_TASK_ARRAY_ITEMS = 32;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyAllowedKeys(obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isValidPathString(value) {
  return typeof value === "string" && value.length <= 512 && !value.includes("\0");
}

function isBoundedString(value, maxLen = 128) {
  return typeof value === "string" && value.length <= maxLen && !value.includes("\0");
}

function validateDagOptions(options) {
  if (options === undefined) return true;
  if (!isPlainObject(options) || !hasOnlyAllowedKeys(options, OPTIONS_ALLOWED_KEYS)) {
    return false;
  }
  if (options.projectRoot !== undefined && !isValidPathString(options.projectRoot)) {
    return false;
  }
  if (options.preferWindowCombo !== undefined && typeof options.preferWindowCombo !== "boolean") {
    return false;
  }
  for (const key of OPTIONS_COMBO_KEYS) {
    if (options[key] !== undefined && !isBoundedString(options[key], 128)) {
      return false;
    }
  }
  return true;
}

function validatePlanTask(task) {
  if (!isPlainObject(task) || !hasOnlyAllowedKeys(task, PLAN_TASK_ALLOWED_KEYS)) {
    return false;
  }
  for (const key of ["id", "layer", "role", "type"]) {
    if (task[key] !== undefined && !isBoundedString(task[key], 128)) return false;
  }
  for (const key of ["title", "name"]) {
    if (task[key] !== undefined && !isBoundedString(task[key], 512)) return false;
  }
  for (const key of ["goal", "description"]) {
    if (task[key] !== undefined && !isBoundedString(task[key], 4096)) return false;
  }
  if (task.relDir !== undefined && !isValidPathString(task.relDir)) {
    return false;
  }
  for (const key of ["allowedDirs", "dirs"]) {
    const val = task[key];
    if (val === undefined) continue;
    if (typeof val === "string") {
      if (!isValidPathString(val)) return false;
    } else if (Array.isArray(val)) {
      if (val.length > MAX_TASK_ARRAY_ITEMS || val.some((d) => !isValidPathString(d))) {
        return false;
      }
    } else {
      return false;
    }
  }
  if (task.dependsOn !== undefined) {
    if (
      !Array.isArray(task.dependsOn) ||
      task.dependsOn.length > MAX_TASK_ARRAY_ITEMS ||
      task.dependsOn.some((dep) => !isBoundedString(dep, 128))
    ) {
      return false;
    }
  }
  for (const key of ["duration", "weight", "estimate"]) {
    const val = task[key];
    if (val !== undefined && (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 1e9)) {
      return false;
    }
  }
  if (task.preferWindowCombo !== undefined && typeof task.preferWindowCombo !== "boolean") {
    return false;
  }
  return true;
}

function extractDagOptions(body) {
  const base = isPlainObject(body?.options) ? { ...body.options } : {};
  if (typeof body?.projectRoot === "string" && body.projectRoot.trim()) {
    base.projectRoot = body.projectRoot.trim();
  } else if (typeof base.projectRoot === "string") {
    const trimmed = base.projectRoot.trim();
    if (trimmed) base.projectRoot = trimmed;
    else delete base.projectRoot;
  }
  return base;
}

function isClientValidationError(err) {
  if (!err || err instanceof TypeError || err instanceof RangeError) return false;
  if (err.statusCode === 400) return true;
  if (
    err.code === "TASK_DAG_CYCLE" ||
    err.code === "ERR_TASK_CYCLE" ||
    err.code === "ERR_UNKNOWN_DEPENDENCY" ||
    Array.isArray(err.cycle)
  ) {
    return true;
  }
  return /^(?:Duplicate task id:|Task at index \d+ has an empty id)/i.test(String(err.message || ""));
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  const mediaType = (request.headers?.get?.("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (mediaType !== "application/json") {
    return jsonResponse({ error: "Unsupported Content-Type" }, 415);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  if (!isPlainObject(body) || typeof body.action !== "string") {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  if (!validateDagOptions(body.options)) {
    return jsonResponse({ error: "Invalid options payload" }, 400);
  }

  if (body.projectRoot !== undefined && !isValidPathString(body.projectRoot)) {
    return jsonResponse({ error: "Invalid projectRoot" }, 400);
  }

  try {
    const action = body.action;
    if (action === "slice") {
      if (!hasOnlyAllowedKeys(body, SLICE_ALLOWED_KEYS)) {
        return jsonResponse({ error: "Unexpected request fields" }, 400);
      }
      const goalVal = body.goalText ?? body.goal;
      if (goalVal !== undefined && (typeof goalVal !== "string" || goalVal.length > 16384 || goalVal.includes("\0"))) {
        return jsonResponse({ error: "Invalid goalText" }, 400);
      }
      const dirsVal = body.availableDirs ?? body.dirs;
      if (
        dirsVal !== undefined &&
        (!Array.isArray(dirsVal) ||
          dirsVal.length > 500 ||
          dirsVal.some((d) => !isValidPathString(d)))
      ) {
        return jsonResponse({ error: "Invalid availableDirs" }, 400);
      }
      const options = extractDagOptions(body);
      const slices = sliceGoalByDirectories(goalVal, dirsVal, options);
      return jsonResponse({ slices }, 200);
    }
    if (action === "plan") {
      if (!hasOnlyAllowedKeys(body, PLAN_ALLOWED_KEYS)) {
        return jsonResponse({ error: "Unexpected request fields" }, 400);
      }
      if (
        !Array.isArray(body.tasks) ||
        body.tasks.length > MAX_PLAN_TASKS ||
        body.tasks.some((task) => !validatePlanTask(task))
      ) {
        return jsonResponse({ error: "Invalid tasks array" }, 400);
      }
      const options = extractDagOptions(body);
      return jsonResponse(buildTaskDag(body.tasks, options), 200);
    }
    return jsonResponse({ error: "Unsupported DAG action" }, 400);
  } catch (err) {
    if (isClientValidationError(err)) {
      return jsonResponse({ error: err.message || "Invalid DAG input" }, 400);
    }
    return jsonResponse({ error: "Failed to process task DAG" }, 500);
  }
}
