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

export function normalizeLegacyIdentityRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const username = String(record.username || "").trim().toLowerCase();
  const salt = decodeBase64url(record.salt);
  const passwordHash = decodeBase64url(record.passwordHash);
  const iterations = Number(record.iterations);
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(username) ||
      !salt || salt.length !== 16 ||
      !passwordHash || passwordHash.length !== 32 ||
      !Number.isInteger(iterations) || iterations < 1 || iterations > 100000 ||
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
  const normalized = normalizeLegacyIdentityRecord(record);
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
  const production = productionRecord ? normalizeLegacyIdentityRecord(productionRecord) : null;
  const preview = previewRecord ? normalizeLegacyIdentityRecord(previewRecord) : null;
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


/**
 * Import a previously fingerprinted legacy administrator into the shared Auth
 * store. The transaction makes the no-overwrite check and marker atomic.
 */
export async function importLegacyIdentityRecord(ctx, { admin, fingerprint, source }) {
  if (!["production", "preview", "both"].includes(source)) throw new TypeError("Invalid migration source.");
  const normalized = normalizeLegacyIdentityRecord(admin);
  if (!normalized) throw new TypeError("Invalid legacy administrator record.");
  const actualFingerprint = await legacyIdentityFingerprint(normalized);
  if (typeof fingerprint !== "string" || actualFingerprint !== fingerprint) throw new TypeError("Legacy identity fingerprint mismatch.");
  const migrationResult = await ctx.storage.transaction(async tx => {
    const marker = await tx.get("migration:legacy-identity:v1");
    const existing = await tx.get("auth:user");
    if (marker) {
      if (marker.fingerprint !== fingerprint) return { status: "migration_conflict", imported: false };
      // A deployment must never silently accept a marker without its owner
      // record. Restore only from the exact same fingerprinted legacy verifier;
      // never replace a different existing administrator.
      if (!existing) {
        await tx.put("auth:user", normalized);
        return { status: "restored_matching_legacy", imported: true, restored: true, source: marker.source };
      }
      const existingFingerprint = await legacyIdentityFingerprint(existing);
      if (existingFingerprint !== fingerprint) return { status: "existing_admin_conflict", imported: false };
      return { status: "already_imported", imported: false, source: marker.source };
    }
    if (existing) {
      const existingFingerprint = await legacyIdentityFingerprint(existing);
      if (existingFingerprint !== fingerprint) return { status: "existing_admin_conflict", imported: false };
      await tx.put("migration:legacy-identity:v1", { fingerprint, source, status: "already_present_matching", at: new Date().toISOString() });
      return { status: "already_present_matching", imported: false };
    }
    await tx.put("auth:user", normalized);
    await tx.put("migration:legacy-identity:v1", { fingerprint, source, status: "imported", at: new Date().toISOString() });
    return { status: "imported", imported: true, username: normalized.username };
  });
  // Conflicts and rejected imports are final safe outcomes; only successful
  // imports need the post-transaction persistence check.
  if (!["imported", "already_imported", "already_present_matching", "restored_matching_legacy"].includes(migrationResult.status)) return migrationResult;
  // Verify the durable write through the DO storage API after the transaction
  // has committed. Never report a successful import if the owner record is absent.
  const storedAdmin = await ctx.storage.get("auth:user");
  const storedMarker = await ctx.storage.get("migration:legacy-identity:v1");
  if (!storedAdmin || !storedMarker || storedMarker.fingerprint !== fingerprint) {
    return { status: "storage_integrity_failed", imported: false, adminRecordPresent: Boolean(storedAdmin), migrationMarkerPresent: Boolean(storedMarker) };
  }
  return { ...migrationResult, adminRecordPresent: true, migrationMarkerPresent: true };
}
