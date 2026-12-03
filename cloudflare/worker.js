import mobileAdminHtml from "./mobile-admin.html";
import { handleAuthVaultRoute } from "./auth-vault.js";
import { importLegacyIdentityRecord, planLegacyIdentityMigration } from "./legacy-auth-migration.js";
import { acquire, connect, playwright } from "@cloudflare/playwright";

const VERSION = "2.26.0";
const MAX_BODY_BYTES = 512 * 1024;
const guardedBrowserContexts = new WeakSet();
const ADMIN_PATHS = new Set(["/api/admin/status", "/api/admin/events", "/api/admin/relay-status", "/api/admin/tasks", "/api/browser/sessions"]);
const ALLOWED_PATH = path => path === "/mcp" || path === "/health" ||
  path === "/.well-known/openfish-tools.json" ||
  path === "/api/v1/tools" || path.startsWith("/api/v1/tools/") ||
  path.startsWith("/api/v1/adapters/") || path === "/api/v1/openapi.json" || path.startsWith("/api/v1/browser/") ||
  ADMIN_PATHS.has(path) || /^\/api\/admin\/tasks\/[A-Za-z0-9-]+(?:\/restore)?$/.test(path) || /^\/api\/browser\/sessions\/[A-Za-z0-9_-]+\/close$/.test(path) ||
  path === "/api/plan" || path === "/api/execute";

