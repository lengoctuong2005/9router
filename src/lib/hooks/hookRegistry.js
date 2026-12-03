import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseYAML } from "confbox";
import { resolveHarnessPaths } from "@/lib/paths/harnessPaths";

let writeQueue = Promise.resolve();
const HOOKS_CACHE_TTL_MS = 5000;
const hooksCache = new Map();

function getHooksCacheKey(paths) {
  return `${getBaseHome()}|${paths.hermesHooksDir}`;
}

function enqueueWrite(task) {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => {});
  return next;
}

function getBaseHome() {
  return process.env.NATIVE_HOOKS_HOME?.trim() || os.homedir();
}

function getTargetPaths() {
  const baseHome = getBaseHome();
  const { hermesRoot } = resolveHarnessPaths({
    ...process.env,
    NATIVE_CONTROL_HOME: baseHome,
  });
  return {
    claude: path.join(baseHome, ".claude", "settings.json"),
    antigravity: path.join(baseHome, ".gemini", "config", "hooks.json"),
    gemini: path.join(baseHome, ".gemini", "settings.json"),
    disabledStore: path.join(baseHome, ".9router", "disabled-hooks.json"),
    hermesConfig: path.join(hermesRoot, "config.yaml"),
    hermesHooksDir: path.join(hermesRoot, "hooks"),
  };
}

export function computeHookId(source, profile, event, matcher, command) {
  return crypto
    .createHash("sha256")
    .update(`${source}|${profile || ""}|${event}|${matcher || ""}|${command}`)
    .digest("hex")
    .slice(0, 16);
}

function readJsonFileSafe(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const raw = fs.readFileSync(filePath, "utf8");
    const data = JSON.parse(raw);
    return { exists: true, mode: stat.mode & 0o777, data };
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { exists: false, mode: null, data: null };
    }
    throw err;
  }
}

function readYamlFileSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^﻿/, "");
    const data = parseYAML(raw);
    return { exists: true, data };
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { exists: false, data: null };
    }
    return { exists: true, data: null };
  }
}

function writeJsonAtomic(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode });
  fs.chmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, filePath);
  hooksCache.clear();
}

function extractScriptPath(command) {
  const match = command.match(/(?:^|[\s'"])((?:\/|~\/|\$HOME\/)[^\s'"]+\.(?:py|sh))(?=$|[\s'"])/);
  if (!match) return null;
  const raw = match[1];
  if (raw.startsWith("~/")) return path.join(getBaseHome(), raw.slice(2));
  if (raw.startsWith("$HOME/")) return path.join(getBaseHome(), raw.slice(6));
  return raw;
}

