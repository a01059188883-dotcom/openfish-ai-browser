const COOKIE = "__Host-openfish_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PASSWORD_ITERATIONS = 100000; // Cloudflare Workers WebCrypto PBKDF2 iteration ceiling.
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const BACKUP_ITERATIONS = 100000; // Keep backup KDF within the same Workers WebCrypto limit.
const encoder = new TextEncoder();
const BACKUP_AAD = encoder.encode("OpenFish encrypted vault backup v1");

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers } });
}
function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function fromBase64url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(normalized + "=".repeat((4 - normalized.length % 4) % 4)), char => char.charCodeAt(0));
}
function randomToken(size = 32) {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}
async function sha256(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}
async function hex(bytes) {
  return [...bytes].map(value => value.toString(16).padStart(2, "0")).join("");
}
async function passwordHash(password, salt, iterations = PASSWORD_ITERATIONS) {
  const material = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, material, 256);
  return new Uint8Array(bits);
}
function constantTimeEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a[i] ^ b[i];
  return mismatch === 0;
}
function cookieValue(request) {
  const raw = request.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === COOKIE) return value.join("=");
  }
  return "";
}
function cookieHeader(token, maxAge = SESSION_TTL_MS / 1000) {
  return token
    ? `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`
    : `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}
function safeOrigin(request) {
  const origin = request.headers.get("origin");
  return !origin || origin === new URL(request.url).origin;
}
function cleanUsername(value) {
  return String(value || "").trim().toLowerCase().slice(0, 64);
}
function clientAddress(request) {
  return request.headers.get("cf-connecting-ip") || "unknown";
}
function validSecret(value) {
  return typeof value === "string" && value.length >= 32 && value.length <= 4096;
}
function secretState(value) {
  if (typeof value !== "string" || value.length === 0) return "missing";
  if (value.length < 32) return "too_short";
  if (value.length > 4096) return "too_long";
  return "valid";
}
async function audit(ctx, action, username = "admin") {
  const key = "audit:" + Date.now() + ":" + randomToken(6);
  await ctx.storage.put(key, { at: new Date().toISOString(), action, username });
  const rows = await ctx.storage.list({ prefix: "audit:" });
  if (rows.size > 200) {
    const keys = [...rows.keys()].sort().slice(0, rows.size - 200);
    if (keys.length) await ctx.storage.delete(keys);
  }
}
async function sessionRecord(ctx, request) {
  const token = cookieValue(request);
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
  const key = "session:" + await hex(await sha256(token));
  const record = await ctx.storage.get(key);
  if (!record || record.expiresAt <= Date.now()) {
    if (record) await ctx.storage.delete(key);
    return null;
  }
  return { key, record };
}
async function vaultKey(env) {
  if (!validSecret(env.OPENFISH_VAULT_KEY)) throw new Error("Cloud vault is not configured. Set OPENFISH_VAULT_KEY as a Cloudflare Worker secret.");
  return crypto.subtle.importKey("raw", await sha256(env.OPENFISH_VAULT_KEY), "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function readVault(ctx, env) {
  const stored = await ctx.storage.get("vault:encrypted");
  if (!stored) return {};
  const key = await vaultKey(env);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64url(stored.iv) }, key, fromBase64url(stored.data));
  return JSON.parse(new TextDecoder().decode(plain));
}
async function encryptedVaultRecord(env, secrets) {
  const key = await vaultKey(env);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const plain = encoder.encode(JSON.stringify(secrets));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain);
  return { iv: base64url(iv), data: base64url(new Uint8Array(encrypted)), updatedAt: Date.now() };
}
async function writeVault(ctx, env, secrets) {
  await ctx.storage.put("vault:encrypted", await encryptedVaultRecord(env, secrets));
}

async function backupKey(passphrase, salt) {
  const material = await crypto.subtle.importKey("raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: BACKUP_ITERATIONS }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
function validVaultPayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const allowed = ["OPENFISH_RELAY_TOKEN", "BROWSER_ENGINE_TOKEN", "BROWSER_ENGINE_URL", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"];
  if (Object.keys(value).some(key => !allowed.includes(key))) return false;
  for (const name of allowed) {
    if (value[name] === undefined) continue;
    if (name === "BROWSER_ENGINE_URL") {
      try { const parsed = new URL(value[name]); if (parsed.protocol !== "https:" || parsed.username || parsed.password || value[name] !== parsed.origin) return false; } catch { return false; }
    } else if (!validSecret(value[name])) return false;
  }
  return true;
}
async function createVaultBackup(secrets, passphrase) {
  const salt = new Uint8Array(16); crypto.getRandomValues(salt);
  const iv = new Uint8Array(12); crypto.getRandomValues(iv);
  const key = await backupKey(passphrase, salt);
  const plain = encoder.encode(JSON.stringify({ schema: "openfish-vault-backup", version: 1, exportedAt: new Date().toISOString(), secrets }));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: BACKUP_AAD }, key, plain);
  return { schema: "openfish-vault-backup", version: 1, kdf: "PBKDF2-SHA-256", iterations: BACKUP_ITERATIONS, cipher: "AES-256-GCM", salt: base64url(salt), iv: base64url(iv), data: base64url(new Uint8Array(data)) };
}
async function openVaultBackup(backup, passphrase) {
  if (!backup || typeof backup !== "object" || backup.schema !== "openfish-vault-backup" || backup.version !== 1 ||
      backup.kdf !== "PBKDF2-SHA-256" || backup.iterations !== BACKUP_ITERATIONS || backup.cipher !== "AES-256-GCM" ||
      typeof backup.salt !== "string" || typeof backup.iv !== "string" || typeof backup.data !== "string" ||
      backup.salt.length > 64 || backup.iv.length > 32 || backup.data.length > 90000) throw new Error("备份文件格式无效或版本不受支持。");
  const salt = fromBase64url(backup.salt), iv = fromBase64url(backup.iv), data = fromBase64url(backup.data);
  if (salt.length !== 16 || iv.length !== 12 || data.length < 17 || data.length > 65536) throw new Error("备份文件大小或加密参数无效。");
  const key = await backupKey(passphrase, salt);
  let plain;
  try { plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: BACKUP_AAD }, key, data); }
  catch { throw new Error("备份解密失败：口令错误或文件已损坏。"); }
  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(plain)); } catch { throw new Error("备份内容无法解析。"); }
  if (payload?.schema !== "openfish-vault-backup" || payload.version !== 1 || !validVaultPayload(payload.secrets)) throw new Error("备份内容结构无效，未修改现有密钥库。");
  return payload.secrets;
}

function publicVault(secrets) {
  return Object.fromEntries(["OPENFISH_RELAY_TOKEN", "BROWSER_ENGINE_TOKEN", "BROWSER_ENGINE_URL", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"].map(name => [
    name,
    secrets[name] ? { configured: true, masked: name.endsWith("_URL") ? secrets[name].replace(/^(https?:\/\/)[^/]+/, "$1••••") : "••••••••" + secrets[name].slice(-4) } : { configured: false, masked: "" }
  ]));
}

export async function readLegacyMigration(ctx, env) {
  const admin = await ctx.storage.get("auth:user") || null;
  const encrypted = await ctx.storage.get("vault:encrypted");
  const vaultSecrets = encrypted ? await readVault(ctx, env) : null;
  return { admin, vaultSecrets };
}

export async function validateCloudSession(ctx, request) {
  const found = await sessionRecord(ctx, request);
  return found ? { ok: true, username: found.record.username } : { ok: false };
}

export async function handleAuthVaultRoute(request, ctx, env) {
  // Prefer secrets forwarded by the trusted Worker entry point. These headers
  // are created from Worker bindings, not copied from the public request.
  env = {
    ...env,
    OPENFISH_BOOTSTRAP_SECRET: request.headers.get("x-openfish-internal-bootstrap-secret") || env.OPENFISH_BOOTSTRAP_SECRET,
    OPENFISH_VAULT_KEY: request.headers.get("x-openfish-internal-vault-key") || env.OPENFISH_VAULT_KEY,
    OPENFISH_ADMIN_RECOVERY_SECRET: request.headers.get("x-openfish-internal-recovery-secret") || env.OPENFISH_ADMIN_RECOVERY_SECRET,
    OPENFISH_MIGRATION_SECRET: request.headers.get("x-openfish-internal-migration-secret") || env.OPENFISH_MIGRATION_SECRET
  };
  const url = new URL(request.url);
  const path = url.pathname;
  if (!path.startsWith("/auth/")) return null;
  // Safe bootstrap diagnostics: expose configuration presence only, never secret values.
  if (path === "/auth/bootstrap-status" && request.method === "GET") {
    return json({
      ok: true,
      workerBootstrapBindingPresent: request.headers.get("x-openfish-internal-bootstrap-present") === "1",
      workerVaultBindingPresent: request.headers.get("x-openfish-internal-vault-present") === "1",
      bootstrapSecretForwarded: validSecret(request.headers.get("x-openfish-internal-bootstrap-secret")),
      vaultKeyForwarded: validSecret(request.headers.get("x-openfish-internal-vault-key")),
      bootstrapSecretConfigured: validSecret(env.OPENFISH_BOOTSTRAP_SECRET),
      vaultKeyConfigured: validSecret(env.OPENFISH_VAULT_KEY),
      bootstrapSecretState: secretState(env.OPENFISH_BOOTSTRAP_SECRET),
      vaultKeyState: secretState(env.OPENFISH_VAULT_KEY),
      bootstrapForwardedState: secretState(request.headers.get("x-openfish-internal-bootstrap-secret")),
      vaultForwardedState: secretState(request.headers.get("x-openfish-internal-vault-key")),
      administratorInitialized: Boolean(await ctx.storage.get("auth:user")),
      vaultDataPresent: Boolean(await ctx.storage.get("vault:encrypted")),
      checkedAt: new Date().toISOString()
    });
  }
  if (["/auth/bootstrap", "/auth/recover", "/auth/login", "/auth/logout", "/auth/vault", "/auth/vault/backup", "/auth/password"].includes(path) && request.method !== "GET" &&
      (!request.headers.get("origin") || !safeOrigin(request))) return json({ error: "Same-origin request required." }, 403);
  const readJson = async (maxBytes = 8192) => {
    const length = Number(request.headers.get("content-length") || 0);
    if (Number.isFinite(length) && length > maxBytes) throw new Error("Request body too large.");
    if (!request.body) throw new Error("Invalid JSON body.");
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error("Request body too large.");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    let data;
    try { data = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Error("Invalid JSON body."); }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid JSON body.");
    return data;
  };

  if (path === "/auth/migrate-import" && request.method === "POST") {
    const supplied = request.headers.get("x-openfish-internal-migration-secret") || "";
    if (!validSecret(env.OPENFISH_MIGRATION_SECRET) || !constantTimeEqual(encoder.encode(supplied), encoder.encode(env.OPENFISH_MIGRATION_SECRET))) return json({ error: "Migration authorization required." }, 401);
    let body;
    try { body = await readJson(100 * 1024); } catch (error) { return json({ error: error.message }, 400); }
    const source = String(body.source || "");
    const legacy = body.legacy;
    if (!["production", "preview"].includes(source) || !legacy || typeof legacy !== "object") return json({ error: "Invalid migration source or payload." }, 400);
    const user = legacy.admin;
    const vaultSecrets = legacy.vaultSecrets;
    if (user && (typeof user.username !== "string" || typeof user.salt !== "string" || typeof user.passwordHash !== "string" || !Number.isInteger(user.iterations) || user.iterations < 1 || user.iterations > PASSWORD_ITERATIONS || user.role !== "owner")) return json({ error: "Legacy administrator record is invalid." }, 400);
    if (vaultSecrets !== null && vaultSecrets !== undefined && !validVaultPayload(vaultSecrets)) return json({ error: "Legacy vault contents are invalid." }, 400);
    const marker = "migration:legacy:" + source;
    const previous = await ctx.storage.get(marker);
    if (previous) return json({ ok: true, repeated: true, source, administrator: previous.administrator, vault: previous.vault });
    if (source === "preview" && !(await ctx.storage.get("migration:legacy:production"))) return json({ error: "Production legacy migration must complete before preview migration." }, 409);
    const result = await ctx.storage.transaction(async tx => {
      const already = await tx.get(marker);
      if (already) return { repeated: true, administrator: already.administrator, vault: already.vault };
      const existingAdmin = await tx.get("auth:user");
      const existingVault = await tx.get("vault:encrypted");
      let administrator = existingAdmin ? "preserved-existing" : "not-present";
      let vaultResult = existingVault ? "preserved-existing" : "not-present";
      if (!existingAdmin && user) { await tx.put("auth:user", user); administrator = "imported"; }
      if (!existingVault && vaultSecrets) { await tx.put("vault:encrypted", await encryptedVaultRecord(env, vaultSecrets)); vaultResult = "imported-and-reencrypted"; }
      await tx.put(marker, { source, at: new Date().toISOString(), administrator, vault: vaultResult });
      return { repeated: false, administrator, vault: vaultResult };
    });
    try { await audit(ctx, "auth.legacy.migrated", source); } catch {}
    return json({ ok: true, source, ...result });
  }

  if (path === "/auth/bootstrap" && request.method === "POST") {
    let body;
    try { body = await readJson(); } catch (error) { return json({ error: error.message }, 400); }
    if (!validSecret(env.OPENFISH_BOOTSTRAP_SECRET)) return json({ error: "First-run bootstrap is disabled. Configure OPENFISH_BOOTSTRAP_SECRET in Cloudflare Worker secrets first." }, 503);
    if (!validSecret(body.bootstrapSecret) || !constantTimeEqual(encoder.encode(body.bootstrapSecret), encoder.encode(env.OPENFISH_BOOTSTRAP_SECRET))) return json({ error: "Invalid bootstrap authorization." }, 401);
    if (await ctx.storage.get("auth:user")) return json({ error: "Administrator account has already been initialized." }, 409);
    const username = cleanUsername(body.username);
    const password = String(body.password || "");
    if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(username)) return json({ error: "Username must be 3–64 characters: a-z, 0-9, dot, underscore or hyphen." }, 400);
    if (password.length < 14 || password.length > 256) return json({ error: "Use a unique password with at least 14 characters." }, 400);
    if (!validSecret(env.OPENFISH_VAULT_KEY)) return json({ error: "Cloud vault encryption is not configured. Set OPENFISH_VAULT_KEY before bootstrap." }, 503);
    const salt = new Uint8Array(16);
    let digest;
    try {
      crypto.getRandomValues(salt);
      digest = await passwordHash(password, salt);
    } catch (error) {
      return json({ error: "管理员密码加密失败（password_hash）：" + String(error?.message || error).slice(0, 180) }, 500);
    }
    try {
      await ctx.storage.put("auth:user", { username, salt: base64url(salt), passwordHash: base64url(digest), iterations: PASSWORD_ITERATIONS, createdAt: Date.now(), role: "owner" });
    } catch (error) {
      return json({ error: "管理员账号写入存储失败（storage_put）：" + String(error?.message || error).slice(0, 180) }, 500);
    }
    // Account creation is authoritative once the record is stored. Audit logging
    // must never turn a successful bootstrap into a misleading HTTP 500.
    try { await audit(ctx, "admin.bootstrap", username); } catch {}
    return json({ ok: true, initialized: true, message: "Administrator created. Remove OPENFISH_BOOTSTRAP_SECRET from Worker secrets after first login." }, 201);
  }

  if (path === "/auth/recover" && request.method === "POST") {
    let body;
    try { body = await readJson(); } catch (error) { return json({ error: error.message }, 400); }
    const supplied = String(body.recoverySecret || "");
    const nextPassword = String(body.newPassword || "");
    const username = cleanUsername(body.username);
    if (!validSecret(env.OPENFISH_ADMIN_RECOVERY_SECRET)) return json({ error: "管理员恢复功能尚未配置。请在 Cloudflare Worker Secrets 中设置 OPENFISH_ADMIN_RECOVERY_SECRET。" }, 503);
    const recoveryRateKey = "recovery-rate:" + await hex(await sha256(clientAddress(request)));
    const recoveryNow = Date.now();
    let recoveryRate = await ctx.storage.get(recoveryRateKey) || { count: 0, resetAt: recoveryNow + LOGIN_WINDOW_MS };
    if (recoveryRate.resetAt <= recoveryNow) recoveryRate = { count: 0, resetAt: recoveryNow + LOGIN_WINDOW_MS };
    if (recoveryRate.count >= MAX_LOGIN_ATTEMPTS) return json({ error: "恢复尝试次数过多，请 15 分钟后重试。" }, 429, { "retry-after": String(Math.ceil((recoveryRate.resetAt - recoveryNow) / 1000)) });
    const secretMatches = validSecret(supplied) && constantTimeEqual(encoder.encode(supplied), encoder.encode(env.OPENFISH_ADMIN_RECOVERY_SECRET));
    if (!secretMatches) {
      recoveryRate.count++;
      await ctx.storage.put(recoveryRateKey, recoveryRate, { expirationTtl: Math.ceil(LOGIN_WINDOW_MS / 1000) });
      await audit(ctx, "auth.recovery.failed", username || "unknown");
      return json({ error: "恢复授权口令不正确。" }, 401);
    }
    const recoveryFingerprint = await sha256(supplied);
    const usedFingerprint = await ctx.storage.get("auth:recovery-used");
    if (usedFingerprint && constantTimeEqual(recoveryFingerprint, fromBase64url(usedFingerprint))) {
      return json({ error: "此恢复口令已使用。请先在 Cloudflare Worker Secrets 中更换 OPENFISH_ADMIN_RECOVERY_SECRET。" }, 409);
    }
    const user = await ctx.storage.get("auth:user");
    if (!user) return json({ error: "管理员尚未初始化，请使用首次初始化流程。" }, 409);
    if (username !== user.username) {
      recoveryRate.count++;
      await ctx.storage.put(recoveryRateKey, recoveryRate, { expirationTtl: Math.ceil(LOGIN_WINDOW_MS / 1000) });
      await audit(ctx, "auth.recovery.failed", username || "unknown");
      return json({ error: "管理员账号不匹配。" }, 401);
    }
    if (nextPassword.length < 14 || nextPassword.length > 256) return json({ error: "新密码必须为 14–256 个字符。" }, 400);
    const salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    const digest = await passwordHash(nextPassword, salt);
    await ctx.storage.put("auth:user", { ...user, salt: base64url(salt), passwordHash: base64url(digest), iterations: PASSWORD_ITERATIONS, passwordChangedAt: Date.now(), passwordRecoveryAt: Date.now() });
    await ctx.storage.put("auth:recovery-used", base64url(recoveryFingerprint));
    await ctx.storage.delete(recoveryRateKey);
    const sessions = await ctx.storage.list({ prefix: "session:" });
    const sessionKeys = [...sessions.keys()];
    if (sessionKeys.length) await ctx.storage.delete(sessionKeys);
    await audit(ctx, "auth.password.recovered", user.username);
    return json({ ok: true, message: "管理员密码已重置。所有旧登录会话已失效；请使用新密码登录。" });
  }

  if (path === "/auth/login" && request.method === "POST") {
    let body;
    try { body = await readJson(); } catch (error) { return json({ error: error.message }, 400); }
    const address = clientAddress(request);
    const rateKey = "login-rate:" + await hex(await sha256(address));
    const now = Date.now();
    let rate = await ctx.storage.get(rateKey) || { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    if (rate.resetAt <= now) rate = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    if (rate.count >= MAX_LOGIN_ATTEMPTS) return json({ error: "Too many login attempts. Try again after 15 minutes." }, 429, { "retry-after": String(Math.ceil((rate.resetAt - now) / 1000)) });
    const user = await ctx.storage.get("auth:user");
    const username = cleanUsername(body.username);
    const password = String(body.password || "");
    const candidate = await passwordHash(password.length <= 256 ? password : "", user ? fromBase64url(user.salt) : new Uint8Array(16), user?.iterations || PASSWORD_ITERATIONS);
    const valid = Boolean(user) && username === user.username && password.length <= 256 &&
      constantTimeEqual(candidate, fromBase64url(user.passwordHash));
    if (!valid) {
      rate.count++;
      await ctx.storage.put(rateKey, rate, { expirationTtl: Math.ceil(LOGIN_WINDOW_MS / 1000) });
      await audit(ctx, "auth.login.failed", username || "unknown");
      return json({ error: "Invalid username or password." }, 401);
    }
    await ctx.storage.delete(rateKey);
    const token = randomToken(32);
    const sessionKey = "session:" + await hex(await sha256(token));
    await ctx.storage.put(sessionKey, { username: user.username, role: user.role, createdAt: now, expiresAt: now + SESSION_TTL_MS }, { expirationTtl: Math.ceil(SESSION_TTL_MS / 1000) });
    await audit(ctx, "auth.login.success", user.username);
    return json({ ok: true, user: { username: user.username, role: user.role }, expiresIn: SESSION_TTL_MS / 1000 }, 200, { "set-cookie": cookieHeader(token) });
  }

  if (path === "/auth/password" && request.method === "PUT") {
    const found = await sessionRecord(ctx, request);
    if (!found || found.record.role !== "owner") return json({ error: "Unauthorized." }, 401);
    let body;
    try { body = await readJson(); } catch (error) { return json({ error: error.message }, 400); }
    const user = await ctx.storage.get("auth:user");
    const passwordRateKey = "password-rate:" + found.key;
    const now = Date.now();
    let passwordRate = await ctx.storage.get(passwordRateKey) || { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    if (passwordRate.resetAt <= now) passwordRate = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    if (passwordRate.count >= MAX_LOGIN_ATTEMPTS) return json({ error: "密码验证失败次数过多，请 15 分钟后重试。" }, 429, { "retry-after": String(Math.ceil((passwordRate.resetAt - now) / 1000)) });
    const currentPassword = String(body.currentPassword || "");
    const nextPassword = String(body.newPassword || "");
    if (!user || currentPassword.length > 256 || !nextPassword || nextPassword.length < 14 || nextPassword.length > 256) {
      return json({ error: "新密码至少 14 个字符，且不得超过 256 个字符。" }, 400);
    }
    const candidate = await passwordHash(currentPassword, fromBase64url(user.salt), user.iterations || PASSWORD_ITERATIONS);
    if (!constantTimeEqual(candidate, fromBase64url(user.passwordHash))) {
      passwordRate.count++;
      await ctx.storage.put(passwordRateKey, passwordRate, { expirationTtl: Math.ceil(LOGIN_WINDOW_MS / 1000) });
      await audit(ctx, "auth.password.failed", found.record.username);
      return json({ error: "当前密码不正确。" }, 401);
    }
    if (currentPassword === nextPassword) return json({ error: "新密码不能与当前密码相同。" }, 400);
    await ctx.storage.delete(passwordRateKey);
    const salt = new Uint8Array(16); crypto.getRandomValues(salt);
    const digest = await passwordHash(nextPassword, salt);
    await ctx.storage.put("auth:user", { ...user, salt: base64url(salt), passwordHash: base64url(digest), iterations: PASSWORD_ITERATIONS, passwordChangedAt: Date.now() });
    const sessions = await ctx.storage.list({ prefix: "session:" });
    const sessionKeys = [...sessions.keys()];
    if (sessionKeys.length) await ctx.storage.delete(sessionKeys);
    const token = randomToken(32);
    const sessionKey = "session:" + await hex(await sha256(token));
    const sessionNow = Date.now();
    await ctx.storage.put(sessionKey, { username: user.username, role: user.role, createdAt: sessionNow, expiresAt: sessionNow + SESSION_TTL_MS }, { expirationTtl: Math.ceil(SESSION_TTL_MS / 1000) });
    await audit(ctx, "auth.password.changed", user.username);
    return json({ ok: true, message: "密码已更新，其他设备的登录会话已全部失效。" }, 200, { "set-cookie": cookieHeader(token) });
  }

  if (path === "/auth/logout" && request.method === "POST") {
    const found = await sessionRecord(ctx, request);
    if (found) { await ctx.storage.delete(found.key); await audit(ctx, "auth.logout", found.record.username); }
    return json({ ok: true }, 200, { "set-cookie": cookieHeader("") });
  }

  if (path === "/auth/me" && request.method === "GET") {
    const found = await sessionRecord(ctx, request);
    if (!found) return json({ authenticated: false }, 200, { "set-cookie": cookieHeader("") });
    return json({ authenticated: true, user: { username: found.record.username, role: found.record.role }, expiresAt: new Date(found.record.expiresAt).toISOString() });
  }

  if (path === "/auth/validate" && request.method === "POST") {
    const found = await sessionRecord(ctx, request);
    return json(found ? { ok: true, username: found.record.username, role: found.record.role } : { ok: false }, found ? 200 : 401);
  }

  if (path === "/auth/credentials" && request.method === "POST") {
    const found = await sessionRecord(ctx, request);
    if (!found || found.record.role !== "owner") return json({ error: "Unauthorized." }, 401);
    const secrets = await readVault(ctx, env);
    return json({ ok: true, secrets });
  }

  if (path === "/auth/relay-verify" && request.method === "POST") {
    const supplied = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") || "")?.[1] || "";
    if (!validSecret(supplied)) return json({ ok: false }, 401);
    const expected = (await readVault(ctx, env)).OPENFISH_RELAY_TOKEN || "";
    const valid = validSecret(expected) && constantTimeEqual(encoder.encode(supplied), encoder.encode(expected));
    return json({ ok: valid }, valid ? 200 : 401);
  }


  if (path === "/auth/vault/backup" && request.method === "POST") {
    const found = await sessionRecord(ctx, request);
    if (!found || found.record.role !== "owner") return json({ error: "Unauthorized." }, 401);
    let body;
    try { body = await readJson(100 * 1024); } catch (error) { return json({ error: error.message }, 400); }
    const passphrase = String(body.passphrase || "");
    if (passphrase.length < 16 || passphrase.length > 256) return json({ error: "备份口令必须为 16–256 个字符。" }, 400);
    if (body.action === "export") {
      const backup = await createVaultBackup(await readVault(ctx, env), passphrase);
      await audit(ctx, "vault.backup.exported", found.record.username);
      return json({ ok: true, backup });
    }
    if (body.action === "restore") {
      let backup;
      try { backup = await openVaultBackup(body.backup, passphrase); } catch (error) { return json({ error: error.message }, 400); }
      await writeVault(ctx, env, backup);
      await audit(ctx, "vault.backup.restored", found.record.username);
      return json({ ok: true, secrets: publicVault(backup), message: "备份已验证并恢复；原密钥库已整体替换。" });
    }
    return json({ error: "action must be export or restore." }, 400);
  }

  if (path === "/auth/vault" && request.method === "GET") {
    const found = await sessionRecord(ctx, request);
    if (!found || found.record.role !== "owner") return json({ error: "Unauthorized." }, 401);
    return json({ ok: true, secrets: publicVault(await readVault(ctx, env)) });
  }

  if (path === "/auth/vault" && request.method === "PUT") {
    const found = await sessionRecord(ctx, request);
    if (!found || found.record.role !== "owner") return json({ error: "Unauthorized." }, 401);
    let body;
    try { body = await readJson(); } catch (error) { return json({ error: error.message }, 400); }
    const incoming = body.secrets;
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return json({ error: "A secrets object is required." }, 400);
    const current = await readVault(ctx, env);
    const next = { ...current };
    for (const name of ["OPENFISH_RELAY_TOKEN", "BROWSER_ENGINE_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"]) {
      if (Object.hasOwn(incoming, name) && incoming[name] !== "") {
        if (!validSecret(incoming[name])) return json({ error: name + " must contain at least 32 characters." }, 400);
        next[name] = incoming[name];
      }
    }
    if (Object.hasOwn(incoming, "BROWSER_ENGINE_URL") && incoming.BROWSER_ENGINE_URL !== "") {
      let parsed;
      try { parsed = new URL(incoming.BROWSER_ENGINE_URL); } catch { return json({ error: "BROWSER_ENGINE_URL must be a valid HTTPS URL." }, 400); }
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) return json({ error: "BROWSER_ENGINE_URL must use HTTPS and contain no embedded credentials." }, 400);
      next.BROWSER_ENGINE_URL = parsed.origin;
    }
    if (Object.hasOwn(incoming, "clear") && Array.isArray(incoming.clear)) {
      for (const name of incoming.clear) if (["OPENFISH_RELAY_TOKEN", "BROWSER_ENGINE_TOKEN", "BROWSER_ENGINE_URL", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"].includes(name)) delete next[name];
    }
    await writeVault(ctx, env, next);
    await audit(ctx, "vault.updated", found.record.username);
    return json({ ok: true, secrets: publicVault(next) });
  }

  return json({ error: "Not found." }, 404);
}


// Shared authentication Durable Object. Both production and preview Workers
// bind this class to the same namespace so sessions and administrator identity
// are consistent across environments. Relay DOs remain separate for browser
// sessions and WebSocket agents.
export class OpenFishAuth {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async fetch(request) { return handleAuthVaultRoute(request, this.ctx, this.env); }
}
