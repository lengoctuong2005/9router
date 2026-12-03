import path from "node:path";
import { normalizeAllowedDirs } from "./scopeFence.js";

const LAYER_RANK = Object.freeze({
  schema: 0,
  db: 1,
  core: 2,
  other: 3,
  api: 4,
  ui: 5,
  test: 6,
});

const LAYER_PATTERNS = Object.freeze([
  ["test", /(?:^|\/)(?:tests?|specs?|__tests__|e2e|vitest|jest)(?:\/|$)|\.(?:test|spec)\.[a-z0-9]+$/i],
  ["schema", /\b(?:schema|schemas|migrations?|prisma|drizzle|ddl|sql)\b/i],
  ["db", /\b(?:db|database|repos?|repository|repositories|models?|sqlite|store|storage)\b/i],
  ["api", /\b(?:api|routes?|endpoints?|controllers?|handlers?|sse|graphql|rpc)\b/i],
  ["ui", /\b(?:ui|frontend|client|components?|pages?|views?|dashboard|app)\b/i],
  ["core", /\b(?:core|lib|shared|common|utils?|domain|types|config|services?|open-sse)\b/i],
]);

const LAYER_GOAL_KEYWORDS = Object.freeze({
  schema: /\b(?:schema|migration|migrations|table|column|index|sql|ddl)\b/i,
  db: /\b(?:db|database|sqlite|repo|repository|query|queries|persist|persistence|store)\b/i,
  core: /\b(?:core|lib|shared|util|utils|helper|helpers|service|engine|domain|logic)\b/i,
  api: /\b(?:api|route|routes|endpoint|endpoints|http|rest|handler|sse|webhook)\b/i,
  ui: /\b(?:ui|dashboard|page|pages|component|components|frontend|client|modal|form|view)\b/i,
  test: /\b(?:test|tests|spec|specs|vitest|jest|e2e|unit|integration|verify|coverage)\b/i,
});

