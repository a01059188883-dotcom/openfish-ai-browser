import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const previewPath = new URL("../../../cloudflare/wrangler.preview.toml", import.meta.url);
const productionPath = new URL("../../../cloudflare/wrangler.toml", import.meta.url);

test("preview config keeps Relay local and points Auth only at production owner", async () => {
  const preview = await readFile(previewPath, "utf8");
  const production = await readFile(productionPath, "utf8");

  assert.match(preview, /name = "openfish-browser-preview"/);
  assert.match(preview, /name = "OPENFISH_RELAY"\s+class_name = "OpenFishRelay"/);
  assert.match(preview, /name = "OPENFISH_AUTH"\s+class_name = "OpenFishAuth"\s+script_name = "openfish-ai-browser-relay"/);
  assert.doesNotMatch(production, /OPENFISH_AUTH/);
  assert.match(production, /name = "OPENFISH_RELAY"\s+class_name = "OpenFishRelay"/);
  assert.doesNotMatch(preview, /OPENFISH_VAULT_KEY\s*=/);
});

test("preview configuration does not introduce a migration for the existing Relay namespace", async () => {
  const preview = await readFile(previewPath, "utf8");
  assert.doesNotMatch(preview, /\[\[migrations\]\]/);
  assert.doesNotMatch(preview, /new_sqlite_classes\s*=.*OpenFishRelay/);
});
