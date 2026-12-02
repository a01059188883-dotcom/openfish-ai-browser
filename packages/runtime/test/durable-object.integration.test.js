import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { webcrypto } from "node:crypto";

const root = resolve(process.cwd());
const port = 8791;
const baseUrl = `http://127.0.0.1:${port}`;
const migrationSecret = "integration-migration-secret-at-least-32-characters";
const password = "shared-admin-password-used-by-real-do-integration";
let server;
let persistPath;
let serverOutput = "";

function base64url(bytes) {
  return Buffer.from(bytes).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
async function legacyAdmin(username = "shared-owner") {
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const material = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await webcrypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, material, 256);
  return { username, salt: base64url(salt), passwordHash: base64url(new Uint8Array(bits)), iterations: 100000, role: "owner" };
}
async function post(path, body, headers = {}) {
  return fetch(baseUrl + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}
async function seed(scope, side, admin) {
  const response = await post("/seed?scope=" + scope, { side, admin });
  assert.equal(response.status, 200, await response.text());
}
async function ready() {
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) throw new Error("Wrangler exited before becoming ready (code " + server.exitCode + "). " + serverOutput.slice(-6000));
    try { const r = await fetch(baseUrl + "/health"); if (r.ok) return; } catch {}
    await delay(500);
  }
  throw new Error("Wrangler Durable Object integration worker did not start. " + serverOutput.slice(-6000));
}

before(async () => {
  persistPath = await mkdtemp(join(tmpdir(), "openfish-do-it-"));
  server = spawn("npx", ["--yes", "wrangler@4.168.0", "dev", "--local", "--config", "cloudflare/wrangler.integration.toml", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", persistPath], {
    cwd: root, env: { ...process.env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: true
  });
  server.stdout.on("data", chunk => { serverOutput += chunk.toString(); });
  server.stderr.on("data", chunk => { serverOutput += chunk.toString(); });
  await ready();
}, { timeout: 120000 });

after(async () => {
  if (server && !server.killed) {
    try { process.kill(-server.pid, "SIGTERM"); } catch { server.kill("SIGTERM"); }
  }
  if (persistPath) await rm(persistPath, { recursive: true, force: true });
});

test("real Durable Objects read both legacy Relays, migrate once, preserve Vault isolation and revoke sessions globally", async () => {
  const admin = await legacyAdmin();
  await seed("matching", "production", admin);
  await seed("matching", "preview", admin);

  const preflight = await fetch(baseUrl + "/preflight?scope=matching", { method: "POST" });
  assert.equal(preflight.status, 200);
  assert.equal((await preflight.json()).status, "matching_legacy_identity");

  const migration = await post("/migrate?scope=matching", {});
  assert.equal(migration.status, 200);
  const firstResult = await migration.json();
  assert.equal(firstResult.migration.status, "imported");

  const repeated = await post("/migrate?scope=matching", {});
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).migration.status, "already_imported");

  const login = await post("/login", { username: admin.username, password });
  assert.equal(login.status, 200, await login.text());
  const cookie = login.headers.get("set-cookie").split(";")[0];
  assert.match(cookie, /^__Host-openfish_session=/);

  const previewSecret = "preview-relay-token-for-do-integration-123456";
  const productionSecret = "production-relay-token-for-do-integration-123456";
  const previewSave = await fetch(baseUrl + "/vault/preview", { method: "PUT", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ secrets: { OPENFISH_RELAY_TOKEN: previewSecret } }) });
  const productionSave = await fetch(baseUrl + "/vault/production", { method: "PUT", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ secrets: { OPENFISH_RELAY_TOKEN: productionSecret } }) });
  assert.equal(previewSave.status, 200, await previewSave.text());
  assert.equal(productionSave.status, 200, await productionSave.text());

  const previewRead = await fetch(baseUrl + "/vault/preview", { headers: { cookie } });
  const productionRead = await fetch(baseUrl + "/vault/production", { headers: { cookie } });
  assert.equal((await previewRead.json()).secrets.OPENFISH_RELAY_TOKEN.configured, true);
  assert.equal((await productionRead.json()).secrets.OPENFISH_RELAY_TOKEN.configured, true);
  assert.equal((await (await post("/verify/preview", {}, { authorization: "Bearer " + previewSecret })).json()).ok, true);
  assert.equal((await (await post("/verify/production", {}, { authorization: "Bearer " + productionSecret })).json()).ok, true);
  assert.equal((await (await post("/verify/preview", {}, { authorization: "Bearer " + productionSecret })).json()).ok, false);
  assert.equal((await (await post("/verify/production", {}, { authorization: "Bearer " + previewSecret })).json()).ok, false);

  const validBefore = await post("/validate", {}, { cookie });
  assert.equal(validBefore.status, 200);
  assert.equal((await validBefore.json()).ok, true);

  const changed = await post("/password", { currentPassword: password, newPassword: "replacement-password-for-real-durable-object-integration" }, { cookie });
  assert.equal(changed.status, 200, await changed.text());
  const replacementCookie = changed.headers.get("set-cookie").split(";")[0];
  const oldSession = await post("/validate", {}, { cookie });
  const newSession = await post("/validate", {}, { cookie: replacementCookie });
  assert.equal(oldSession.status, 401);
  assert.equal(newSession.status, 200);
});

test("real Durable Objects refuse conflicting legacy administrators without importing either", async () => {
  await seed("conflict", "production", await legacyAdmin("prod-owner"));
  await seed("conflict", "preview", await legacyAdmin("preview-owner"));
  const preflight = await fetch(baseUrl + "/preflight?scope=conflict", { method: "POST" });
  assert.equal(preflight.status, 409);
  assert.equal((await preflight.json()).status, "identity_conflict");
  const migrate = await post("/migrate?scope=conflict", {});
  assert.equal(migrate.status, 409);
  assert.equal((await migrate.json()).status, "identity_conflict");
});

test("real Durable Objects never overwrite a pre-existing Auth administrator", async () => {
  const existingAdmin = await legacyAdmin("current-shared-owner");
  const legacyAdminRecord = await legacyAdmin("legacy-owner");
  const seeded = await post("/seed-shared?auth=preexisting", { admin: existingAdmin });
  assert.equal(seeded.status, 200);
  await seed("existing", "production", legacyAdminRecord);
  await seed("existing", "preview", legacyAdminRecord);
  const migration = await post("/migrate?scope=existing&auth=preexisting", {});
  assert.equal(migration.status, 409);
  assert.equal((await migration.json()).migration.status, "existing_admin_conflict");
  const preservedLogin = await post("/login?auth=preexisting", { username: "current-shared-owner", password });
  assert.equal(preservedLogin.status, 200);
  const legacyLogin = await post("/login?auth=preexisting", { username: "legacy-owner", password });
  assert.equal(legacyLogin.status, 401);
});