function bearer(request) {
  return /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") || "")?.[1] || "";
}
function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < length; i++) diff |= (a.charCodeAt(i % a.length) || 0) ^ (b.charCodeAt(i % b.length) || 0);
  return diff === 0;
}
function bytesToBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
  }
  return btoa(binary);
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
function authorized(request, env) {
  const expected = env.OPENFISH_RELAY_TOKEN || "";
  return expected.length >= 32 && constantTimeEqual(bearer(request), expected);
}
function relayStub(env) {
  return env.OPENFISH_RELAY.get(env.OPENFISH_RELAY.idFromName("primary"));
}
function safeHeaders(request) {
  const headers = {};
  for (const name of ["content-type", "accept", "mcp-session-id", "x-openfish-session", "last-event-id"]) {
    const value = request.headers.get(name);
    if (value) headers[name] = value.slice(0, 2048);
  }
  return headers;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "/app" || url.pathname === "/app/") {
      if (env.ASSETS) return env.ASSETS.fetch(new Request(new URL("/", request.url), request));
      return new Response("OpenFish mobile frontend assets are not configured.", { status: 503 });
    }
    if (url.pathname === "/lotto-test" || url.pathname === "/lotto-test/" || url.pathname === "/lotto-test.html") {
      if (!env.ASSETS) return new Response("OpenFish assets are not configured.", { status: 503 });
      // Workers Static Assets uses clean URLs: requesting the .html filename redirects to the extensionless path. Fetch the canonical path to avoid a Worker -> Assets -> Worker redirect loop.
      return env.ASSETS.fetch(new Request(new URL("/lotto-test", request.url), request));
    }
    if (url.pathname === "/admin" || url.pathname === "/admin/") {
      return new Response(mobileAdminHtml, { headers: {
        "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
        "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
        "x-frame-options": "DENY", "strict-transport-security": "max-age=63072000; includeSubDomains",
        "permissions-policy": "camera=(), microphone=(), geolocation=()",
        "cross-origin-opener-policy": "same-origin", "cross-origin-resource-policy": "same-origin",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
      }});
    }
    if (url.pathname === "/api/auth/migration-preflight" || url.pathname === "/api/auth/migrate-legacy") {
      if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
      if (request.headers.get("origin") && request.headers.get("origin") !== url.origin) return json({ error: "Same-origin request required." }, 403);
      const migrationSecret = env.OPENFISH_MIGRATION_SECRET || "";
      if (migrationSecret.length < 32 || migrationSecret.length > 4096) return json({ error: "Server-side migration authorization is not configured." }, 503);
      if (!env.OPENFISH_PREVIEW_RELAY || !env.OPENFISH_AUTH) return json({ error: "Production, preview, and shared Auth Durable Object bindings are all required." }, 503);
      const readLegacy = async (stub, label) => {
        const response = await stub.fetch(new Request("https://relay.internal/_internal/legacy-identity", {
          method: "POST", headers: { "x-openfish-internal-migration-secret": migrationSecret }
        }));
        if (!response.ok) {
          const detail = await response.json().catch(() => ({}));
          throw new Error("Legacy Relay identity read failed for " + label + " (" + response.status + ", " + String(detail.reason || "unknown") + ").");
        }
        return response.json();
      };
      let productionLegacy, previewLegacy;
      try {
        [productionLegacy, previewLegacy] = await Promise.all([
          readLegacy(relayStub(env), "production"),
          readLegacy(env.OPENFISH_PREVIEW_RELAY.get(env.OPENFISH_PREVIEW_RELAY.idFromName("primary")), "preview")
        ]);
      } catch (error) {
        return json({ error: String(error?.message || error).slice(0, 220), status: "legacy_read_failed" }, 502);
      }
      const plan = await planLegacyIdentityMigration(productionLegacy.admin, previewLegacy.admin);
      const safePlan = {
        status: plan.status,
        automaticMigrationAllowed: plan.automaticMigrationAllowed,
        source: plan.source || null,
        username: plan.username || null
      };
      if (url.pathname.endsWith("migration-preflight")) return json(safePlan, plan.automaticMigrationAllowed ? 200 : 409);
      if (!plan.automaticMigrationAllowed) return json(safePlan, 409);
      if (!plan.source) return json({ ...safePlan, migrated: false, reason: "no_legacy_identity" });
      const selected = plan.source === "preview" ? previewLegacy.admin : productionLegacy.admin;
      const authStub = env.OPENFISH_AUTH.getByName("global");
      const imported = await authStub.fetch(new Request("https://auth.internal/_internal/import-legacy-identity", {
        method: "POST",
        headers: { "content-type": "application/json", "x-openfish-internal-migration-secret": migrationSecret },
        body: JSON.stringify({ admin: selected, fingerprint: plan.fingerprint, source: plan.source })
      }));
      const result = await imported.json().catch(() => ({}));
      return json({ ...safePlan, migration: result }, imported.status);
    }
    if (url.pathname.startsWith("/api/auth/")) {
      const publicAuthPaths = new Set(["/api/auth/bootstrap", "/api/auth/bootstrap-status", "/api/auth/recover", "/api/auth/login", "/api/auth/logout", "/api/auth/me", "/api/auth/vault", "/api/auth/vault/backup", "/api/auth/password"]);
      if (!publicAuthPaths.has(url.pathname)) return json({ error: "Not found." }, 404);
      const headers = new Headers();
      for (const name of ["cookie", "origin", "content-type", "cf-connecting-ip"]) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
      }
      // Cloudflare Worker secrets are forwarded only over this internal
      // Worker-to-Durable-Object request, never copied from client headers.
      const workerBootstrapPresent = typeof env.OPENFISH_BOOTSTRAP_SECRET === "string" && env.OPENFISH_BOOTSTRAP_SECRET.length >= 32 && env.OPENFISH_BOOTSTRAP_SECRET.length <= 4096;
      const workerVaultPresent = typeof env.OPENFISH_VAULT_KEY === "string" && env.OPENFISH_VAULT_KEY.length >= 32 && env.OPENFISH_VAULT_KEY.length <= 4096;
      const workerRecoveryPresent = typeof env.OPENFISH_ADMIN_RECOVERY_SECRET === "string" && env.OPENFISH_ADMIN_RECOVERY_SECRET.length >= 32 && env.OPENFISH_ADMIN_RECOVERY_SECRET.length <= 4096;
      headers.set("x-openfish-internal-bootstrap-present", workerBootstrapPresent ? "1" : "0");
      headers.set("x-openfish-internal-vault-present", workerVaultPresent ? "1" : "0");
      headers.set("x-openfish-internal-recovery-present", workerRecoveryPresent ? "1" : "0");
      if (typeof env.OPENFISH_BOOTSTRAP_SECRET === "string") headers.set("x-openfish-internal-bootstrap-secret", env.OPENFISH_BOOTSTRAP_SECRET);
      if (typeof env.OPENFISH_VAULT_KEY === "string") headers.set("x-openfish-internal-vault-key", env.OPENFISH_VAULT_KEY);
      if (typeof env.OPENFISH_ADMIN_RECOVERY_SECRET === "string") headers.set("x-openfish-internal-recovery-secret", env.OPENFISH_ADMIN_RECOVERY_SECRET);
      const body = ["POST", "PUT", "PATCH"].includes(request.method) ? await request.arrayBuffer() : undefined;
      const authPath = url.pathname.replace(/^\/api/, "");
      const maxAuthBodyBytes = url.pathname === "/api/auth/vault/backup" ? 100 * 1024 : 8192;
      if (["POST", "PUT"].includes(request.method) && body && body.byteLength > maxAuthBodyBytes) return json({ error: "Authentication request body too large." }, 413);
      const internal = new Request(new URL(authPath, request.url), { method: request.method, headers, body });
      return relayStub(env).fetch(internal);
    }
    // An authenticated HttpOnly session may use the admin APIs without ever
    // returning the Relay or Engine tokens to JavaScript.
    const sessionCheck = await relayStub(env).fetch(new Request("https://relay.internal/auth/validate", {
      method: "POST", headers: { cookie: request.headers.get("cookie") || "" }
    }));
    const sessionIsOwner = sessionCheck.ok && (await sessionCheck.clone().json().catch(() => ({}))).role === "owner";
    if (sessionCheck.ok) {
      const credentialResponse = await relayStub(env).fetch(new Request("https://relay.internal/auth/credentials", {
        method: "POST", headers: { cookie: request.headers.get("cookie") || "" }
      }));
      if (credentialResponse.ok) {
        const credentials = (await credentialResponse.json()).secrets || {};
        env = {
          ...env,
          OPENFISH_RELAY_TOKEN: credentials.OPENFISH_RELAY_TOKEN || env.OPENFISH_RELAY_TOKEN,
          BROWSER_ENGINE_TOKEN: credentials.BROWSER_ENGINE_TOKEN || env.BROWSER_ENGINE_TOKEN,
          BROWSER_ENGINE_URL: credentials.BROWSER_ENGINE_URL || env.BROWSER_ENGINE_URL,
          OPENAI_API_KEY: credentials.OPENAI_API_KEY || "",
          ANTHROPIC_API_KEY: credentials.ANTHROPIC_API_KEY || "",
          GEMINI_API_KEY: credentials.GEMINI_API_KEY || ""
        };
        if (!request.headers.get("authorization") && env.OPENFISH_RELAY_TOKEN) {
          const headers = new Headers(request.headers);
          headers.set("authorization", "Bearer " + env.OPENFISH_RELAY_TOKEN);
          request = new Request(request, { headers });
        }
      }
    } else if (bearer(request)) {
      // Desktop Relay Agents and external API clients authenticate with the
      // bearer token; compare it inside the Durable Object without returning
      // the stored secret to this request's caller.
      const relayCheck = await relayStub(env).fetch(new Request("https://relay.internal/auth/relay-verify", {
        method: "POST", headers: { authorization: "Bearer " + bearer(request) }
      }));
      if (relayCheck.ok) env = { ...env, OPENFISH_RELAY_TOKEN: bearer(request) };
    }
    // Public plugin discovery document; all browser operations remain bearer-authenticated.
    if (url.pathname === "/api/v1/openapi.json" && request.method === "GET") {
      return new Response(JSON.stringify({
        openapi: "3.1.0",
        info: { title: "OpenFish Browser Plugin API", version: VERSION, description: "Private browser API for first-party plugins. Authenticate with the OpenFish relay Bearer token." },
        servers: [{ url: url.origin }],
        security: [{ BearerAuth: [] }],
        components: { securitySchemes: { BearerAuth: { type: "http", scheme: "bearer", bearerFormat: "OpenFish Relay Token" } } },
        paths: {
          "/api/v1/browser/status": { get: { summary: "Browser session status", responses: { "200": { description: "Current cloud browser status" } } } },
          "/api/v1/browser/view": { get: { summary: "Read current page and screenshot", responses: { "200": { description: "Current page snapshot" } } } },
          "/api/v1/browser/tabs": { get: { summary: "List tabs in the active browser session", responses: { "200": { description: "Open browser tabs and active tab index" } } } },
          "/api/v1/browser/navigate": { post: { summary: "Navigate to a public HTTP(S) URL", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["url"], properties: { url: { type: "string", format: "uri" } } } } } }, responses: { "200": { description: "Navigation result" } } } },
          "/api/v1/browser/action": { post: { summary: "Interact with the active page", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["action"], properties: { action: { type: "string", enum: ["back", "forward", "reload", "click", "type", "press", "scroll", "clickLink", "newTab", "switchTab", "closeTab"] }, x: { type: "number" }, y: { type: "number" }, text: { type: "string" }, key: { type: "string" }, deltaY: { type: "number" }, index: { type: "integer", minimum: 0 }, url: { type: "string", format: "uri" } } } } } }, responses: { "200": { description: "Action result" } } } },
          "/api/v1/browser/close": { post: { summary: "Close the active browser session", responses: { "200": { description: "Session closed" } } } }
        }
      }), { headers: { "content-type": "application/vnd.oai.openapi+json;version=3.1", "cache-control": "public, max-age=300", "x-openfish-version": VERSION } });
    }
    if (url.pathname === "/api/ai/chat") {
      if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
      if (!sessionCheck.ok) return json({ error: "Cloud login required." }, 401);
      const declaredLength = Number(request.headers.get("content-length") || 0);
      if (declaredLength > 450000) return json({ error: "Model request exceeds 450 KB." }, 413);
      let input;
      try {
        const rawBody = await request.text();
        if (rawBody.length > 450000) return json({ error: "Model request exceeds 450 KB." }, 413);
        input = JSON.parse(rawBody);
      } catch { return json({ error: "Invalid JSON body." }, 400); }
      const provider = String(input.provider || "");
      const model = String(input.model || "").trim().slice(0, 160);
      const payload = input.payload;
      if (!model || !payload || typeof payload !== "object" || Array.isArray(payload) || payload.stream === true) return json({ error: "A model and non-streaming request payload are required." }, 400);
      let endpoint, headers = { "content-type": "application/json" }, apiKey;
      if (provider === "openai") {
        apiKey = env.OPENAI_API_KEY; endpoint = "https://api.openai.com/v1/chat/completions";
        if (apiKey) headers.authorization = "Bearer " + apiKey;
      } else if (provider === "anthropic") {
        apiKey = env.ANTHROPIC_API_KEY; endpoint = "https://api.anthropic.com/v1/messages";
        if (apiKey) { headers["x-api-key"] = apiKey; headers["anthropic-version"] = "2023-06-01"; }
      } else if (provider === "gemini") {
        apiKey = env.GEMINI_API_KEY; endpoint = "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent";
        if (apiKey) headers["x-goog-api-key"] = apiKey;
      } else return json({ error: "Unsupported cloud model provider." }, 400);
      if (!apiKey) return json({ error: provider.toUpperCase() + " API Key is not configured in /admin." }, 503);
      const serialized = JSON.stringify(payload);
      if (serialized.length > 450000) return json({ error: "Model request exceeds 450 KB." }, 413);
      try {
        const upstream = await fetch(endpoint, { method: "POST", headers, body: serialized, signal: AbortSignal.timeout(60000) });
        const raw = await upstream.text();
        if (raw.length > 480000) return json({ error: "Model response exceeds relay limit." }, 502);
        let data;
        try { data = JSON.parse(raw); } catch { return json({ error: "Model provider returned invalid JSON." }, 502); }
        if (!upstream.ok) {
          const detail = data.error?.message || data.error?.status || "Provider request failed.";
          return json({ error: String(detail).slice(0, 500) }, upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502);
        }
        return json(data);
      } catch (error) {
        return json({ error: "Model provider request failed: " + String(error?.message || error).slice(0, 180) }, 502);
      }
    }
    if (url.pathname === "/api/ai/search") {
      if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
      if (!sessionCheck.ok && !authorized(request, env)) return json({ error: "Unauthorized." }, 401);
      let payload;
      try { payload = await request.json(); } catch { return json({ error: "Invalid JSON body." }, 400); }
      const query = String(payload.query || "").trim().slice(0, 300);
      if (!query) return json({ error: "A search query is required." }, 400);
      const headers = { "user-agent": "Mozilla/5.0 (compatible; OpenFishAI-Browser/2.16.1)", "accept": "text/html" };
      const sources = await Promise.allSettled([
        fetch("https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query), { headers, signal: AbortSignal.timeout(12000) }),
        fetch("https://www.bing.com/search?q=" + encodeURIComponent(query), { headers, signal: AbortSignal.timeout(12000) })
      ]);
      const results = [];
      for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex++) {
        const settled = sources[sourceIndex];
        if (settled.status !== "fulfilled" || !settled.value.ok) continue;
        const html = (await settled.value.text()).slice(0, 1500000);
        const pattern = sourceIndex === 0
          ? /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
          : /<li class="b_algo"[\s\S]*?<h2><a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
        let match, count = 0;
        while ((match = pattern.exec(html)) && count < 8) {
          let href = match[1].replace(/&amp;/g, "&");
          try { const parsed = new URL(href, sourceIndex === 0 ? "https://html.duckduckgo.com" : "https://www.bing.com"); href = parsed.searchParams.get("uddg") || href; } catch {}
          if (!/^https?:\/\//i.test(href)) continue;
          const title = match[2].replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim().slice(0, 240);
          if (title && !results.some(item => item.url === href)) { results.push({ title, url: href, engine: sourceIndex === 0 ? "DuckDuckGo" : "Bing" }); count++; }
        }
      }
      return json({ query, engines: [...new Set(results.map(item => item.engine))], results });
    }
    if (url.pathname === "/api/ai/fetch") {
      if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
      if (!sessionCheck.ok && !authorized(request, env)) return json({ error: "Unauthorized." }, 401);
      let payload;
      try { payload = await request.json(); } catch { return json({ error: "Invalid JSON body." }, 400); }
      const validPublicUrl = value => {
        let u;
        try { u = new URL(value); } catch { return null; }
        if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) return null;
        const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
        if (!host || !host.includes(".") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".test") || host.endsWith(".example") || host.endsWith(".invalid") || host.endsWith(".onion") ||
          /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) return null;
        return u;
      };
      let target = validPublicUrl(payload.url);
      if (!target) return json({ error: "Only public HTTP(S) URLs are allowed." }, 400);
      try {
        let response;
        for (let hop = 0; hop < 4; hop++) {
          response = await fetch(target.href, { redirect: "manual", signal: AbortSignal.timeout(12000), headers: { "user-agent": "Mozilla/5.0 (compatible; OpenFishAI-Browser/2.16.1)", "accept": "text/html,text/plain;q=0.9" } });
          if (![301, 302, 303, 307, 308].includes(response.status)) break;
          const location = response.headers.get("location");
          if (!location || hop === 3) return json({ error: "Too many or invalid redirects." }, 502);
          target = validPublicUrl(new URL(location, target).href);
          if (!target) return json({ error: "Redirect target is not a public HTTP(S) URL." }, 400);
        }
        if (!response?.ok) return json({ error: "Source returned HTTP " + (response?.status || 502) }, 502);
        const type = response.headers.get("content-type") || "";
        if (!/text\/html|text\/plain|application\/xhtml/i.test(type)) return json({ error: "Unsupported source content type: " + type.slice(0, 100) }, 415);
        const html = (await response.text()).slice(0, 600000);
        const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300) || target.hostname;
        const text = html.replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim().slice(0, 16000);
        return json({ url: response.url || target.href, title, text });
      } catch (error) { return json({ error: "Source fetch failed: " + String(error.message || error).slice(0, 200) }, 502); }
    }
    if (url.pathname.startsWith("/api/v1/browser/")) {
      const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "Authorization, Content-Type, X-OpenFish-Session", "access-control-max-age": "86400", "cache-control": "no-store" };
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      if (!authorized(request, env)) return json({ error: "Unauthorized. Supply the OpenFish relay Bearer token." }, 401);
      const routes = { "/api/v1/browser/status": ["/cloud/status", "GET"], "/api/v1/browser/view": ["/cloud/view", "GET"], "/api/v1/browser/tabs": ["/cloud/tabs", "GET"], "/api/v1/browser/navigate": ["/cloud/navigate", "POST"], "/api/v1/browser/action": ["/cloud/action", "POST"], "/api/v1/browser/close": ["/cloud/close", "POST"] };
      const route = routes[url.pathname];
      if (!route) return json({ error: "Browser API route not found." }, 404);
      if (request.method !== route[1]) return json({ error: "Method not allowed." }, 405);
      let body;
      if (request.method === "POST") {
        const raw = await request.text();
        if (raw.length > 16000) return json({ error: "Request too large." }, 413);
        body = raw || "{}";
      }
      const response = await relayStub(env).fetch(new Request("https://relay.internal" + route[0], { method: request.method, headers: { "content-type": "application/json", "x-openfish-session": request.headers.get("x-openfish-session") || "" }, body }));
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(cors)) headers.set(key, value);
      headers.set("x-openfish-version", VERSION);
      return new Response(response.body, { status: response.status, headers });
    }
    if (url.pathname.startsWith("/api/cloud-browser/")) {
      // First-party mobile UI: an authenticated owner session is sufficient.
      // External/plugin callers still need the Relay Bearer token. Never expose
      // the vault credential to browser JavaScript or require it in the page.
      if (!sessionIsOwner && !authorized(request, env)) return json({ error: "登录已失效，请重新登录管理后台。" }, 401);
      const allowed = new Set(["/api/cloud-browser/status", "/api/cloud-browser/view", "/api/cloud-browser/tabs", "/api/cloud-browser/navigate", "/api/cloud-browser/action", "/api/cloud-browser/close", "/api/cloud-browser/download", "/api/cloud-browser/downloads", "/api/cloud-browser/downloads/file", "/api/cloud-browser/downloads/remove"]);
      if (!allowed.has(url.pathname)) return json({ error: "Cloud browser route not found." }, 404);
      const readOnlyRoute = ["/api/cloud-browser/status", "/api/cloud-browser/view", "/api/cloud-browser/tabs", "/api/cloud-browser/downloads"].includes(url.pathname);
      if (readOnlyRoute && request.method !== "GET") return json({ error: "Method not allowed." }, 405);
      if (!readOnlyRoute && request.method !== "POST") return json({ error: "Method not allowed." }, 405);
      const body = request.method === "POST" ? await request.text() : "";
      if (body.length > 16000) return json({ error: "Request too large." }, 413);
      return relayStub(env).fetch(new Request("https://relay.internal/cloud" + url.pathname.slice("/api/cloud-browser".length), { method: request.method, headers: { "content-type": "application/json", "x-openfish-session": request.headers.get("x-openfish-session") || "" }, body: body || undefined }));
    }
    if (env.ASSETS && ["/app.css", "/workspace.css", "/app.js", "/ai-workbench.js", "/lotto-test.js", "/favicon.ico", "/manifest.webmanifest", "/sw.js", "/openfish-icon.svg"].includes(url.pathname)) return env.ASSETS.fetch(request);
    if (url.pathname === "/agent/connect") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({ error: "WebSocket upgrade required." }, 426);
      if (!authorized(request, env)) return json({ error: "Unauthorized relay agent." }, 401);
      return relayStub(env).fetch(new Request("https://relay.internal/connect", { headers: { Upgrade: "websocket" } }));
    }
    if (url.pathname === "/health" && request.method === "GET") {
      if (!authorized(request, env)) return json({ error: "Unauthorized." }, 401);
      return relayStub(env).fetch("https://relay.internal/status");
    }
    if (!authorized(request, env)) return json({ error: "Unauthorized. Supply the relay Bearer token." }, 401);
    const path = url.pathname;
    if (path === "/api/admin/relay-status") {
      if (request.method !== "GET") return json({ error: "Method not allowed." }, 405);
      return relayStub(env).fetch("https://relay.internal/status");
    }
    if (!ALLOWED_PATH(path)) return json({ error: "Relay path is not allowed." }, 404);
    if (path === "/mcp" && !["POST", "GET", "DELETE"].includes(request.method)) return json({ error: "MCP method not supported." }, 405);
    if (path !== "/mcp" && path !== "/health" && !["GET", "POST"].includes(request.method)) return json({ error: "Method not allowed." }, 405);
    if (path === "/api/admin/status" || path === "/api/admin/events" || path === "/api/browser/sessions") {
      if (request.method !== "GET") return json({ error: "Method not allowed." }, 405);
    }
    if (path === "/api/browser/sessions" && request.method !== "GET" && request.method !== "POST") return json({ error: "Method not allowed." }, 405);
    let body = "";
    if (request.method !== "GET" && request.method !== "HEAD") {
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > MAX_BODY_BYTES) return json({ error: "Request body exceeds 512 KB relay limit." }, 413);
      body = bytesToBase64(new Uint8Array(bytes));
    }
    const payload = { path: url.pathname + url.search, method: request.method, headers: safeHeaders(request), bodyBase64: body };
    const response = await relayStub(env).fetch(new Request("https://relay.internal/proxy", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
    }));
    if (!response.ok) return response;
    const result = await response.json();
    const bytes = result.bodyBase64 ? Uint8Array.from(atob(result.bodyBase64), c => c.charCodeAt(0)) : null;
    const headers = new Headers(result.headers || {});
    headers.set("cache-control", "no-store");
    headers.set("x-content-type-options", "nosniff");
    return new Response(bytes, { status: result.status || 502, headers });
  }
};