function isWithinDir(target, dir) {
  const rel = path.relative(dir, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function toPosix(value) {
  return String(value || "").split(path.sep).join("/");
}

function sanitizeId(raw, fallback) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

export function normalizeSliceDirs(dirs, projectRoot = process.cwd()) {
  if (typeof dirs === "string") {
    return normalizeAllowedDirs([dirs], projectRoot);
  }
  return normalizeAllowedDirs(dirs, projectRoot);
}

export function dirsOverlap(dirsA, dirsB, projectRoot = process.cwd()) {
  const normA = normalizeSliceDirs(dirsA, projectRoot);
  const normB = normalizeSliceDirs(dirsB, projectRoot);
  if (normA.length === 0 || normB.length === 0) return false;

  for (const a of normA) {
    for (const b of normB) {
      if (isWithinDir(a, b) || isWithinDir(b, a)) {
        return true;
      }
    }
  }
  return false;
}

function inferLayer(explicitLayer, text, dirs) {
  if (typeof explicitLayer === "string" && explicitLayer.trim()) {
    const key = explicitLayer.trim().toLowerCase();
    if (Object.hasOwn(LAYER_RANK, key)) return key;
  }

  const dirSample = (Array.isArray(dirs) ? dirs : []).map(toPosix).join(" ");
  const textSample = String(text || "");

  for (const [layer, pattern] of LAYER_PATTERNS) {
    if (pattern.test(dirSample)) return layer;
  }
  for (const [layer, pattern] of LAYER_PATTERNS) {
    if (pattern.test(textSample)) return layer;
  }
  return "other";
}

function splitGoalClauses(goalText) {
  return String(goalText || "")
    .split(/[;\n]+|(?:\.\s+)|(?:,\s+(?:and|then)\s+)/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function scoreDirMatch(goalText, clauses, relDir, layer) {
  const lowerGoal = goalText.toLowerCase();
  const normalizedRel = toPosix(relDir).replace(/^\.\/+/, "");
  const segments = normalizedRel.split("/").filter(Boolean);
  const tailTwo = segments.slice(-2).join("/");
  const baseName = segments[segments.length - 1] || "";

  let matched = false;
  let bestClause = "";

  const candidates = [normalizedRel, tailTwo, baseName].filter((v) => v && v !== ".");
  for (const candidate of candidates) {
    const re = new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(candidate.toLowerCase())}(?:$|[^a-z0-9_-])`);
    if (re.test(lowerGoal)) {
      matched = true;
      const clause = clauses.find((c) => re.test(c.toLowerCase()));
      if (clause) bestClause = clause;
      break;
    }
  }

  if (!matched && layer !== "other") {
    const kw = LAYER_GOAL_KEYWORDS[layer];
    if (kw && kw.test(goalText)) {
      matched = true;
      const clause = clauses.find((c) => kw.test(c));
      if (clause) bestClause = clause;
    }
  }

  return { matched, bestClause };
}

export function sliceGoalByDirectories(goalText, availableDirs, options = {}) {
  const projectRoot = options?.projectRoot || process.cwd();
  const normalizedDirs = normalizeSliceDirs(availableDirs, projectRoot);
  if (normalizedDirs.length === 0) return [];

  const goal = typeof goalText === "string" ? goalText.trim() : "";
  const clauses = splitGoalClauses(goal);
  const rootDirs = normalizeSliceDirs(["."], projectRoot);
  const baseRoot = rootDirs[0] || path.resolve(projectRoot);

  const analyzed = normalizedDirs.map((dir, index) => {
    const rel = toPosix(path.relative(baseRoot, dir)) || ".";
    const layer = inferLayer(null, "", [rel]);
    const match = goal ? scoreDirMatch(goal, clauses, rel, layer) : { matched: false, bestClause: "" };
    return {
      dir,
      rel,
      layer,
      rank: LAYER_RANK[layer] ?? LAYER_RANK.other,
      matched: match.matched,
      clause: match.bestClause,
      index,
    };
  });

  const anyMatched = analyzed.some((entry) => entry.matched);
  const selected = (anyMatched ? analyzed.filter((entry) => entry.matched) : analyzed)
    .slice()
    .sort((a, b) => a.rank - b.rank || a.index - b.index);

  const usedIds = new Set();
  return selected.map((entry, idx) => {
    const baseId = sanitizeId(entry.rel === "." ? "root" : entry.rel, `slice-${idx + 1}`);
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseId}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);

    const taskGoal = entry.clause || goal || `Update ${entry.rel}`;
    return {
      id,
      title: `${entry.layer}:${entry.rel}`,
      goal: taskGoal,
      layer: entry.layer,
      allowedDirs: [entry.dir],
      relDir: entry.rel,
      dependsOn: [],
    };
  });
}

function createTaskCycleError(cycleIds) {
  const chain = cycleIds.join(" -> ");
  const err = new Error(`Dependency cycle detected: ${chain}`);
  err.code = "ERR_TASK_CYCLE";
  err.cycle = cycleIds;
  return err;
}

function canReach(startId, targetId, adj) {
  const visited = new Set();
  const stack = [startId];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === targetId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    const next = adj.get(current);
    if (!next) continue;
    for (const neighbor of next) {
      if (!visited.has(neighbor)) stack.push(neighbor);
    }
  }
  return false;
}

function findCyclePath(ids, adj) {
  const state = new Map();
  const stack = [];

  function dfs(nodeId) {
    state.set(nodeId, 1);
    stack.push(nodeId);
    const neighbors = adj.get(nodeId) || [];
    for (const nextId of neighbors) {
      const nextState = state.get(nextId) || 0;
      if (nextState === 1) {
        const startIdx = stack.indexOf(nextId);
        return [...stack.slice(startIdx), nextId];
      }
      if (nextState === 0) {
        const found = dfs(nextId);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(nodeId, 2);
    return null;
  }

  for (const id of ids) {
    if ((state.get(id) || 0) === 0) {
      const cycle = dfs(id);
      if (cycle) return cycle;
    }
  }
  return [];
}

function resolveRoutingHint(node, options) {
  const strongestCombo = options.strongestCombo || "strongest";
  const fastCombo = options.fastCombo || options.cheapCombo || "fast-cheap";
  const windowCombo = options.windowCombo || options.fiveHourCombo || "5h-window";
  const balancedCombo = options.balancedCombo || options.defaultCombo || "balanced";

  if (node.onCriticalPath) {
    return {
      tier: "strongest",
      combo: strongestCombo,
      warmCache: true,
      reason: "critical_path",
    };
  }

  if (node.isLeaf) {
    const useWindow = options.preferWindowCombo === true || node.preferWindowCombo === true;
    return {
      tier: useWindow ? "5h-window" : "fast-cheap",
      combo: useWindow ? windowCombo : fastCombo,
      fallbackCombo: useWindow ? fastCombo : windowCombo,
      warmCache: false,
      reason: "non_critical_parallel_leaf",
    };
  }

  return {
    tier: "balanced",
    combo: balancedCombo,
    warmCache: false,
    reason: "non_critical_branch",
  };
}

export function buildTaskDag(tasks, options = {}) {
  if (!Array.isArray(tasks)) {
    throw new TypeError("tasks must be an array");
  }
  if (tasks.length === 0) {
    return {
      tasks: [],
      tasksById: {},
      edges: [],
      implicitDependencies: [],
      waves: [],
      criticalPathIds: [],
      slackById: {},
      makespan: 0,
    };
  }

  const projectRoot = options?.projectRoot || process.cwd();
  const seenIds = new Set();
  const nodes = tasks.map((rawTask, index) => {
    if (!rawTask || typeof rawTask !== "object" || Array.isArray(rawTask)) {
      throw new TypeError(`Task at index ${index} must be an object`);
    }
    const id = rawTask.id === undefined ? `task-${index + 1}` : String(rawTask.id).trim();
    if (!id) {
      throw new Error(`Task at index ${index} has an empty id`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate task id: ${id}`);
    }
    seenIds.add(id);

    const rawDirs = rawTask.allowedDirs ?? rawTask.dirs ?? [];
    const allowedDirs = normalizeSliceDirs(rawDirs, projectRoot);
    const explicitDependsOn = Array.isArray(rawTask.dependsOn)
      ? [...new Set(rawTask.dependsOn.map((d) => String(d).trim()).filter(Boolean))]
      : [];

    const text = [rawTask.title, rawTask.name, rawTask.goal, rawTask.description]
      .filter((v) => typeof v === "string" && v.trim())
      .join(" ");
    const layer = inferLayer(rawTask.layer ?? rawTask.role ?? rawTask.type, text, allowedDirs);
    const rank = LAYER_RANK[layer] ?? LAYER_RANK.other;

    const rawDuration = rawTask.duration ?? rawTask.weight ?? rawTask.estimate ?? 1;
    const duration = Number.isFinite(Number(rawDuration)) && Number(rawDuration) > 0
      ? Number(rawDuration)
      : 1;

    return {
      ...rawTask,
      id,
      index,
      layer,
      rank,
      duration,
      allowedDirs,
      explicitDependsOn,
      implicitDependsOn: [],
      dependsOn: [...explicitDependsOn],
      dependents: [],
    };
  });

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const adj = new Map(nodes.map((n) => [n.id, new Set()]));
  const preds = new Map(nodes.map((n) => [n.id, new Set()]));
  const edges = [];

  for (const node of nodes) {
    for (const depId of node.explicitDependsOn) {
      if (!nodeMap.has(depId)) {
        const err = new Error(`Task "${node.id}" depends on unknown task "${depId}"`);
        err.code = "ERR_UNKNOWN_DEPENDENCY";
        throw err;
      }
      if (depId === node.id) {
        throw createTaskCycleError([node.id, node.id]);
      }
      if (!adj.get(depId).has(node.id)) {
        adj.get(depId).add(node.id);
        preds.get(node.id).add(depId);
        edges.push({ from: depId, to: node.id, kind: "explicit" });
      }
    }
  }

  const initialCycle = findCyclePath(nodes.map((n) => n.id), adj);
  if (initialCycle.length > 0) {
    throw createTaskCycleError(initialCycle);
  }

  const implicitDependencies = [];
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const a = nodes[i];
      const b = nodes[j];
      if (!dirsOverlap(a.allowedDirs, b.allowedDirs, projectRoot)) continue;
      if (canReach(a.id, b.id, adj) || canReach(b.id, a.id, adj)) continue;

      let from = a;
      let to = b;
      if (b.rank < a.rank) {
        from = b;
        to = a;
      }

      adj.get(from.id).add(to.id);
      preds.get(to.id).add(from.id);
      to.implicitDependsOn.push(from.id);
      to.dependsOn.push(from.id);
      edges.push({ from: from.id, to: to.id, kind: "implicit" });
      implicitDependencies.push({
        from: from.id,
        to: to.id,
        reason: "overlapping_dirs",
      });
    }
  }

  const inDegree = new Map();
  for (const node of nodes) {
    inDegree.set(node.id, preds.get(node.id).size);
    node.dependents = [...adj.get(node.id)];
  }

  const waves = [];
  const topoOrder = [];
  let currentWave = nodes
    .filter((n) => inDegree.get(n.id) === 0)
    .map((n) => n.id);

  while (currentWave.length > 0) {
    waves.push(currentWave);
    const nextWave = [];
    for (const id of currentWave) {
      topoOrder.push(id);
      const node = nodeMap.get(id);
      node.wave = waves.length - 1;
      for (const nextId of adj.get(id)) {
        const nextDeg = inDegree.get(nextId) - 1;
        inDegree.set(nextId, nextDeg);
        if (nextDeg === 0) {
          nextWave.push(nextId);
        }
      }
    }
    nextWave.sort((a, b) => nodeMap.get(a).index - nodeMap.get(b).index);
    currentWave = nextWave;
  }

  if (topoOrder.length !== nodes.length) {
    const cycle = findCyclePath(nodes.map((n) => n.id), adj);
    throw createTaskCycleError(cycle.length > 0 ? cycle : nodes.map((n) => n.id));
  }

  for (const id of topoOrder) {
    const node = nodeMap.get(id);
    const predIds = [...preds.get(id)];
    const es = predIds.length === 0
      ? 0
      : Math.max(...predIds.map((pid) => nodeMap.get(pid).earliestFinish));
    node.earliestStart = es;
    node.earliestFinish = es + node.duration;
  }

  const makespan = nodes.reduce((max, n) => Math.max(max, n.earliestFinish), 0);

  for (let i = topoOrder.length - 1; i >= 0; i -= 1) {
    const id = topoOrder[i];
    const node = nodeMap.get(id);
    const succIds = [...adj.get(id)];
    const lf = succIds.length === 0
      ? makespan
      : Math.min(...succIds.map((sid) => nodeMap.get(sid).latestStart));
    node.latestFinish = lf;
    node.latestStart = lf - node.duration;
    const rawSlack = node.latestStart - node.earliestStart;
    node.slack = Math.abs(rawSlack) < 1e-9 ? 0 : rawSlack;
    node.onCriticalPath = node.slack === 0;
    node.isLeaf = succIds.length === 0;
  }

  const criticalPathIds = [];
  const slackById = {};
  const tasksById = {};
  const orderedTasks = [];

  for (const id of topoOrder) {
    const node = nodeMap.get(id);
    slackById[id] = node.slack;
    if (node.onCriticalPath) {
      criticalPathIds.push(id);
    }
    node.routingHint = resolveRoutingHint(node, options);
    tasksById[id] = node;
    orderedTasks.push(node);
  }

  return {
    tasks: orderedTasks,
    tasksById,
    edges,
    implicitDependencies,
    waves,
    criticalPathIds,
    slackById,
    makespan,
  };
}
