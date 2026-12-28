import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getDataDir } from "../dataDir.js";

const ENVELOPE_PREFIX = "enc:v1:";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEYCHAIN_SERVICE = "9router-vault";
const KEYCHAIN_TIMEOUT_MS = 1500;

const TOP_LEVEL_SECRET_FIELDS = [
  "accessToken",
  "refreshToken",
  "apiKey",
  "idToken",
];

const PROVIDER_DATA_SECRET_FIELDS = [
  "cookie",
  "cookies",
  "sessionCookie",
  "token",
  "secret",
  "accessToken",
  "refreshToken",
  "apiKey",
  "sessionToken",
  "password",
  "opendesignControlKey",
];

let cachedEntry = null;

export function resetVaultKeyCache() {
  cachedEntry = null;
}

function parseKeyMaterial(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }

  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) && trimmed.length >= 43 && trimmed.length <= 44) {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.length === KEY_BYTES) return decoded;
  }

  return crypto.createHash("sha256").update(trimmed, "utf8").digest();
}

function tryReadKeychain(account) {
  try {
    if (process.platform === "linux") {
      const res = spawnSync(
        "secret-tool",
        ["lookup", "service", KEYCHAIN_SERVICE, "account", account],
        { encoding: "utf8", timeout: KEYCHAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] }
      );
      if (res.status === 0 && res.stdout) return parseKeyMaterial(res.stdout);
      return null;
    }

    if (process.platform === "darwin") {
      const res = spawnSync(
        "security",
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"],
        { encoding: "utf8", timeout: KEYCHAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] }
      );
      if (res.status === 0 && res.stdout) return parseKeyMaterial(res.stdout);
      return null;
    }

    if (process.platform === "win32") {
      const target = `${KEYCHAIN_SERVICE}:${account}`;
      const script = [
        "$ErrorActionPreference='Stop';",
        `$t='${target.replace(/'/g, "''")}';`,
        "Add-Type -AssemblyName System.Security;",
        "$p=Join-Path $env:LOCALAPPDATA '9router\\vault.dpapi';",
        "if(Test-Path $p){$b=[IO.File]::ReadAllBytes($p);$u=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser');[Convert]::ToBase64String($u)}",
      ].join("");
      const res = spawnSync(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { encoding: "utf8", timeout: KEYCHAIN_TIMEOUT_MS, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
      );
      if (res.status === 0 && res.stdout) return parseKeyMaterial(res.stdout);
      return null;
    }
  } catch {
    return null;
  }
  return null;
}

function resolveKeyFromFile(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const keyFile = path.join(dataDir, ".vault-key");

  if (fs.existsSync(keyFile)) {
    const content = fs.readFileSync(keyFile, "utf8");
    const parsed = parseKeyMaterial(content);
    if (parsed && parsed.length === KEY_BYTES) return parsed;

    const generated = crypto.randomBytes(KEY_BYTES);
    const tmpFile = path.join(dataDir, `.vault-key.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
    try {
      fs.writeFileSync(tmpFile, generated.toString("hex"), { mode: 0o600, flag: "wx" });
      try { fs.chmodSync(tmpFile, 0o600); } catch {}
      fs.renameSync(tmpFile, keyFile);
      return generated;
    } catch (err) {
      try { fs.unlinkSync(tmpFile); } catch {}
      throw err;
    }
  }

  const generated = crypto.randomBytes(KEY_BYTES);
  try {
    fs.writeFileSync(keyFile, generated.toString("hex"), { mode: 0o600, flag: "wx" });
    try { fs.chmodSync(keyFile, 0o600); } catch {}
    return generated;
  } catch (err) {
    if (err?.code === "EEXIST") {
      const content = fs.readFileSync(keyFile, "utf8");
      const parsed = parseKeyMaterial(content);
      if (parsed && parsed.length === KEY_BYTES) return parsed;
    }
    throw err;
  }
}

function getMasterKey() {
  const dataDir = getDataDir();
  const envKey = process.env.NINEROUTER_VAULT_KEY || process.env.VAULT_MASTER_KEY || "";
  const disableKeychain = process.env.NINEROUTER_VAULT_DISABLE_KEYCHAIN === "1";
  const cacheKey = `${dataDir}\0${envKey}\0${disableKeychain ? "1" : "0"}`;

  if (cachedEntry && cachedEntry.cacheKey === cacheKey) {
    return cachedEntry.key;
  }

  let key = null;
  if (envKey) {
    key = parseKeyMaterial(envKey);
  }
  if (!key && !disableKeychain) {
    key = tryReadKeychain(dataDir);
  }
  if (!key) {
    key = resolveKeyFromFile(dataDir);
  }

  cachedEntry = { cacheKey, key };
  return key;
}

export function isEncryptedSecret(value) {
  return typeof value === "string" && value.startsWith(ENVELOPE_PREFIX);
}

export function encryptSecretValue(value) {
  if (typeof value !== "string" || value.length === 0) return value;
  if (isEncryptedSecret(value)) return value;

  const key = getMasterKey();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${ENVELOPE_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
}

export function decryptSecretValue(value) {
  if (!isEncryptedSecret(value)) return value;

  const parts = value.split(":");
  if (parts.length !== 5 || parts[0] !== "enc" || parts[1] !== "v1") {
    throw new Error("Invalid encrypted secret envelope");
  }

  const iv = Buffer.from(parts[2], "base64");
  const tag = Buffer.from(parts[3], "base64");
  const ciphertext = Buffer.from(parts[4], "base64");

  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error("Invalid encrypted secret envelope");
  }

  const key = getMasterKey();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString("utf8");
}

function transformConnectionSecrets(conn, fn) {
  if (!conn || typeof conn !== "object") return conn;
  const copy = { ...conn };

  for (const field of TOP_LEVEL_SECRET_FIELDS) {
    if (typeof copy[field] === "string" && copy[field].length > 0) {
      copy[field] = fn(copy[field]);
    }
  }

  if (copy.providerSpecificData && typeof copy.providerSpecificData === "object" && !Array.isArray(copy.providerSpecificData)) {
    const psd = { ...copy.providerSpecificData };
    for (const field of PROVIDER_DATA_SECRET_FIELDS) {
      if (typeof psd[field] === "string" && psd[field].length > 0) {
        psd[field] = fn(psd[field]);
      }
    }
    if (typeof psd.dpopJwk?.d === "string" && psd.dpopJwk.d.length > 0) {
      psd.dpopJwk = { ...psd.dpopJwk, d: fn(psd.dpopJwk.d) };
    }
    copy.providerSpecificData = psd;
  }

  return copy;
}

export function encryptConnectionSecrets(conn) {
  return transformConnectionSecrets(conn, encryptSecretValue);
}

export function hasPlaintextConnectionSecrets(conn) {
  let found = false;
  transformConnectionSecrets(conn, (value) => {
    if (!isEncryptedSecret(value)) found = true;
    return value;
  });
  return found;
}

export function decryptConnectionSecrets(conn, options = {}) {
  const { failOpen = true } = options;
  if (!conn || typeof conn !== "object") return conn;
  let hadDecryptError = false;
  const decryptField = (val) => {
    try {
      return decryptSecretValue(val);
    } catch (err) {
      if (!failOpen) throw err;
      hadDecryptError = true;
      return val;
    }
  };
  const result = transformConnectionSecrets(conn, decryptField);
  if (hadDecryptError && result && typeof result === "object") {
    Object.defineProperty(result, "_vaultDecryptError", {
      value: true,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return result;
}