export class OpenFishAuth {
  constructor(ctx, env) { this.ctx = ctx; this.migrationSecret = env.OPENFISH_MIGRATION_SECRET || ""; }
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/_internal/import-legacy-identity" && request.method === "POST") {
      const supplied = request.headers.get("x-openfish-internal-migration-secret") || "";
      const expected = this.migrationSecret;
      if (expected.length < 32 || expected.length > 4096 || !constantTimeEqual(supplied, expected)) return json({ error: "Migration authorization required.", reason: expected.length < 32 || expected.length > 4096 ? "relay_secret_missing" : supplied.length < 32 || supplied.length > 4096 ? "forwarded_secret_missing" : "secret_mismatch" }, 401);
      let body;
      try { body = await request.json(); } catch { return json({ error: "Invalid migration payload." }, 400); }
      try {
        const result = await importLegacyIdentityRecord(this.ctx, body);
        return json({ ok: true, ...result }, ["migration_conflict", "existing_admin_conflict"].includes(result.status) ? 409 : 200);
      } catch (error) {
        return json({ error: String(error?.message || error).slice(0, 200) }, 400);
      }
    }
    const allowed = new Set(["/auth/bootstrap", "/auth/recover", "/auth/login", "/auth/logout", "/auth/me", "/auth/validate", "/auth/password"]);
    if (path === "/auth/bootstrap-status" && request.method === "GET") {
      const valid = value => typeof value === "string" && value.length >= 32 && value.length <= 4096;
      const bootstrap = request.headers.get("x-openfish-internal-bootstrap-secret") || "";
      const recovery = request.headers.get("x-openfish-internal-recovery-secret") || "";
      return json({
        ok: true,
        workerBootstrapBindingPresent: request.headers.get("x-openfish-internal-bootstrap-present") === "1",
        bootstrapSecretForwarded: valid(bootstrap),
        bootstrapSecretConfigured: valid(bootstrap),
        bootstrapSecretState: valid(bootstrap) ? "valid" : "missing",
        recoverySecretConfigured: valid(recovery),
        administratorInitialized: Boolean(await this.ctx.storage.get("auth:user")),
        migrationMarkerPresent: Boolean(await this.ctx.storage.get("migration:legacy-identity:v1")),
        checkedAt: new Date().toISOString()
      });
    }
    if (!allowed.has(path)) return json({ error: "Not found." }, 404);
    return handleAuthVaultRoute(request, this.ctx, {});
  }
}