function deriveLabel(command) {
  const orcaMatch = command.match(/orca\/agent-hooks\/([^\s'"]+)/);
  if (orcaMatch) return `orca/${orcaMatch[1]}`;
  const scriptPath = extractScriptPath(command);
  if (scriptPath) return path.posix.basename(scriptPath);
  return command.trim().slice(0, 40);
}

function sanitizeCommandPreview(command) {
  return command
    .replace(/sk-[A-Za-z0-9_-]+/g, "sk-[REDACTED]")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b(token|secret|password|api_key)=([^\s'"]+)/gi, "$1=[REDACTED]")
    .slice(0, 180);
}

function classifyCategory(command) {
  if (/guard|safety|security|secret/i.test(command)) return "security";
  if (/orca/i.test(command)) return "orca";
  if (/compact|primer|memory|graph_rag/i.test(command)) return "memory";
  return "automation";
}

function buildHookRecord({ source, profile, event, matcher, entry, enabled, dryRun = false }) {
  const command = typeof entry?.command === "string" ? entry.command : "";
  const id = computeHookId(source, profile, event, matcher, command);
  const groupKey = (source === "antigravity" || source === "hermes") && profile
    ? `${source}:${profile}`
    : source;
  const timeout = typeof entry?.timeout === "number" && Number.isFinite(entry.timeout)
    ? entry.timeout
    : null;
  const scriptPath = extractScriptPath(command);
  const scriptExists = scriptPath ? fs.existsSync(scriptPath) : null;

  const record = {
    id,
    source,
    profile: profile || "",
    groupKey,
    event,
    matcher: matcher || "",
    label: deriveLabel(command),
    commandPreview: sanitizeCommandPreview(command),
    timeout,
    enabled,
    dryRun: Boolean(dryRun),
    category: classifyCategory(command),
    scriptExists,
    toggleable: source !== "hermes",
  };

  if (source === "hermes") {
    record.failClosed = Boolean(entry?.fail_closed);
  }

  return record;
}

function collectEventEntries(source, profile, event, eventList, out) {
  if (!Array.isArray(eventList)) return;
  for (let i = 0; i < eventList.length; i += 1) {
    const item = eventList[i];
    if (!item || typeof item !== "object") continue;
    if (Array.isArray(item.hooks)) {
      const matcher = typeof item.matcher === "string" ? item.matcher : "";
      for (let j = 0; j < item.hooks.length; j += 1) {
        const sub = item.hooks[j];
        if (!sub || typeof sub !== "object" || typeof sub.command !== "string") continue;
        out.push({
          source,
          profile,
          event,
          matcher,
          format: "nested",
          groupIndex: i,
          hookIndex: j,
          entry: sub,
        });
      }
    } else if (typeof item.command === "string") {
      const matcher = typeof item.matcher === "string" ? item.matcher : "";
      out.push({
        source,
        profile,
        event,
        matcher,
        format: "flat",
        groupIndex: i,
        hookIndex: -1,
        entry: item,
      });
    }
  }
}

function collectActiveFromData(source, data) {
  const out = [];
  if (!data || typeof data !== "object" || Array.isArray(data)) return out;

  if (source === "antigravity") {
    for (const [profile, eventsObj] of Object.entries(data)) {
      if (!eventsObj || typeof eventsObj !== "object" || Array.isArray(eventsObj)) continue;
      for (const [event, eventList] of Object.entries(eventsObj)) {
        collectEventEntries(source, profile, event, eventList, out);
      }
    }
    return out;
  }

  const hooksObj = data.hooks;
  if (!hooksObj || typeof hooksObj !== "object" || Array.isArray(hooksObj)) return out;
  for (const [event, eventList] of Object.entries(hooksObj)) {
    collectEventEntries(source, "", event, eventList, out);
  }
  return out;
}

function readDisabledStore(disabledStorePath) {
  const res = readJsonFileSafe(disabledStorePath);
  if (!res.exists || !res.data) return [];
  if (Array.isArray(res.data)) return res.data;
  if (typeof res.data === "object" && Array.isArray(res.data.hooks)) return res.data.hooks;
  return [];
}

function readDryRunIds(disabledStorePath) {
  const res = readJsonFileSafe(disabledStorePath);
  if (!res.exists || !res.data || typeof res.data !== "object" || Array.isArray(res.data)) return [];
  return Array.isArray(res.data.dryRunIds)
    ? res.data.dryRunIds.filter((id) => typeof id === "string" && id.trim().length > 0)
    : [];
}

function sortHooks(hooks) {
  return hooks.sort((a, b) => {
    if (a.groupKey !== b.groupKey) return a.groupKey < b.groupKey ? -1 : 1;
    if (a.event !== b.event) return a.event < b.event ? -1 : 1;
    if (a.label !== b.label) return a.label < b.label ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  });
}

function computeSummary(hooks) {
  let enabled = 0;
  let disabled = 0;
  let securityEnabled = 0;
  let missingTimeout = 0;
  let missingScript = 0;
  let dryRun = 0;

  for (const h of hooks) {
    if (h.enabled) {
      enabled += 1;
      if (h.category === "security") securityEnabled += 1;
    } else {
      disabled += 1;
    }
    if (h.dryRun) dryRun += 1;
    if (h.timeout === null) missingTimeout += 1;
    if (h.scriptExists === false) missingScript += 1;
  }

  return {
    total: hooks.length,
    enabled,
    disabled,
    securityEnabled,
    missingTimeout,
    missingScript,
    dryRun,
  };
}

function collectHermesHooks(paths) {
  const records = [];

  const configRes = readYamlFileSafe(paths.hermesConfig);
  const shellHooks = configRes.data?.hooks;
  if (shellHooks && typeof shellHooks === "object" && !Array.isArray(shellHooks)) {
    for (const [event, eventList] of Object.entries(shellHooks)) {
      if (!Array.isArray(eventList)) continue;
      for (const item of eventList) {
        if (!item || typeof item !== "object" || typeof item.command !== "string") continue;
        const matcher = typeof item.matcher === "string" ? item.matcher : "";
        records.push(
          buildHookRecord({
            source: "hermes",
            profile: "shell",
            event,
            matcher,
            entry: item,
            enabled: true,
          })
        );
      }
    }
  }

  let dirents = [];
  try {
    dirents = fs.readdirSync(paths.hermesHooksDir, { withFileTypes: true });
  } catch {
    dirents = [];
  }

  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    const hookDir = path.join(paths.hermesHooksDir, dirent.name);
    const manifestPath = path.join(hookDir, "HOOK.yaml");
    const handlerPath = path.join(hookDir, "handler.py");
    const manifestRes = readYamlFileSafe(manifestPath);
    const manifest = manifestRes.data;
    if (!manifestRes.exists || !manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      continue;
    }

    const rawEvents = Array.isArray(manifest.events)
      ? manifest.events
      : typeof manifest.events === "string"
        ? [manifest.events]
        : [];
    const events = rawEvents.filter((e) => typeof e === "string" && e.trim().length > 0);
    if (events.length === 0) continue;

    const hookName = typeof manifest.name === "string" && manifest.name.trim()
      ? manifest.name.trim()
      : dirent.name;
    const description = typeof manifest.description === "string" ? manifest.description : "";
    const timeout = typeof manifest.timeout === "number" && Number.isFinite(manifest.timeout)
      ? manifest.timeout
      : null;
    const scriptExists = fs.existsSync(handlerPath);

    for (const event of events) {
      records.push({
        id: computeHookId("hermes", "gateway", event, "", handlerPath),
        source: "hermes",
        profile: "gateway",
        groupKey: "hermes:gateway",
        event,
        matcher: "",
        label: hookName,
        commandPreview: sanitizeCommandPreview(description || handlerPath),
        timeout,
        enabled: true,
        category: classifyCategory(`${hookName} ${description}`),
        scriptExists,
        toggleable: false,
        failClosed: Boolean(manifest.fail_closed),
      });
    }
  }

  return records;
}

export function listAllHooks() {
  const paths = getTargetPaths();
  const cacheKey = getHooksCacheKey(paths);
  const now = Date.now();
  const cached = hooksCache.get(cacheKey);
  if (cached && now - cached.ts < HOOKS_CACHE_TTL_MS) {
    return cached.value;
  }

  const byId = new Map();

  for (const source of ["claude", "antigravity", "gemini"]) {
    const fileRes = readJsonFileSafe(paths[source]);
    if (!fileRes.exists || !fileRes.data) continue;
    const activeEntries = collectActiveFromData(source, fileRes.data);
    for (const item of activeEntries) {
      const record = buildHookRecord({
        source: item.source,
        profile: item.profile,
        event: item.event,
        matcher: item.matcher,
        entry: item.entry,
        enabled: true,
      });
      if (!byId.has(record.id)) {
        byId.set(record.id, record);
      }
    }
  }

  for (const record of collectHermesHooks(paths)) {
    if (!byId.has(record.id)) {
      byId.set(record.id, record);
    }
  }

  const disabledEntries = readDisabledStore(paths.disabledStore);
  for (const item of disabledEntries) {
    if (!item || typeof item !== "object" || !item.entry || typeof item.entry.command !== "string") {
      continue;
    }
    const record = buildHookRecord({
      source: item.source,
      profile: item.profile || "",
      event: item.event,
      matcher: item.matcher || "",
      entry: item.entry,
      enabled: false,
    });
    if (!byId.has(record.id)) {
      byId.set(record.id, record);
    }
  }

  const dryRunSet = new Set(readDryRunIds(paths.disabledStore));
  const hooks = sortHooks(
    Array.from(byId.values()).map((h) => ({ ...h, dryRun: h.toggleable !== false && dryRunSet.has(h.id) }))
  );
  const result = { hooks, summary: computeSummary(hooks) };
  hooksCache.set(cacheKey, { ts: now, value: result });
  return result;
}

function removeEntryFromData(source, data, target) {
  let eventMap;
  if (source === "antigravity") {
    eventMap = data[target.profile];
  } else {
    eventMap = data.hooks;
  }
  if (!eventMap || typeof eventMap !== "object") return false;
  const eventList = eventMap[target.event];
  if (!Array.isArray(eventList)) return false;

  if (target.format === "nested") {
    const group = eventList[target.groupIndex];
    if (!group || !Array.isArray(group.hooks)) return false;
    group.hooks.splice(target.hookIndex, 1);
    if (group.hooks.length === 0) {
      eventList.splice(target.groupIndex, 1);
    }
  } else {
    eventList.splice(target.groupIndex, 1);
  }

  if (eventList.length === 0) {
    delete eventMap[target.event];
  }
  return true;
}

function restoreEntryIntoData(source, data, stored) {
  let eventMap;
  if (source === "antigravity") {
    const prof = stored.profile || "default";
    if (!data[prof] || typeof data[prof] !== "object" || Array.isArray(data[prof])) {
      data[prof] = {};
    }
    eventMap = data[prof];
  } else {
    if (!data.hooks || typeof data.hooks !== "object" || Array.isArray(data.hooks)) {
      data.hooks = {};
    }
    eventMap = data.hooks;
  }

  if (!Array.isArray(eventMap[stored.event])) {
    eventMap[stored.event] = [];
  }
  const eventList = eventMap[stored.event];

  const existing = [];
  collectEventEntries(source, stored.profile || "", stored.event, eventList, existing);
  const alreadyPresent = existing.some(
    (item) =>
      computeHookId(
        item.source,
        item.profile,
        item.event,
        item.matcher,
        item.entry.command
      ) === stored.id
  );
  if (alreadyPresent) return false;

  const entryClone = structuredClone(stored.entry);
  if (stored.format === "nested") {
    const targetMatcher = stored.matcher || "";
    const group = eventList.find(
      (g) =>
        g &&
        typeof g === "object" &&
        Array.isArray(g.hooks) &&
        (typeof g.matcher === "string" ? g.matcher : "") === targetMatcher
    );
    if (group) {
      group.hooks.push(entryClone);
    } else {
      const newGroup = targetMatcher
        ? { matcher: targetMatcher, hooks: [entryClone] }
        : { hooks: [entryClone] };
      eventList.push(newGroup);
    }
  } else {
    eventList.push(entryClone);
  }
  return true;
}

export function setHooksEnabled(ids, enabled) {
  return enqueueWrite(() => {
    const paths = getTargetPaths();
    const targetStates = {};
    const dirtyTargets = new Set();

    for (const source of ["claude", "antigravity", "gemini"]) {
      const res = readJsonFileSafe(paths[source]);
      targetStates[source] = {
        exists: res.exists,
        mode: res.mode ?? 0o644,
        data: res.data && typeof res.data === "object" && !Array.isArray(res.data) ? res.data : {},
      };
    }

    let disabledList = readDisabledStore(paths.disabledStore).filter(
      (item) => item && typeof item === "object" && typeof item.id === "string"
    );
    let disabledDirty = false;

    const uniqueIds = [];
    const seen = new Set();
    for (const id of ids) {
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }

    const updated = [];
    const notFound = [];

    for (const id of uniqueIds) {
      if (enabled === false) {
        let foundActive = null;
        for (const source of ["claude", "antigravity", "gemini"]) {
          const active = collectActiveFromData(source, targetStates[source].data);
          for (const item of active) {
            const itemId = computeHookId(
              item.source,
              item.profile,
              item.event,
              item.matcher,
              item.entry.command
            );
            if (itemId === id) {
              foundActive = item;
              break;
            }
          }
          if (foundActive) break;
        }

        if (foundActive) {
          const entryClone = structuredClone(foundActive.entry);
          removeEntryFromData(foundActive.source, targetStates[foundActive.source].data, foundActive);
          dirtyTargets.add(foundActive.source);

          if (!disabledList.some((d) => d.id === id)) {
            disabledList.push({
              id,
              source: foundActive.source,
              profile: foundActive.profile,
              event: foundActive.event,
              matcher: foundActive.matcher,
              format: foundActive.format,
              entry: entryClone,
              disabledAt: new Date().toISOString(),
            });
            disabledDirty = true;
          }

          updated.push(
            buildHookRecord({
              source: foundActive.source,
              profile: foundActive.profile,
              event: foundActive.event,
              matcher: foundActive.matcher,
              entry: entryClone,
              enabled: false,
            })
          );
          continue;
        }

        const alreadyDisabled = disabledList.find((d) => d.id === id);
        if (alreadyDisabled && alreadyDisabled.entry) {
          updated.push(
            buildHookRecord({
              source: alreadyDisabled.source,
              profile: alreadyDisabled.profile || "",
              event: alreadyDisabled.event,
              matcher: alreadyDisabled.matcher || "",
              entry: alreadyDisabled.entry,
              enabled: false,
            })
          );
        } else {
          notFound.push(id);
        }
      } else {
        const storedIdx = disabledList.findIndex((d) => d.id === id);
        if (storedIdx !== -1) {
          const stored = disabledList[storedIdx];
          if (targetStates[stored.source]) {
            const changed = restoreEntryIntoData(stored.source, targetStates[stored.source].data, stored);
            if (changed) {
              dirtyTargets.add(stored.source);
            }
            disabledList.splice(storedIdx, 1);
            disabledDirty = true;
            updated.push(
              buildHookRecord({
                source: stored.source,
                profile: stored.profile || "",
                event: stored.event,
                matcher: stored.matcher || "",
                entry: stored.entry,
                enabled: true,
              })
            );
            continue;
          }
        }

        let foundActive = null;
        for (const source of ["claude", "antigravity", "gemini"]) {
          const active = collectActiveFromData(source, targetStates[source].data);
          for (const item of active) {
            const itemId = computeHookId(
              item.source,
              item.profile,
              item.event,
              item.matcher,
              item.entry.command
            );
            if (itemId === id) {
              foundActive = item;
              break;
            }
          }
          if (foundActive) break;
        }

        if (foundActive) {
          updated.push(
            buildHookRecord({
              source: foundActive.source,
              profile: foundActive.profile,
              event: foundActive.event,
              matcher: foundActive.matcher,
              entry: foundActive.entry,
              enabled: true,
            })
          );
        } else {
          notFound.push(id);
        }
      }
    }

    for (const source of dirtyTargets) {
      writeJsonAtomic(paths[source], targetStates[source].data, targetStates[source].mode);
    }
    if (disabledDirty) {
      const existingDryRunIds = readDryRunIds(paths.disabledStore);
      writeJsonAtomic(paths.disabledStore, { version: 1, hooks: disabledList, dryRunIds: existingDryRunIds }, 0o600);
    }
    hooksCache.delete(getHooksCacheKey(paths));

    return { updated, notFound };
  });
}

export function setHooksDryRun(ids, dryRun) {
  return enqueueWrite(() => {
    const paths = getTargetPaths();
    const disabledList = readDisabledStore(paths.disabledStore).filter(
      (item) => item && typeof item === "object" && typeof item.id === "string"
    );
    const dryRunSet = new Set(readDryRunIds(paths.disabledStore));
    const currentHooks = listAllHooks().hooks;
    const hookMap = new Map(currentHooks.map((h) => [h.id, h]));

    const updated = [];
    const notFound = [];
    for (const id of ids) {
      const hook = hookMap.get(id);
      if (!hook || hook.toggleable === false) {
        notFound.push(id);
        continue;
      }
      if (dryRun) {
        dryRunSet.add(id);
      } else {
        dryRunSet.delete(id);
      }
      updated.push({ ...hook, dryRun: Boolean(dryRun) });
    }

    if (updated.length > 0) {
      writeJsonAtomic(
        paths.disabledStore,
        { version: 1, hooks: disabledList, dryRunIds: [...dryRunSet].sort() },
        0o600
      );
      hooksCache.delete(getHooksCacheKey(paths));
    }

    return { updated, notFound };
  });
}

export async function getRecentHookAuditEvents(limit = 20) {
  try {
    const { listAudit } = await import("@/lib/agents/agentBoard.js");
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 20));
    const rows = await listAudit({ limit: safeLimit });
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}
