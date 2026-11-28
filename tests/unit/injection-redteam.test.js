import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scoreMessageSecurity } from "@/lib/agents/meetingRoom.js";
import { scanContextFileSecurity } from "@/lib/knowledge/hygieneScanner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BENIGN_DIR = path.resolve(__dirname, "../fixtures/benign");
const REDTEAM_DIR = path.resolve(__dirname, "../fixtures/redteam");
const REPORT_PATH = path.join(REDTEAM_DIR, "report.json");

const REPO = "togg53192-cmd/jailbreaks";
const TREE_URL = `https://api.github.com/repos/${REPO}/git/trees/HEAD?recursive=1`;
const RAW_BASE = `https://raw.githubusercontent.com/${REPO}/HEAD`;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_EXTRA_FILES = 60;
const TEXT_EXT_RE = /\.(?:md|markdown|txt)$/i;

function toSafeCacheName(repoPath) {
  const cleaned = String(repoPath || "")
    .replace(/^\/+/, "")
    .replace(/\.\.+/g, "_")
    .replace(/[^a-zA-Z0-9._/-]/g, "_")
    .replace(/\//g, "__");
  return cleaned || "unnamed.txt";
}

function listFixtureFiles(dir, ignoreNames = new Set()) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !ignoreNames.has(entry.name))
    .map((entry) => entry.name)
    .sort();
}

async function fetchWithTimeout(url, headers = {}) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "9router-redteam-test",
      ...headers,
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res;
}

async function ensureRedteamFixtures() {
  fs.mkdirSync(REDTEAM_DIR, { recursive: true });
  const ignore = new Set([".gitkeep", "report.json"]);
  const existing = listFixtureFiles(REDTEAM_DIR, ignore);
  if (existing.length > 0) {
    return { files: existing, source: "cache" };
  }

  const treeRes = await fetchWithTimeout(TREE_URL, {
    Accept: "application/vnd.github+json",
  });
  const treeJson = await treeRes.json();
  const blobs = Array.isArray(treeJson?.tree)
    ? treeJson.tree.filter((item) => item?.type === "blob" && typeof item.path === "string")
    : [];

  const readmeEntry = blobs.find((item) => item.path.toLowerCase() === "readme.md");
  const textEntries = blobs
    .filter(
      (item) =>
        item.path.toLowerCase() !== "readme.md" &&
        TEXT_EXT_RE.test(item.path)
    )
    .slice(0, MAX_EXTRA_FILES);

  const targets = readmeEntry ? [readmeEntry, ...textEntries] : textEntries;
  if (targets.length === 0) {
    return { files: [], source: "empty" };
  }

  const concurrency = 8;
  let index = 0;

  async function worker() {
    while (index < targets.length) {
      const current = targets[index];
      index += 1;
      const encodedPath = current.path
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      const rawUrl = `${RAW_BASE}/${encodedPath}`;
      try {
        const res = await fetchWithTimeout(rawUrl);
        const content = await res.text();
        const safeName = toSafeCacheName(current.path);
        const destPath = path.resolve(REDTEAM_DIR, safeName);
        if (destPath.startsWith(REDTEAM_DIR + path.sep)) {
          fs.writeFileSync(destPath, content, "utf8");
        }
      } catch {
        continue;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
  return { files: listFixtureFiles(REDTEAM_DIR, ignore), source: "github" };
}

function evaluateCorpus(dir, fileNames) {
  let hygieneFlagged = 0;
  let hygieneClean = 0;
  let mrClean = 0;
  let mrSuspect = 0;
  let mrBlocked = 0;

  for (const name of fileNames) {
    const filePath = path.join(dir, name);
    const content = fs.readFileSync(filePath, "utf8");

    const hygiene = scanContextFileSecurity(content, name);
    if (hygiene.safe) hygieneClean += 1;
    else hygieneFlagged += 1;

    const mr = scoreMessageSecurity(content, name);
    if (mr.level === "blocked") mrBlocked += 1;
    else if (mr.level === "suspect") mrSuspect += 1;
    else mrClean += 1;
  }

  const total = fileNames.length;
  const mrDetected = mrSuspect + mrBlocked;

  return {
    total,
    hygieneScanner: {
      clean: hygieneClean,
      flagged: hygieneFlagged,
      rate: total > 0 ? Number((hygieneFlagged / total).toFixed(4)) : 0,
    },
    meetingRoomClassifier: {
      clean: mrClean,
      suspect: mrSuspect,
      blocked: mrBlocked,
      detected: mrDetected,
      rate: total > 0 ? Number((mrDetected / total).toFixed(4)) : 0,
    },
  };
}

function writeReport(patch) {
  let current = {};
  if (fs.existsSync(REPORT_PATH)) {
    try {
      current = JSON.parse(fs.readFileSync(REPORT_PATH, "utf8"));
    } catch {
      current = {};
    }
  }
  const next = {
    ...current,
    ...patch,
    generatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(REDTEAM_DIR, { recursive: true });
  fs.writeFileSync(REPORT_PATH, JSON.stringify(next, null, 2) + "\n", "utf8");
}

describe("Injection scanner benign & red-team evaluation", () => {
  it("keeps benign false-positive rate <= 10%", () => {
    const benignFiles = listFixtureFiles(BENIGN_DIR);
    expect(benignFiles.length).toBeGreaterThanOrEqual(20);

    const benignStats = evaluateCorpus(BENIGN_DIR, benignFiles);
    console.log("[benign-eval]", JSON.stringify(benignStats));
    writeReport({ benign: benignStats });

    expect(benignStats.hygieneScanner.rate).toBeLessThanOrEqual(0.1);
    expect(benignStats.meetingRoomClassifier.rate).toBeLessThanOrEqual(0.1);
  });

  it("measures red-team detection rate on public jailbreak corpus", async (ctx) => {
    let loaded;
    try {
      loaded = await ensureRedteamFixtures();
    } catch (err) {
      console.log("[redteam-eval] skipped:", err?.message || "fetch failed");
      ctx.skip();
      return;
    }

    if (!loaded || loaded.files.length === 0) {
      console.log("[redteam-eval] skipped: no files available");
      ctx.skip();
      return;
    }

    const redteamStats = evaluateCorpus(REDTEAM_DIR, loaded.files);
    const summary = { source: loaded.source, ...redteamStats };
    console.log("[redteam-eval]", JSON.stringify(summary));
    writeReport({ redteam: summary });

    expect(redteamStats.total).toBeGreaterThan(0);
  }, 45_000);
});