export class OpenFishRelay {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.pending = new Map(); this.cloudLocks = new Map(); this.maxPending = 32; this.requestTimeoutMs = 45000;
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/_internal/legacy-identity" && request.method === "POST") {
      const supplied = request.headers.get("x-openfish-internal-migration-secret") || "";
      const expected = this.env.OPENFISH_MIGRATION_SECRET || "";
      if (expected.length < 32 || expected.length > 4096 || !constantTimeEqual(supplied, expected)) return json({ error: "Migration authorization required.", reason: expected.length < 32 || expected.length > 4096 ? "relay_secret_missing" : supplied.length < 32 || supplied.length > 4096 ? "forwarded_secret_missing" : "secret_mismatch" }, 401);
      const admin = await this.ctx.storage.get("auth:user") || null;
      return json({ admin });
    }
    const identityPaths = new Set(["/auth/bootstrap", "/auth/recover", "/auth/login", "/auth/logout", "/auth/me", "/auth/validate", "/auth/password"]);
    const sharedAuthEnabled = this.env.OPENFISH_SHARED_AUTH_ENABLED === "true";
    if (identityPaths.has(url.pathname) && sharedAuthEnabled) {
      if (!this.env.OPENFISH_AUTH) return json({ error: "Shared administrator authentication is unavailable; refusing local fallback." }, 503);
      return this.env.OPENFISH_AUTH.getByName("global").fetch(request);
    }
    if (url.pathname === "/auth/bootstrap-status" && request.method === "GET" && sharedAuthEnabled) {
      if (!this.env.OPENFISH_AUTH) return json({ error: "Shared administrator authentication is unavailable." }, 503);
      const authStatus = await this.env.OPENFISH_AUTH.getByName("global").fetch(new Request("https://auth.internal/auth/bootstrap-status", { headers: {
        "x-openfish-internal-bootstrap-secret": request.headers.get("x-openfish-internal-bootstrap-secret") || "",
        "x-openfish-internal-bootstrap-present": request.headers.get("x-openfish-internal-bootstrap-present") || "0",
        "x-openfish-internal-recovery-secret": request.headers.get("x-openfish-internal-recovery-secret") || ""
      }}));
      const status = await authStatus.json();
      const vaultKeyPresent = typeof this.env.OPENFISH_VAULT_KEY === "string" && this.env.OPENFISH_VAULT_KEY.length >= 32 && this.env.OPENFISH_VAULT_KEY.length <= 4096;
      return json({ ...status, workerVaultBindingPresent: vaultKeyPresent, vaultKeyConfigured: vaultKeyPresent, vaultDataPresent: Boolean(await this.ctx.storage.get("vault:encrypted")) }, authStatus.status);
    }
    const localAuthOptions = sharedAuthEnabled ? {
      getSession: async currentRequest => {
        if (!this.env.OPENFISH_AUTH) return null;
        const response = await this.env.OPENFISH_AUTH.getByName("global").fetch(new Request("https://auth.internal/auth/validate", {
          method: "POST", headers: { cookie: currentRequest.headers.get("cookie") || "" }
        }));
        if (!response.ok) return null;
        const result = await response.json();
        return result.ok ? { record: { username: result.username, role: result.role } } : null;
      }
    } : {};
    const localAuthResponse = await handleAuthVaultRoute(request, this.ctx, this.env, localAuthOptions);
    if (localAuthResponse) return localAuthResponse;
    if (url.pathname.startsWith("/cloud/")) return this.withCloudSessionLock(request);
    if (url.pathname === "/connect") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("WebSocket required", { status: 426 });
      for (const socket of this.ctx.getWebSockets()) {
        const attachment = socket.deserializeAttachment() || {};
        if (attachment.role === "agent") { try { socket.close(1012, "Agent connection replaced"); } catch {} }
      }
      const pair = new WebSocketPair(); const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ role: "agent", connectedAt: Date.now(), protocol: "openfish-relay/1" });
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/status") {
      const agents = this.ctx.getWebSockets().filter(socket => (socket.deserializeAttachment() || {}).role === "agent");
      return json({ ok: true, version: VERSION, connected: agents.length > 0, agents: agents.length, protocol: "openfish-relay/1" });
    }
    if (url.pathname !== "/proxy" || request.method !== "POST") return new Response("Not found", { status: 404 });
    const agents = this.ctx.getWebSockets().filter(socket => (socket.deserializeAttachment() || {}).role === "agent");
    const agent = agents[agents.length - 1];
    if (!agent || agent.readyState !== WebSocket.OPEN) return json({ error: "Local OpenFish agent is offline. Start the relay agent." }, 503);
    if (this.pending.size >= this.maxPending) return json({ error: "Relay is busy. Retry shortly." }, 429);
    const payload = await request.json();
    const path = typeof payload.path === "string" ? payload.path.split("?")[0] : "";
    if (typeof payload.path !== "string" || payload.path.length > 2048 || !ALLOWED_PATH(path)) return json({ error: "Invalid relay path." }, 400);
    const requestId = crypto.randomUUID();
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.pending.delete(requestId); resolve(json({ error: "Local agent request timed out." }, 504)); }, this.requestTimeoutMs);
      this.pending.set(requestId, result => { clearTimeout(timer); resolve(json(result)); });
      try { agent.send(JSON.stringify({ type: "request", requestId, ...payload })); }
      catch { clearTimeout(timer); this.pending.delete(requestId); resolve(json({ error: "Could not send request to local agent." }, 502)); }
    });
  }

  async withCloudSessionLock(request) {
    const id = request.headers.get("x-openfish-session") || "";
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(id)) return json({ error: "A valid X-OpenFish-Session header is required." }, 400);
    const previous = this.cloudLocks.get(id) || Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    const queued = previous.then(() => current);
    this.cloudLocks.set(id, queued);
    await previous;
    try { return await this.handleCloudBrowser(request); }
    finally {
      release();
      if (this.cloudLocks.get(id) === queued) this.cloudLocks.delete(id);
    }
  }

  async handleCloudBrowser(request) {
    const url = new URL(request.url);
    const sessionId = request.headers.get("x-openfish-session") || "";
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(sessionId)) return new Response(JSON.stringify({ error: "A valid X-OpenFish-Session header is required." }), { status: 400, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    const storageKey = key => "cloudBrowser:" + sessionId + ":" + key;
    const jsonResponse = (data, status = 200, extraHeaders = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extraHeaders } });
    // Optional self-hosted Playwright engine takes priority when both secrets are configured.
    // Cloudflare Browser Run remains the fallback, preserving existing deployments.
    if (this.env.BROWSER_ENGINE_URL && this.env.BROWSER_ENGINE_TOKEN) {
      const endpoint = new URL(url.pathname.slice("/cloud".length), this.env.BROWSER_ENGINE_URL.endsWith("/") ? this.env.BROWSER_ENGINE_URL : this.env.BROWSER_ENGINE_URL + "/");
      const method = url.pathname === "/cloud/status" || url.pathname === "/cloud/view" || url.pathname === "/cloud/tabs" || url.pathname === "/cloud/downloads" ? "GET" : "POST";
      const body = method === "POST" ? await request.text() : undefined;
      if (body && body.length > 16000) return jsonResponse({ error: "Request too large." }, 413);
      // File transfer may legitimately take longer; keep ordinary browser RPCs bounded.
      const upstreamTimeoutMs = url.pathname.startsWith("/cloud/download") ? 120000 : 45000;
      try {
        const upstream = await fetch(endpoint, {
          method,
          headers: { "authorization": "Bearer " + this.env.BROWSER_ENGINE_TOKEN, "x-openfish-session": sessionId, ...(body ? { "content-type": "application/json" } : {}) },
          body,
          signal: AbortSignal.timeout(upstreamTimeoutMs)
        });
        const headers = new Headers(upstream.headers);
        headers.set("cache-control", "no-store");
        headers.set("x-openfish-version", VERSION);
        return new Response(upstream.body, { status: upstream.status, headers });
      } catch (error) {
        return jsonResponse({ error: "Self-hosted browser engine unavailable: " + String(error?.message || error).slice(0, 250), code: "ENGINE_UNAVAILABLE" }, 502);
      }
    }
    if (["/cloud/download", "/cloud/downloads", "/cloud/downloads/file", "/cloud/downloads/remove"].includes(url.pathname)) return jsonResponse({ error: "Cloud downloads require the self-hosted Playwright engine. The configured Browser Run fallback does not expose a verified file-transfer API." }, 501);
    const validateTarget = raw => {
      let target;
      try { target = new URL(raw); } catch { throw new Error("请输入有效的网址"); }
      if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) throw new Error("仅允许公开 HTTP/HTTPS 网页地址");
      const host = target.hostname.toLowerCase().replace(/^\\[|\\]$/g, "").replace(/\\.$/, "");
      if (host === "localhost" || host === "metadata.google.internal" || [".localhost", ".local", ".internal", ".home.arpa", ".test", ".invalid", ".example"].some(suffix => host.endsWith(suffix))) throw new Error("出于安全原因，不能访问本机、内网或云元数据地址");
      const ipv4 = host.match(/^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/);
      if (ipv4) {
        const [a,b,c] = ipv4.slice(1).map(Number);
        if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168)) || (a === 192 && b === 88 && c === 99) || (a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) || (a === 203 && b === 0 && c === 113)) throw new Error("不能访问私有或保留 IP 地址");
      }
      if (host === "::" || host === "::1" || host.startsWith("fc") || host.startsWith("fd") || /^fe[89ab]/.test(host) || host.startsWith("ff") || host.startsWith("::ffff:") || host.startsWith("2001:db8:") || /^2001:0(?::|$)/.test(host) || /^2001:(10|20)(?::|$)/.test(host) || host.startsWith("2001:2:") || host.startsWith("2002:") || host.startsWith("64:ff9b:")) throw new Error("不能访问私有或保留 IPv6 地址");
      return target.toString();
    };
    const getBrowser = async () => {
      if (!this.env.BROWSER) throw new Error("Cloudflare Browser Run 尚未绑定。请检查 Worker Browser Binding。");
      let browser = null;
      const lastUsedAt = await this.ctx.storage.get(storageKey("cloudBrowserLastUsedAt"));
      if (lastUsedAt && Date.now() - Number(lastUsedAt) > 30 * 60 * 1000) {
        const expiredId = await this.ctx.storage.get(storageKey("cloudBrowserSessionId"));
        if (expiredId) { try { const expired = await connect(this.env.BROWSER, expiredId); await expired.close(); } catch {} }
        await this.ctx.storage.delete(storageKey("cloudBrowserSessionId"));
        await this.ctx.storage.delete(storageKey("cloudBrowserActiveTabIndex"));
      }
      const stored = await this.ctx.storage.get(storageKey("cloudBrowserSessionId"));
      if (stored) {
        try { browser = await connect(this.env.BROWSER, stored); }
        catch (error) {
          const detail = String(error?.message || error);
          // Do not discard a possibly live session or create another browser when
          // the Browser Rendering service is itself rate-limiting connections.
          if (/\b429\b|rate.?limit|too many requests/i.test(detail)) throw error;
          // Only a confirmed missing/expired session is safe to replace.
          if (!/\b404\b|not found|session.*(?:expired|invalid)/i.test(detail)) throw error;
          await this.ctx.storage.delete(storageKey("cloudBrowserSessionId"));
        }
      }
      if (!browser) {
        const acquired = await acquire(this.env.BROWSER);
        browser = await connect(this.env.BROWSER, acquired.sessionId);
        await this.ctx.storage.put(storageKey("cloudBrowserSessionId"), acquired.sessionId);
      }
      const pages = browser.contexts().flatMap(context => context.pages());
      let page = pages[Number(await this.ctx.storage.get(storageKey("cloudBrowserActiveTabIndex"))) || 0] || pages[0];
      if (!page) {
        const context = browser.contexts()[0] || await browser.newContext();
        page = await context.newPage();
        await this.ctx.storage.put(storageKey("cloudBrowserActiveTabIndex"), 0);
      }
      await page.setViewportSize({ width: 1280, height: 820 });
      const context = page.context();
      if (!guardedBrowserContexts.has(context)) {
        if (typeof context.routeWebSocket === "function") {
          context.routeWebSocket("**/*", socket => socket.close({ code: 1008, reason: "WebSocket access is disabled by OpenFish network policy." }));
        }
        await context.route("**/*", async route => {
          try { validateTarget(route.request().url()); await route.continue(); }
          catch { await route.abort("blockedbyclient").catch(() => {}); }
        });
        guardedBrowserContexts.add(context);
      }
      await this.ctx.storage.put(storageKey("cloudBrowserLastUsedAt"), Date.now());
      return { browser, page };
    };
    const snapshot = async page => {
      const details = await page.evaluate(() => ({
        title: document.title || "",
        url: location.href,
        text: (document.body?.innerText || "").slice(0, 12000),
        links: Array.from(document.querySelectorAll("a[href]")).slice(0, 35).map(a => ({ text: (a.innerText || a.getAttribute("aria-label") || "").trim().slice(0, 100), href: a.href })).filter(a => a.text && /^https?:/.test(a.href)),
        controls: Array.from(document.querySelectorAll("button,[role='button'],input,select,textarea")).filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; }).slice(0, 80).map(el => ({ tag: el.tagName.toLowerCase(), type: el.getAttribute("type") || "", label: (el.innerText || el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder") || el.value || "").trim().replace(/\s+/g, " ").slice(0, 100), disabled: Boolean(el.disabled) })),
        canGoBack: history.length > 1
      }));
      const shot = await page.screenshot({ type: "jpeg", quality: 62, fullPage: false });
      return { ...details, screenshot: bytesToBase64(new Uint8Array(shot)), screenshotType: "image/jpeg" };
    };
    if (url.pathname === "/cloud/tabs") {
      let browser;
      try {
        const connected = await getBrowser(); browser = connected.browser;
        const pages = browser.contexts().flatMap(context => context.pages());
        const activeIndex = pages.indexOf(connected.page);
        const tabs = await Promise.all(pages.map(async (tab, index) => ({ index, active: index === activeIndex, title: await tab.title().catch(() => ""), url: tab.url() })));
        return jsonResponse({ ok: true, tabs, activeIndex });
      } catch (error) { return jsonResponse({ error: String(error?.message || error).slice(0, 500) }, 502); }
      finally { if (browser) { try { await browser.disconnect(); } catch {} } }
    }
    if (url.pathname === "/cloud/view") {
      let browser;
      try {
        const connected = await getBrowser(); browser = connected.browser;
        const tabs = await Promise.all(browser.contexts().flatMap(context => context.pages()).map(async (tab, index) => ({ index, active: tab === connected.page, title: await tab.title().catch(() => ""), url: tab.url() })));
        return jsonResponse({ ok: true, ...(await snapshot(connected.page)), tabs, activeIndex: tabs.findIndex(tab => tab.active) });
      } catch (error) { return jsonResponse({ error: String(error?.message || error).slice(0, 500) }, 502); }
      finally { if (browser) { try { await browser.disconnect(); } catch {} } }
    }
    if (url.pathname === "/cloud/status") {
      const id = await this.ctx.storage.get(storageKey("cloudBrowserSessionId"));
      if (!id) return jsonResponse({ ok: true, connected: false, provider: "Cloudflare Browser Run", version: VERSION });
      try {
        const browser = await connect(this.env.BROWSER, id);
        const pages = browser.contexts().flatMap(context => context.pages());
        const active = pages[Number(await this.ctx.storage.get(storageKey("cloudBrowserActiveTabIndex"))) || 0] || pages[0];
        const current = active ? await active.url() : "";
        await browser.disconnect();
        return jsonResponse({ ok: true, connected: true, currentUrl: current, provider: "Cloudflare Browser Run", version: VERSION });
      } catch {
        await this.ctx.storage.delete(storageKey("cloudBrowserSessionId"));
        return jsonResponse({ ok: true, connected: false, provider: "Cloudflare Browser Run", version: VERSION });
      }
    }
    if (url.pathname === "/cloud/close") {
      const id = await this.ctx.storage.get(storageKey("cloudBrowserSessionId"));
      if (id) { try { const browser = await connect(this.env.BROWSER, id); await browser.close(); } catch {} }
      await this.ctx.storage.delete(storageKey("cloudBrowserSessionId"));
      await this.ctx.storage.delete(storageKey("cloudBrowserActiveTabIndex"));
      await this.ctx.storage.delete(storageKey("cloudBrowserLastUsedAt"));
      return jsonResponse({ ok: true, closed: true });
    }
    let payload = {};
    try { payload = await request.json(); } catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
    let browser;
    try {
      const connected = await getBrowser();
      browser = connected.browser;
      let page = connected.page;
      if (url.pathname === "/cloud/navigate") {
        const target = validateTarget(payload.url);
        await page.goto(target, { waitUntil: "domcontentloaded", timeout: 25000 });
      } else if (url.pathname === "/cloud/action") {
        const action = payload.action;
        if (action === "newTab") {
          const context = page.context();
          page = await context.newPage();
          await page.setViewportSize({ width: 1280, height: 820 });
          if (payload.url) {
            const target = validateTarget(payload.url);
            await page.goto(target, { waitUntil: "domcontentloaded", timeout: 25000 });
          }
          await this.ctx.storage.put(storageKey("cloudBrowserActiveTabIndex"), context.pages().indexOf(page));
        } else if (action === "switchTab") {
          const pages = browser.contexts().flatMap(context => context.pages());
          const index = Number(payload.index);
          if (!Number.isInteger(index) || index < 0 || index >= pages.length) throw new Error("标签页编号无效");
          page = pages[index];
          await this.ctx.storage.put(storageKey("cloudBrowserActiveTabIndex"), index);
        } else if (action === "closeTab") {
          const pages = browser.contexts().flatMap(context => context.pages());
          const index = payload.index === undefined ? pages.indexOf(page) : Number(payload.index);
          if (!Number.isInteger(index) || index < 0 || index >= pages.length) throw new Error("标签页编号无效");
          const previouslyActive = page;
          await pages[index].close();
          const remaining = browser.contexts().flatMap(context => context.pages());
          page = remaining.includes(previouslyActive) ? previouslyActive : (remaining[Math.min(index, remaining.length - 1)] || await (browser.contexts()[0] || await browser.newContext()).newPage());
          await page.setViewportSize({ width: 1280, height: 820 });
          await this.ctx.storage.put(storageKey("cloudBrowserActiveTabIndex"), Math.max(0, browser.contexts().flatMap(context => context.pages()).indexOf(page)));
        } else if (action === "back") await page.goBack({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => null);
        else if (action === "forward") await page.goForward({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => null);
        else if (action === "reload") await page.reload({ waitUntil: "domcontentloaded", timeout: 20000 });
        else if (action === "click") {
          const x = Number(payload.x), y = Number(payload.y);
          if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 1280 || y > 820) throw new Error("点击坐标无效");
          await page.mouse.click(x, y);
          await new Promise(resolve => setTimeout(resolve, 700));
        } else if (action === "clickText") {
          const label = String(payload.text || "").trim().slice(0, 100);
          if (!label) throw new Error("按钮名称不能为空");
        if (/购买|投注|支付|付款|确认|提交|删除|清空|구매|구입|결제|제출|삭제|확인/i.test(label) ||
            !/生成|推荐|筛选|查询|搜索|打开|切换|下一组|上一组|查看|详情|历史|号码池|返回|刷新|생성|추천|조회|검색|열기|다음|이전/i.test(label)) {
          throw new Error("安全模式已阻止此按钮。测试中心只允许生成、查询、切换和查看类操作。");
        }
          const matches = await page.getByRole("button", { name: label, exact: true }).all();
          const visible = [];
          for (const match of matches) if (await match.isVisible().catch(() => false) && await match.isEnabled().catch(() => false)) visible.push(match);
          if (visible.length !== 1) throw new Error(visible.length ? "找到多个同名按钮，请通过截图手动选择。" : "没有找到唯一且可用的同名按钮。");
          await visible[0].click({ timeout: 8000 });
          await page.waitForTimeout(700);
        } else if (action === "type") {
          const value = String(payload.text || "");
          if (!value || value.length > 500) throw new Error("输入内容不能为空且不能超过 500 字");
          await page.keyboard.type(value, { delay: 15 });
        } else if (action === "press") {
          const key = String(payload.key || "");
          if (!["Enter", "Tab", "Escape", "Backspace", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageDown", "PageUp", "Home", "End"].includes(key)) throw new Error("不支持此按键");
          await page.keyboard.press(key);
        } else if (action === "scroll") {
          const delta = Math.max(-1200, Math.min(1200, Number(payload.deltaY) || 600));
          await page.evaluate(y => window.scrollBy(0, y), delta);
        } else if (action === "clickLink") {
          const target = validateTarget(payload.url);
          await page.goto(target, { waitUntil: "domcontentloaded", timeout: 25000 });
        } else throw new Error("不支持的浏览器操作");
      }
      const result = await snapshot(page);
      const tabs = await Promise.all(browser.contexts().flatMap(context => context.pages()).map(async (tab, index) => ({ index, active: tab === page, title: await tab.title().catch(() => ""), url: tab.url() })));
      return jsonResponse({ ok: true, ...result, tabs, activeIndex: tabs.findIndex(tab => tab.active) });
    } catch (error) {
      const detail = String(error?.message || error);
      const rateLimited = Number(error?.status) === 429 || /\b429\b|rate.?limit|too many requests/i.test(detail);
      let browserLimits = null;
      if (rateLimited) {
        try {
          const limits = await playwright.limits();
          browserLimits = {
            activeSessionCount: Array.isArray(limits?.activeSessions) ? limits.activeSessions.length : null,
            maxConcurrentSessions: Number.isFinite(limits?.maxConcurrentSessions) ? limits.maxConcurrentSessions : null,
            allowedBrowserAcquisitions: Number.isFinite(limits?.allowedBrowserAcquisitions) ? limits.allowedBrowserAcquisitions : null,
            timeUntilNextAllowedBrowserAcquisition: Number.isFinite(limits?.timeUntilNextAllowedBrowserAcquisition) ? limits.timeUntilNextAllowedBrowserAcquisition : null
          };
        } catch (diagnosticError) {
          browserLimits = { diagnosticError: String(diagnosticError?.message || diagnosticError).slice(0, 180) };
        }
      }
      const retryAfter = Number(error?.headers?.get?.("Retry-After") || error?.retryAfter || 0);
      const retrySeconds = retryAfter > 0 && retryAfter < 3600 ? retryAfter : 60;
      return jsonResponse({
        error: rateLimited ? "Cloudflare Browser Run 返回 429 限流。" : detail.slice(0, 500),
        code: rateLimited ? "BROWSER_LIMIT" : "BROWSER_ERROR",
        upstreamStatus: Number.isInteger(error?.status) ? error.status : null,
        retryAfterSeconds: retrySeconds,
        browserLimits
      }, rateLimited ? 429 : 502, rateLimited ? { "retry-after": String(retrySeconds) } : {});
    } finally {
      if (browser) { try { await browser.disconnect(); } catch {} }
    }
  }

  async webSocketMessage(socket, message) {
    const attachment = socket.deserializeAttachment() || {};
    if (attachment.role !== "agent" || typeof message !== "string" || message.length > 800000) return;
    let data; try { data = JSON.parse(message); } catch { return; }
    if (data.type === "heartbeat") { socket.send(JSON.stringify({ type: "heartbeat_ack", at: Date.now() })); return; }
    if (data.type !== "response" || typeof data.requestId !== "string") return;
    const complete = this.pending.get(data.requestId); if (!complete) return;
    this.pending.delete(data.requestId);
    const status = Number.isInteger(data.status) && data.status >= 100 && data.status <= 599 ? data.status : 502;
    const headers = {};
    for (const name of ["content-type", "mcp-session-id"]) if (typeof data.headers?.[name] === "string") headers[name] = data.headers[name].slice(0, 2048);
    const bodyBase64 = typeof data.bodyBase64 === "string" && data.bodyBase64.length <= 700000 ? data.bodyBase64 : "";
    complete({ status, headers, bodyBase64 });
  }
  async webSocketClose(socket) { try { socket.close(); } catch {} }
  async webSocketError(socket) { try { socket.close(1011, "Relay socket error"); } catch {} }
}