import test from "node:test";
import assert from "node:assert/strict";
import { validateCloudflareSecrets } from "../../../scripts/cloudflare-secret-validation.js";

test("Cloudflare bootstrap and vault secrets must both be present", () => {
  assert.throws(() => validateCloudflareSecrets({ OPENFISH_BOOTSTRAP_SECRET: "b".repeat(32) }), /OPENFISH_VAULT_KEY/);
  assert.throws(() => validateCloudflareSecrets({ OPENFISH_VAULT_KEY: "v".repeat(32) }), /OPENFISH_BOOTSTRAP_SECRET/);
});

test("Cloudflare secrets shorter than 32 characters are rejected", () => {
  assert.throws(() => validateCloudflareSecrets({ OPENFISH_BOOTSTRAP_SECRET: "b".repeat(31), OPENFISH_VAULT_KEY: "v".repeat(32) }), /OPENFISH_BOOTSTRAP_SECRET/);
  assert.throws(() => validateCloudflareSecrets({ OPENFISH_BOOTSTRAP_SECRET: "b".repeat(32), OPENFISH_VAULT_KEY: "v".repeat(31) }), /OPENFISH_VAULT_KEY/);
});

test("Cloudflare secrets longer than 4096 characters are rejected", () => {
  assert.throws(() => validateCloudflareSecrets({ OPENFISH_BOOTSTRAP_SECRET: "b".repeat(4097), OPENFISH_VAULT_KEY: "v".repeat(32) }), /OPENFISH_BOOTSTRAP_SECRET/);
  assert.throws(() => validateCloudflareSecrets({ OPENFISH_BOOTSTRAP_SECRET: "b".repeat(32), OPENFISH_VAULT_KEY: "v".repeat(4097) }), /OPENFISH_VAULT_KEY/);
});

test("valid Cloudflare secrets pass without exposing their contents", () => {
  assert.equal(validateCloudflareSecrets({ OPENFISH_BOOTSTRAP_SECRET: "b".repeat(32), OPENFISH_VAULT_KEY: "v".repeat(64) }), true);
});
