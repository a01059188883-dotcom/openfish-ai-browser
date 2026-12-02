import test from "node:test";
import assert from "node:assert/strict";
import { importLegacyIdentityRecord, legacyIdentityFingerprint, planLegacyIdentityMigration } from "../../../cloudflare/legacy-auth-migration.js";

const base = {
  username: "Kuaitaoms",
  salt: "MDEyMzQ1Njc4OWFiY2RlZg",
  passwordHash: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY",
  iterations: 100000,
  role: "owner"
};

test("legacy fingerprint is stable and does not expose credential material", async () => {
  const fingerprint = await legacyIdentityFingerprint(base);
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(fingerprint, await legacyIdentityFingerprint({ ...base, username: "kuaitaoms" }));
  assert.equal(fingerprint.includes(base.salt), false);
  assert.equal(fingerprint.includes(base.passwordHash), false);
});

test("no legacy accounts permits first shared bootstrap", async () => {
  assert.deepEqual(await planLegacyIdentityMigration(null, null), {
    status: "no_legacy_identity",
    automaticMigrationAllowed: true,
    source: null
  });
});

test("single legacy account is identified without copying its credential fields", async () => {
  const result = await planLegacyIdentityMigration(base, null);
  assert.equal(result.status, "single_legacy_identity");
  assert.equal(result.source, "production");
  assert.equal(result.username, "kuaitaoms");
  assert.equal("salt" in result, false);
  assert.equal("passwordHash" in result, false);
});

test("matching records are idempotently recognizable", async () => {
  const result = await planLegacyIdentityMigration(base, { ...base, username: "kuaitaoms" });
  assert.equal(result.status, "matching_legacy_identity");
  assert.equal(result.source, "both");
  assert.equal(result.automaticMigrationAllowed, true);
});

test("different usernames or credential records always stop automatic migration", async () => {
  const differentUser = await planLegacyIdentityMigration(base, { ...base, username: "another-admin" });
  const differentPassword = await planLegacyIdentityMigration(base, { ...base, passwordHash: "YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXpBQkNERUY" });
  assert.equal(differentUser.status, "identity_conflict");
  assert.equal(differentUser.automaticMigrationAllowed, false);
  assert.equal(differentPassword.status, "identity_conflict");
  assert.equal(differentPassword.automaticMigrationAllowed, false);
});

test("malformed legacy records are rejected rather than treated as empty", async () => {
  const result = await planLegacyIdentityMigration({ ...base, salt: "bad" }, null);
  assert.deepEqual(result, { status: "invalid_legacy_record", automaticMigrationAllowed: false });
  const unsupportedIterations = await planLegacyIdentityMigration({ ...base, iterations: 100001 }, null);
  assert.deepEqual(unsupportedIterations, { status: "invalid_legacy_record", automaticMigrationAllowed: false });
  await assert.rejects(() => legacyIdentityFingerprint({ ...base, passwordHash: "bad" }), /Invalid legacy administrator record/);
});


class MigrationStorage {
  constructor(seed = {}) { this.values = new Map(Object.entries(seed)); }
  async get(key) { return this.values.get(key); }
  async transaction(callback) { return callback({
    get: key => this.get(key),
    put: async (key, value) => { this.values.set(key, structuredClone(value)); }
  }); }
}

test("shared Auth import is idempotent and never overwrites an existing administrator", async () => {
  const context = { storage: new MigrationStorage() };
  const fingerprint = await legacyIdentityFingerprint(base);
  const first = await importLegacyIdentityRecord(context, { admin: base, fingerprint, source: "both" });
  assert.equal(first.status, "imported");
  const imported = await context.storage.get("auth:user");
  assert.equal(imported.username, "kuaitaoms");
  const repeated = await importLegacyIdentityRecord(context, { admin: base, fingerprint, source: "both" });
  assert.equal(repeated.status, "already_imported");
  assert.deepEqual(await context.storage.get("auth:user"), imported);

  const existingContext = { storage: new MigrationStorage({ "auth:user": { ...base, username: "existing-owner" } }) };
  const preserved = await importLegacyIdentityRecord(existingContext, { admin: base, fingerprint, source: "both" });
  assert.equal(preserved.status, "existing_admin_preserved");
  assert.equal((await existingContext.storage.get("auth:user")).username, "existing-owner");
});

test("shared Auth import rejects a changed fingerprint and malformed source", async () => {
  const context = { storage: new MigrationStorage() };
  const fingerprint = await legacyIdentityFingerprint(base);
  const first = await importLegacyIdentityRecord(context, { admin: base, fingerprint, source: "production" });
  assert.equal(first.status, "imported");
  const conflict = await importLegacyIdentityRecord(context, { admin: { ...base, username: "different-owner" }, fingerprint: await legacyIdentityFingerprint({ ...base, username: "different-owner" }), source: "preview" });
  assert.equal(conflict.status, "migration_conflict");
  await assert.rejects(() => importLegacyIdentityRecord({ storage: new MigrationStorage() }, { admin: base, fingerprint, source: "unknown" }), /Invalid migration source/);
  await assert.rejects(() => importLegacyIdentityRecord({ storage: new MigrationStorage() }, { admin: base, fingerprint: "0".repeat(64), source: "production" }), /fingerprint mismatch/);
});
