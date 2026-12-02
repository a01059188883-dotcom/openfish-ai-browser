import { OpenFishAuth, OpenFishRelay } from "./worker.js";
import { planLegacyIdentityMigration } from "./legacy-auth-migration.js";

const encoder = new TextEncoder();
function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
function relayStub(binding, name) { return binding.get(binding.idFromName(name)); }
function authStub(env, name = "global") { return env.OPENFISH_AUTH.getByName(name); }

class TestRelay extends OpenFishRelay {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/_test/seed-legacy" && request.method === "POST" && this.env.OPENFISH_TEST_MODE === "1") {
      const body = await request.json();
      if (!body.admin || typeof body.admin !== "object") return json({ error: "admin required" }, 400);
      await this.ctx.storage.put("auth:user", body.admin);
      return json({ ok: true });
    }
    return super.fetch(request);
  }
}
export class TestRelayProduction extends TestRelay {}
export class TestRelayPreview extends TestRelay {}
export class TestAuth extends OpenFishAuth {
  constructor(ctx, env) { super(ctx, env); this.testMode = env.OPENFISH_TEST_MODE === "1"; }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/_test/seed-admin" && request.method === "POST" && this.testMode) {
      const body = await request.json();
      await this.ctx.storage.put("auth:user", body.admin);
      return json({ ok: true });
    }
    return super.fetch(request);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const scope = url.searchParams.get("scope") || "matching";
    const prod = relayStub(env.RELAY_PRODUCTION, scope + "-production");
    const preview = relayStub(env.RELAY_PREVIEW, scope + "-preview");
    if (url.pathname === "/health") return json({ ok: true });
    if (url.pathname === "/seed-shared" && request.method === "POST") {
      const body = await request.json();
      return authStub(env, url.searchParams.get("auth") || "global").fetch(new Request("https://auth.test/_test/seed-admin", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ admin: body.admin })
      }));
    }
    if (url.pathname === "/seed" && request.method === "POST") {
      const body = await request.json();
      const target = body.side === "preview" ? preview : prod;
      return target.fetch(new Request("https://relay.test/_test/seed-legacy", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ admin: body.admin })
      }));
    }
    if (url.pathname === "/preflight" || url.pathname === "/migrate") {
      const secret = env.OPENFISH_MIGRATION_SECRET;
      const read = async stub => {
        const response = await stub.fetch(new Request("https://relay.test/_internal/legacy-identity", {
          method: "POST", headers: { "x-openfish-internal-migration-secret": secret }
        }));
        if (!response.ok) throw new Error("legacy identity read failed: " + response.status);
        return response.json();
      };
      const [production, previewRecord] = await Promise.all([read(prod), read(preview)]);
      const plan = await planLegacyIdentityMigration(production.admin, previewRecord.admin);
      const safe = { status: plan.status, automaticMigrationAllowed: plan.automaticMigrationAllowed, source: plan.source || null, username: plan.username || null };
      if (url.pathname === "/preflight") return json(safe, plan.automaticMigrationAllowed ? 200 : 409);
      if (!plan.automaticMigrationAllowed) return json(safe, 409);
      if (!plan.source) return json({ ...safe, migrated: false });
      const admin = plan.source === "preview" ? previewRecord.admin : production.admin;
      const auth = authStub(env, url.searchParams.get("auth") || "global");
      const imported = await auth.fetch(new Request("https://auth.test/_internal/import-legacy-identity", {
        method: "POST",
        headers: { "content-type": "application/json", "x-openfish-internal-migration-secret": secret },
        body: JSON.stringify({ admin, fingerprint: plan.fingerprint, source: plan.source })
      }));
      return json({ ...safe, migration: await imported.json() }, imported.status);
    }
    if (url.pathname === "/login" && request.method === "POST") {
      const body = await request.text();
      const response = await authStub(env, url.searchParams.get("auth") || "global").fetch(new Request("https://auth.test/auth/login", {
        method: "POST", headers: { "content-type": "application/json", origin: "https://auth.test" }, body
      }));
      return response;
    }
    if (url.pathname === "/password" && request.method === "POST") {
      const body = await request.text();
      return authStub(env, url.searchParams.get("auth") || "global").fetch(new Request("https://auth.test/auth/password", {
        method: "PUT", headers: { cookie: request.headers.get("cookie") || "", "content-type": "application/json", origin: "https://auth.test" }, body
      }));
    }
    if (url.pathname === "/validate" && request.method === "POST") {
      return authStub(env, url.searchParams.get("auth") || "global").fetch(new Request("https://auth.test/auth/validate", {
        method: "POST", headers: { cookie: request.headers.get("cookie") || "" }
      }));
    }
    if ((url.pathname === "/vault/production" || url.pathname === "/vault/preview") && ["GET", "PUT"].includes(request.method)) {
      const target = url.pathname.endsWith("/preview") ? preview : prod;
      return target.fetch(new Request("https://relay.test/auth/vault", {
        method: request.method,
        headers: { cookie: request.headers.get("cookie") || "", "content-type": "application/json", origin: "https://relay.test" },
        body: request.method === "PUT" ? await request.text() : undefined
      }));
    }
    if (url.pathname === "/verify/production" || url.pathname === "/verify/preview") {
      const target = url.pathname.endsWith("/preview") ? preview : prod;
      return target.fetch(new Request("https://relay.test/auth/relay-verify", {
        method: "POST", headers: { authorization: request.headers.get("authorization") || "" }
      }));
    }
    return json({ error: "not found" }, 404);
  }
};
