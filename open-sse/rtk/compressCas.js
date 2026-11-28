const DEFAULT_MAX_ENTRIES = 2048;

let nodeCrypto = null;
try {
  nodeCrypto = globalThis.process?.getBuiltinModule?.("crypto") || null;
} catch {
  nodeCrypto = null;
}

if (!nodeCrypto) {
  import("node:crypto")
    .then((mod) => {
      nodeCrypto = mod;
    })
    .catch(() => {});
}

const casStore = new Map();
let casHits = 0;
let casMisses = 0;
let casEvictions = 0;

function fallbackHash(input) {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function hashCompressionKey(...parts) {
  const serialized = parts
    .map((part) => (typeof part === "string" ? part : JSON.stringify(part ?? "")))
    .join("\0");
  if (nodeCrypto?.createHash) {
    return nodeCrypto.createHash("sha256").update(serialized).digest("hex");
  }
  return fallbackHash(serialized);
}

export function getCachedCompression(key) {
  if (!key || !casStore.has(key)) {
    casMisses += 1;
    return undefined;
  }
  const value = casStore.get(key);
  casStore.delete(key);
  casStore.set(key, value);
  casHits += 1;
  return value;
}

export function setCachedCompression(key, value, { maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  if (!key || value === undefined) return false;
  const limit = Number.isFinite(maxEntries) && maxEntries >= 0 ? Math.floor(maxEntries) : DEFAULT_MAX_ENTRIES;
  if (limit === 0) return false;

  if (casStore.has(key)) {
    casStore.delete(key);
  }
  while (casStore.size >= limit) {
    const oldestKey = casStore.keys().next().value;
    if (oldestKey === undefined) break;
    casStore.delete(oldestKey);
    casEvictions += 1;
  }
  casStore.set(key, value);
  return true;
}

export function clearCompressionCas() {
  casStore.clear();
  casHits = 0;
  casMisses = 0;
  casEvictions = 0;
}

export function getCompressionCasStats() {
  return {
    size: casStore.size,
    maxEntries: DEFAULT_MAX_ENTRIES,
    hits: casHits,
    misses: casMisses,
    evictions: casEvictions,
  };
}
