import test from "node:test";
import assert from "node:assert/strict";
import { OpenFishAuth } from "./auth-vault.js";

class MemoryStorage {
  constructor() { this.values = new Map(); }
  async get(key) { return this.values.get(key); }
  async put(key, value) { this.values.set(key, structuredClone(value)); }
  async delete(key) { return this.values.delete(key); }
  async list({ prefix = "" } = {}) {
    return new Map([...this.values].filter(([key]) => key.startsWith(prefix)));
  }
  async transaction(callback) { return callback(this); }
}

const migrationSecret = "m".repeat(48);
const vaultKey = "v".repeat(48);
const validAdmin = Object.freeze({
  username: "legacy-admin",
  salt: "c2FsdA",
  passwordHash: "aGFzaA",
  iterations: 100000,
  createdAt: 1730000000000,
  role: "owner"
});
const vaultSecrets = { OPENFISH_RELAY_TOKEN: "r".repeat(48) };

function makeAuth(seed = {}) {
  const storage = new MemoryStorage();
  for (const [key, value] of Object.entries(seed)) storage.values.set(key, structuredClone(value));
  const auth = new OpenFishAuth({ storage }, { OPENFISH_MIGRATION_SECRET: migrationSecret, OPENFISH_VAULT_KEY: vaultKey });
  return { storage, auth };
}
async function importLegacy(auth, source, legacy, secret = migrationSecret) {
  return auth.fetch(new Request("https://auth.internal/auth/migrate-import", {
    method: "POST",
    headers: { "content-type": "application/json", "x-openfish-internal-migration-secret": secret },
    body: JSON.stringify({ source, legacy })
  }));
}

test("legacy import is authorized, imports administrator and re-encrypts vault", async () => {
  const { storage, auth } = makeAuth();
  const response = await importLegacy(auth, "production", { admin: validAdmin, vaultSecrets });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.administrator, "imported");
  assert.equal(body.vault, "imported-and-reencrypted");
  assert.deepEqual(await storage.get("auth:user"), validAdmin);
  const encrypted = await storage.get("vault:encrypted");
  assert.ok(encrypted?.iv && encrypted?.data);
  assert.notDeepEqual(encrypted, vaultSecrets);
});

test("existing administrator and vault are never overwritten", async () => {
  const existingAdmin = { ...validAdmin, username: "current-owner", passwordHash: "current-hash" };
  const existingVault = { iv: "existing-iv", data: "existing-data", updatedAt: 1 };
  const { storage, auth } = makeAuth({ "auth:user": existingAdmin, "vault:encrypted": existingVault });
  const response = await importLegacy(auth, "production", { admin: validAdmin, vaultSecrets });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.administrator, "preserved-existing");
  assert.equal(body.vault, "preserved-existing");
  assert.deepEqual(await storage.get("auth:user"), existingAdmin);
  assert.deepEqual(await storage.get("vault:encrypted"), existingVault);
});

test("repeating the same source import is idempotent", async () => {
  const { storage, auth } = makeAuth();
  const first = await importLegacy(auth, "production", { admin: validAdmin, vaultSecrets });
  assert.equal(first.status, 200);
  const adminBefore = await storage.get("auth:user");
  const vaultBefore = await storage.get("vault:encrypted");
  const second = await importLegacy(auth, "production", { admin: { ...validAdmin, username: "attacker" }, vaultSecrets: { OPENFISH_RELAY_TOKEN: "x".repeat(48) } });
  assert.equal(second.status, 200);
  const body = await second.json();
  assert.equal(body.repeated, true);
  assert.deepEqual(await storage.get("auth:user"), adminBefore);
  assert.deepEqual(await storage.get("vault:encrypted"), vaultBefore);
});

test("different legacy sources cannot replace the first administrator", async () => {
  const { storage, auth } = makeAuth();
  await importLegacy(auth, "production", { admin: validAdmin, vaultSecrets: null });
  await importLegacy(auth, "preview", { admin: { ...validAdmin, username: "preview-owner" }, vaultSecrets });
  assert.equal((await storage.get("auth:user")).username, "legacy-admin");
  assert.ok(await storage.get("vault:encrypted"));
});

test("invalid authorization and invalid source are rejected without writes", async () => {
  const { storage, auth } = makeAuth();
  const unauthorized = await importLegacy(auth, "production", { admin: validAdmin }, "wrong".repeat(10));
  assert.equal(unauthorized.status, 401);
  const invalidSource = await importLegacy(auth, "other", { admin: validAdmin });
  assert.equal(invalidSource.status, 400);
  assert.equal(storage.values.size, 0);
});
