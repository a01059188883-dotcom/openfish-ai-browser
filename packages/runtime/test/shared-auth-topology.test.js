import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const previewPath = new URL("../../../cloudflare/wrangler.preview.toml", import.meta.url);
const productionPath = new URL("../../../cloudflare/wrangler.toml", import.meta.url);
const sharedPreviewPath = new URL("../../../cloudflare/wrangler.preview.shared-auth.toml", import.meta.url);

test("preview config keeps Relay local and points Auth only at production owner", async () => {
  const preview = await readFile(previewPath, "utf8");
  const production = await readFile(productionPath, "utf8");

  assert.match(preview, /name = "openfish-browser-preview"/);
  assert.match(preview, /name = "OPENFISH_RELAY"\s+class_name = "OpenFishRelay"/);
  assert.match(preview, /name = "OPENFISH_AUTH"\s+class_name = "OpenFishAuth"\s+script_name = "openfish-ai-browser-relay"/);
  assert.match(production, /name = "OPENFISH_AUTH"\s+class_name = "OpenFishAuth"/);
  assert.match(production, /name = "OPENFISH_RELAY"\s+class_name = "OpenFishRelay"/);
  assert.match(production, /OPENFISH_SHARED_AUTH_ENABLED = "false"/);
  assert.match(preview, /OPENFISH_SHARED_AUTH_ENABLED = "false"/);
  assert.doesNotMatch(preview, /OPENFISH_VAULT_KEY\s*=/);
});

test("preview configuration does not introduce a migration for the existing Relay namespace", async () => {
  const preview = await readFile(previewPath, "utf8");
  assert.doesNotMatch(preview, /\[\[migrations\]\]/);
  assert.doesNotMatch(preview, /new_sqlite_classes\s*=.*OpenFishRelay/);
});


test("shared Auth owns identity while Relay keeps each environment vault local", async () => {
  const production = await readFile(productionPath, "utf8");
  const preview = await readFile(previewPath, "utf8");
  const worker = await readFile(new URL("../../../cloudflare/worker.js", import.meta.url), "utf8");
  const authVault = await readFile(new URL("../../../cloudflare/auth-vault.js", import.meta.url), "utf8");
  assert.match(production, /tag = "v2"\s+new_sqlite_classes = \["OpenFishAuth"\]/);
  assert.match(preview, /name = "OPENFISH_AUTH"\s+class_name = "OpenFishAuth"\s+script_name = "openfish-ai-browser-relay"/);
  assert.match(worker, /export class OpenFishAuth/);
  assert.match(worker, /Shared administrator authentication is unavailable; refusing local fallback/);
  assert.match(worker, /getByName\("global"\)/);
  assert.match(worker, /OPENFISH_SHARED_AUTH_ENABLED === "true"/);
  assert.match(worker, /OPENFISH_PREVIEW_RELAY/);
  assert.match(worker, /x-openfish-internal-vault-key/);
  assert.match(worker, /x-openfish-internal-vault-present/);
  assert.match(worker, /workerVaultPresent/);
  assert.match(authVault, /options.getSession \? await options.getSession\(request\)/);
  assert.match(authVault, /if \(!validSecret\(env.OPENFISH_BOOTSTRAP_SECRET\)\)/);
});


test("shared-auth preview cutover config enables only the preview feature flag", async () => {
  const sharedPreview = await readFile(sharedPreviewPath, "utf8");
  const production = await readFile(productionPath, "utf8");
  assert.match(sharedPreview, /OPENFISH_SHARED_AUTH_ENABLED = "true"/);
  assert.match(production, /OPENFISH_SHARED_AUTH_ENABLED = "false"/);
});


test("staged preview deployment keeps production legacy routing and rolls preview back on failure", async () => {
  const deploy = await readFile(new URL("../../../.github/workflows/deploy-shared-auth-preview.yml", import.meta.url), "utf8");
  const previewLegacy = await readFile(previewPath, "utf8");
  assert.match(deploy, /Deploy production-owned Auth class with cutover disabled/);
  assert.match(deploy, /Deploy preview Relay with shared Auth still disabled/);
  assert.match(deploy, /api\/auth\/migration-preflight/);
  assert.match(deploy, /api\/auth\/migrate-legacy/);
  assert.match(deploy, /wrangler\.preview\.shared-auth\.toml/);
  assert.match(deploy, /Restore preview legacy routing if staged rollout fails/);
  assert.match(deploy, /if: failure\(\)/);
  assert.match(deploy, /OPENFISH_MIGRATION_SECRET/);
  assert.match(deploy, /b05a70b4b3964ad2afc8bc53c0732064/);
  assert.match(deploy, /3681e7b266184005b9cb5114db0704b4/);
  assert.match(deploy, /PREVIEW_VAULT_DATA_PRESENT/);
  assert.match(deploy, /wrangler\.preview\.toml/);
  assert.match(previewLegacy, /OPENFISH_SHARED_AUTH_ENABLED = "false"/);
});
