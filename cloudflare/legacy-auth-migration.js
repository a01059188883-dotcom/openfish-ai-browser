const encoder = new TextEncoder();

function decodeBase64url(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    return Uint8Array.from(atob(normalized + "=".repeat((4 - normalized.length % 4) % 4)), c => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function normalizeRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const username = String(record.username || "").trim().toLowerCase();
  const salt = decodeBase64url(record.salt);
  const passwordHash = decodeBase64url(record.passwordHash);
  const iterations = Number(record.iterations);
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(username) ||
      !salt || salt.length !== 16 ||
      !passwordHash || passwordHash.length !== 32 ||
      !Number.isInteger(iterations) || iterations < 100000 || iterations > 1000000 ||
      (record.role && record.role !== "owner")) return null;
  return {
    username,
    salt: record.salt,
    passwordHash: record.passwordHash,
    iterations,
    role: "owner"
  };
}

/**
 * Produces a non-reversible comparison fingerprint for an existing local
 * administrator record. Never return or log the normalized record itself.
 */
export async function legacyIdentityFingerprint(record) {
  const normalized = normalizeRecord(record);
  if (!normalized) throw new TypeError("Invalid legacy administrator record.");
  const canonical = JSON.stringify([
    normalized.username,
    normalized.salt,
    normalized.passwordHash,
    normalized.iterations,
    normalized.role
  ]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(canonical)));
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Compare two environment-local legacy records without choosing a winner.
 * The caller must obtain records inside their respective Durable Objects.
 */
export async function planLegacyIdentityMigration(productionRecord, previewRecord) {
  const production = productionRecord ? normalizeRecord(productionRecord) : null;
  const preview = previewRecord ? normalizeRecord(previewRecord) : null;
  if ((productionRecord && !production) || (previewRecord && !preview)) {
    return { status: "invalid_legacy_record", automaticMigrationAllowed: false };
  }
  if (!production && !preview) {
    return { status: "no_legacy_identity", automaticMigrationAllowed: true, source: null };
  }
  if (production && !preview) {
    return {
      status: "single_legacy_identity",
      automaticMigrationAllowed: true,
      source: "production",
      username: production.username,
      fingerprint: await legacyIdentityFingerprint(production)
    };
  }
  if (!production && preview) {
    return {
      status: "single_legacy_identity",
      automaticMigrationAllowed: true,
      source: "preview",
      username: preview.username,
      fingerprint: await legacyIdentityFingerprint(preview)
    };
  }
  const productionFingerprint = await legacyIdentityFingerprint(production);
  const previewFingerprint = await legacyIdentityFingerprint(preview);
  if (productionFingerprint !== previewFingerprint) {
    return { status: "identity_conflict", automaticMigrationAllowed: false };
  }
  return {
    status: "matching_legacy_identity",
    automaticMigrationAllowed: true,
    source: "both",
    username: production.username,
    fingerprint: productionFingerprint
  };
}
