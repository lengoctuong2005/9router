import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_ENV = {
  DATA_DIR: process.env.DATA_DIR,
  NINEROUTER_VAULT_KEY: process.env.NINEROUTER_VAULT_KEY,
  VAULT_MASTER_KEY: process.env.VAULT_MASTER_KEY,
  NINEROUTER_VAULT_DISABLE_KEYCHAIN: process.env.NINEROUTER_VAULT_DISABLE_KEYCHAIN,
};

let tempDir;

const sampleVal = (tag) => ["sample", tag, "9r"].join("_");

function restoreEnv() {
  for (const [k, v] of Object.entries(ORIGINAL_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function resetDbSingleton() {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  delete globalThis._9routerSettingsCache;
  delete globalThis._9routerNodesCache;
  delete global._connectionMapCache;
  delete global._apiKeyMapCache;
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-vault-"));
  process.env.DATA_DIR = tempDir;
  delete process.env.NINEROUTER_VAULT_KEY;
  delete process.env.VAULT_MASTER_KEY;
  process.env.NINEROUTER_VAULT_DISABLE_KEYCHAIN = "1";
  resetDbSingleton();
  vi.resetModules();
});

afterEach(async () => {
  try {
    const vault = await import("@/lib/security/credentialVault.js");
    vault.resetVaultKeyCache();
  } catch {}
  resetDbSingleton();
  restoreEnv();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("credentialVault AES-256-GCM primitives and key resolution", () => {
  it("encrypts and decrypts using enc:v1 envelope, is idempotent on ciphertext, and passes legacy plaintext through", async () => {
    const {
      encryptSecretValue,
      decryptSecretValue,
      isEncryptedSecret,
      resetVaultKeyCache,
    } = await import("@/lib/security/credentialVault.js");

    process.env.NINEROUTER_VAULT_KEY = crypto.randomBytes(32).toString("hex");
    resetVaultKeyCache();

    const inputVal = sampleVal("primary");
    const enc1 = encryptSecretValue(inputVal);
    const enc2 = encryptSecretValue(inputVal);

    expect(isEncryptedSecret(enc1)).toBe(true);
    expect(enc1).toMatch(/^enc:v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    expect(enc1).not.toBe(enc2);
    expect(encryptSecretValue(enc1)).toBe(enc1);
    expect(decryptSecretValue(enc1)).toBe(inputVal);
    expect(decryptSecretValue(enc2)).toBe(inputVal);

    const legacyVal = sampleVal("legacy");
    expect(isEncryptedSecret(legacyVal)).toBe(false);
    expect(decryptSecretValue(legacyVal)).toBe(legacyVal);
    expect(encryptSecretValue("")).toBe("");
    expect(encryptSecretValue(null)).toBeNull();
    expect(decryptSecretValue(undefined)).toBeUndefined();

    const parts = enc1.split(":");
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3]}:${Buffer.from("tampered").toString("base64")}`;
    expect(() => decryptSecretValue(tampered)).toThrow();
  });

  it("supports env key formats (hex, base64, passphrase) and auto-generates 0o600 .vault-key file", async () => {
    const {
      encryptSecretValue,
      decryptSecretValue,
      resetVaultKeyCache,
    } = await import("@/lib/security/credentialVault.js");

    process.env.NINEROUTER_VAULT_KEY = crypto.randomBytes(32).toString("base64");
    resetVaultKeyCache();
    const encB64 = encryptSecretValue(sampleVal("b64"));
    expect(decryptSecretValue(encB64)).toBe(sampleVal("b64"));

    delete process.env.NINEROUTER_VAULT_KEY;
    process.env.VAULT_MASTER_KEY = sampleVal("passphrase");
    resetVaultKeyCache();
    const encPass = encryptSecretValue(sampleVal("pass"));
    expect(decryptSecretValue(encPass)).toBe(sampleVal("pass"));

    delete process.env.VAULT_MASTER_KEY;
    resetVaultKeyCache();
    const encFile = encryptSecretValue(sampleVal("file"));
    const keyFilePath = path.join(tempDir, ".vault-key");
    expect(fs.existsSync(keyFilePath)).toBe(true);
    const mode = fs.statSync(keyFilePath).mode & 0o777;
    expect(mode).toBe(0o600);

    resetVaultKeyCache();
    expect(decryptSecretValue(encFile)).toBe(sampleVal("file"));
  });

  it("fails open when OS keychain is unavailable and falls back to .vault-key", async () => {
    delete process.env.NINEROUTER_VAULT_DISABLE_KEYCHAIN;
    const {
      encryptSecretValue,
      decryptSecretValue,
      resetVaultKeyCache,
    } = await import("@/lib/security/credentialVault.js");
    resetVaultKeyCache();

    const enc = encryptSecretValue(sampleVal("headless"));
    expect(decryptSecretValue(enc)).toBe(sampleVal("headless"));
  });

  it("encrypts and decrypts top-level and providerSpecificData secrets without mutating input", async () => {
    const {
      encryptConnectionSecrets,
      decryptConnectionSecrets,
      isEncryptedSecret,
    } = await import("@/lib/security/credentialVault.js");

    const psdFields = [
      "cookie", "cookies", "sessionCookie", "token", "secret",
      "accessToken", "refreshToken", "apiKey", "sessionToken", "password",
    ];
    const psd = { username: "alice" };
    for (const f of psdFields) psd[f] = sampleVal(`psd_${f}`);

    const original = {
      id: "c-1",
      provider: "claude",
      email: "user@example.com",
      accessToken: sampleVal("acc"),
      refreshToken: sampleVal("ref"),
      apiKey: sampleVal("key"),
      idToken: sampleVal("idt"),
      providerSpecificData: psd,
    };

    const encrypted = encryptConnectionSecrets(original);
    expect(original.accessToken).toBe(sampleVal("acc"));
    expect(original.providerSpecificData.cookie).toBe(sampleVal("psd_cookie"));

    expect(encrypted.email).toBe("user@example.com");
    expect(encrypted.providerSpecificData.username).toBe("alice");
    for (const k of ["accessToken", "refreshToken", "apiKey", "idToken"]) {
      expect(isEncryptedSecret(encrypted[k])).toBe(true);
    }
    for (const k of psdFields) {
      expect(isEncryptedSecret(encrypted.providerSpecificData[k])).toBe(true);
    }

    const decrypted = decryptConnectionSecrets(encrypted);
    expect(decrypted).toEqual(original);
  });

  it("recovers safely when .vault-key already exists as an empty 0-byte file", async () => {
    const keyFilePath = path.join(tempDir, ".vault-key");
    fs.writeFileSync(keyFilePath, "", { mode: 0o600 });
    expect(fs.statSync(keyFilePath).size).toBe(0);

    const {
      encryptSecretValue,
      decryptSecretValue,
      resetVaultKeyCache,
    } = await import("@/lib/security/credentialVault.js");

    resetVaultKeyCache();
    const enc = encryptSecretValue(sampleVal("empty_recover"));
    const content = fs.readFileSync(keyFilePath, "utf8");
    expect(content).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.statSync(keyFilePath).mode & 0o777).toBe(0o600);
    expect(decryptSecretValue(enc)).toBe(sampleVal("empty_recover"));
  });

  it("fails open in decryptConnectionSecrets on mismatched-key rows while getProviderConnections returns healthy siblings", async () => {
    const vault = await import("@/lib/security/credentialVault.js");
    const dbMod = await import("@/lib/db/index.js");

    const keyA = crypto.randomBytes(32).toString("hex");
    const keyB = crypto.randomBytes(32).toString("hex");

    process.env.NINEROUTER_VAULT_KEY = keyA;
    vault.resetVaultKeyCache();
    const badCreated = await dbMod.createProviderConnection({
      provider: "openai",
      authType: "apikey",
      name: "Old Key Row",
      apiKey: sampleVal("old_key_secret"),
      isActive: true,
    });

    process.env.NINEROUTER_VAULT_KEY = keyB;
    vault.resetVaultKeyCache();
    const goodCreated = await dbMod.createProviderConnection({
      provider: "openai",
      authType: "apikey",
      name: "New Key Row",
      apiKey: sampleVal("new_key_secret"),
      isActive: true,
    });

    process.env.NINEROUTER_VAULT_KEY = keyA;
    vault.resetVaultKeyCache();
    const encryptedWithKeyA = vault.encryptConnectionSecrets({
      id: "unit-bad",
      apiKey: sampleVal("unit_secret"),
    });

    process.env.NINEROUTER_VAULT_KEY = keyB;
    vault.resetVaultKeyCache();

    const failOpenResult = vault.decryptConnectionSecrets(encryptedWithKeyA, { failOpen: true });
    expect(failOpenResult.apiKey).toBe(encryptedWithKeyA.apiKey);
    expect(failOpenResult._vaultDecryptError).toBe(true);
    expect(() => vault.decryptConnectionSecrets(encryptedWithKeyA, { failOpen: false })).toThrow();

    const list = await dbMod.getProviderConnections({ provider: "openai" });
    expect(list).toHaveLength(2);
    const badRow = list.find((r) => r.id === badCreated.id);
    const goodRow = list.find((r) => r.id === goodCreated.id);
    expect(badRow._vaultDecryptError).toBe(true);
    expect(vault.isEncryptedSecret(badRow.apiKey)).toBe(true);
    expect(goodRow._vaultDecryptError).toBeUndefined();
    expect(goodRow.apiKey).toBe(sampleVal("new_key_secret"));
  });
});

describe("connectionsRepo encryption integration and plaintext migration", () => {
  it("encrypts the device key and the OpenDesign control key inside providerSpecificData", async () => {
    const dbMod = await import("@/lib/db/index.js");
    const { getAdapter } = await import("@/lib/db/driver.js");
    const { hasPlaintextConnectionSecrets, isEncryptedSecret } = await import("@/lib/security/credentialVault.js");
    const providerSpecificData = {
      dpopJwk: { kty: "EC", crv: "P-256", x: "pub-x", y: "pub-y", d: sampleVal("device") },
      opendesignControlKey: sampleVal("control"),
    };

    expect(hasPlaintextConnectionSecrets({ providerSpecificData })).toBe(true);
    const { id } = await dbMod.createProviderConnection({
      provider: "google-ai-plan", authType: "oauth", name: "Ultra", accessToken: sampleVal("acc"), providerSpecificData, isActive: true,
    });

    const raw = JSON.parse((await getAdapter()).get(`SELECT data FROM providerConnections WHERE id = ?`, [id]).data);
    expect(raw.providerSpecificData.dpopJwk).toMatchObject({ kty: "EC", crv: "P-256", x: "pub-x", y: "pub-y" });
    expect(isEncryptedSecret(raw.providerSpecificData.dpopJwk.d)).toBe(true);
    expect(isEncryptedSecret(raw.providerSpecificData.opendesignControlKey)).toBe(true);
    expect(hasPlaintextConnectionSecrets(raw)).toBe(false);
    expect((await dbMod.getProviderConnectionById(id)).providerSpecificData).toMatchObject(providerSpecificData);
  });

  it("stores encrypted secrets in SQLite, returns decrypted values on read, and preserves legacy plaintext rows", async () => {
    const dbMod = await import("@/lib/db/index.js");
    const { getAdapter } = await import("@/lib/db/driver.js");
    const { isEncryptedSecret } = await import("@/lib/security/credentialVault.js");

    const created = await dbMod.createProviderConnection({
      provider: "openai",
      authType: "oauth",
      name: "OAuth Account",
      email: "oauth@example.com",
      accessToken: sampleVal("plain_acc"),
      refreshToken: sampleVal("plain_ref"),
      idToken: sampleVal("plain_idt"),
      providerSpecificData: {
        username: "oauth-user",
        sessionToken: sampleVal("plain_sess"),
      },
      isActive: true,
    });

    expect(created.accessToken).toBe(sampleVal("plain_acc"));

    const adapter = await getAdapter();
    const rawRow = adapter.get(`SELECT * FROM providerConnections WHERE id = ?`, [created.id]);
    const rawData = JSON.parse(rawRow.data);
    expect(isEncryptedSecret(rawData.accessToken)).toBe(true);
    expect(isEncryptedSecret(rawData.refreshToken)).toBe(true);
    expect(isEncryptedSecret(rawData.idToken)).toBe(true);
    expect(isEncryptedSecret(rawData.providerSpecificData.sessionToken)).toBe(true);
    expect(rawData.providerSpecificData.username).toBe("oauth-user");

    const fetched = await dbMod.getProviderConnectionById(created.id);
    expect(fetched.accessToken).toBe(sampleVal("plain_acc"));
    expect(fetched.refreshToken).toBe(sampleVal("plain_ref"));
    expect(fetched.idToken).toBe(sampleVal("plain_idt"));
    expect(fetched.providerSpecificData.sessionToken).toBe(sampleVal("plain_sess"));

    await dbMod.updateProviderConnection(created.id, { apiKey: sampleVal("updated_key") });
    const rawAfterUpdate = JSON.parse(
      adapter.get(`SELECT data FROM providerConnections WHERE id = ?`, [created.id]).data
    );
    expect(isEncryptedSecret(rawAfterUpdate.apiKey)).toBe(true);
    const fetchedAfterUpdate = await dbMod.getProviderConnectionById(created.id);
    expect(fetchedAfterUpdate.apiKey).toBe(sampleVal("updated_key"));

    const now = new Date().toISOString();
    adapter.run(
      `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "legacy-plain-1",
        "anthropic",
        "apikey",
        "Legacy Key",
        null,
        1,
        1,
        JSON.stringify({ apiKey: sampleVal("legacy_86"), providerSpecificData: { cookie: sampleVal("legacy_c") } }),
        now,
        now,
      ]
    );
    adapter.run(
      `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "no-secrets-1",
        "ollama",
        "apikey",
        "No Secrets",
        null,
        2,
        1,
        JSON.stringify({ testStatus: "active" }),
        now,
        now,
      ]
    );

    const legacyRead = await dbMod.getProviderConnectionById("legacy-plain-1");
    expect(legacyRead.apiKey).toBe(sampleVal("legacy_86"));
    expect(legacyRead.providerSpecificData.cookie).toBe(sampleVal("legacy_c"));

    const { migratePlaintextConnectionsToEncrypted } = await import("@/lib/db/repos/connectionsRepo.js");
    const m1 = await migratePlaintextConnectionsToEncrypted();
    expect(m1).toEqual({ total: 3, migrated: 1, skipped: 2 });

    const rawMigrated = JSON.parse(
      adapter.get(`SELECT data FROM providerConnections WHERE id = ?`, ["legacy-plain-1"]).data
    );
    expect(isEncryptedSecret(rawMigrated.apiKey)).toBe(true);
    expect(isEncryptedSecret(rawMigrated.providerSpecificData.cookie)).toBe(true);

    const afterMigrateRead = await dbMod.getProviderConnectionById("legacy-plain-1");
    expect(afterMigrateRead.apiKey).toBe(sampleVal("legacy_86"));
    expect(afterMigrateRead.providerSpecificData.cookie).toBe(sampleVal("legacy_c"));

    const m2 = await migratePlaintextConnectionsToEncrypted();
    expect(m2).toEqual({ total: 3, migrated: 0, skipped: 3 });
  });

  it("exports plaintext connections and re-encrypts under a new NINEROUTER_VAULT_KEY on importDb", async () => {
    const vault = await import("@/lib/security/credentialVault.js");
    const dbMod = await import("@/lib/db/index.js");
    const { getAdapter } = await import("@/lib/db/driver.js");

    const keyA = crypto.randomBytes(32).toString("hex");
    const keyB = crypto.randomBytes(32).toString("hex");

    process.env.NINEROUTER_VAULT_KEY = keyA;
    vault.resetVaultKeyCache();

    const created = await dbMod.createProviderConnection({
      provider: "claude",
      authType: "oauth",
      name: "Portable Conn",
      accessToken: sampleVal("port_acc"),
      apiKey: sampleVal("port_key"),
      providerSpecificData: { cookie: sampleVal("port_cookie") },
      isActive: true,
    });

    const exported = await dbMod.exportDb();
    expect(exported.providerConnections).toHaveLength(1);
    expect(exported.providerConnections[0].accessToken).toBe(sampleVal("port_acc"));
    expect(exported.providerConnections[0].apiKey).toBe(sampleVal("port_key"));
    expect(exported.providerConnections[0].providerSpecificData.cookie).toBe(sampleVal("port_cookie"));

    process.env.NINEROUTER_VAULT_KEY = keyB;
    vault.resetVaultKeyCache();

    const reimported = await dbMod.importDb(exported);
    expect(reimported.providerConnections[0].accessToken).toBe(sampleVal("port_acc"));

    const adapter = await getAdapter();
    const rawRow = adapter.get(`SELECT data FROM providerConnections WHERE id = ?`, [created.id]);
    const rawData = JSON.parse(rawRow.data);
    expect(vault.isEncryptedSecret(rawData.accessToken)).toBe(true);
    expect(vault.isEncryptedSecret(rawData.apiKey)).toBe(true);
    expect(vault.isEncryptedSecret(rawData.providerSpecificData.cookie)).toBe(true);

    const fetchedWithKeyB = await dbMod.getProviderConnectionById(created.id);
    expect(fetchedWithKeyB.accessToken).toBe(sampleVal("port_acc"));
    expect(fetchedWithKeyB.apiKey).toBe(sampleVal("port_key"));
    expect(fetchedWithKeyB.providerSpecificData.cookie).toBe(sampleVal("port_cookie"));
    expect(fetchedWithKeyB._vaultDecryptError).toBeUndefined();

    process.env.NINEROUTER_VAULT_KEY = keyA;
    vault.resetVaultKeyCache();
    expect(() => vault.decryptSecretValue(rawData.accessToken)).toThrow();
  });
});
