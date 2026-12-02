import test from "node:test";
import assert from "node:assert/strict";
import { legacyIdentityFingerprint, planLegacyIdentityMigration } from "../../../cloudflare/legacy-auth-migration.js";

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
  await assert.rejects(() => legacyIdentityFingerprint({ ...base, passwordHash: "bad" }), /Invalid legacy administrator record/);
});
