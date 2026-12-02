# Shared administrator authentication design

Status: implementation plan; not deployed.

## Goal

Use one administrator username, password, and session store for the preview and production OpenFish Workers while keeping each environment's Relay Durable Object, encrypted Vault, browser tasks, and Relay token independent.

## Verified current topology

- Production Worker: `openfish-ai-browser-relay`.
- Preview Worker: `openfish-browser-preview`.
- Production `OPENFISH_RELAY` Durable Object namespace: `b05a70b4b3964ad2afc8bc53c0732064`.
- Preview `OPENFISH_RELAY` Durable Object namespace: `3681e7b266184005b9cb5114db0704b4`.
- Both namespaces use the `OpenFishRelay` class, but are distinct namespaces.
- `cloudflare/auth-vault.js` currently stores `auth:user`, `session:*`, rate-limit records, recovery state, audit events, and `vault:encrypted` in the same DO storage.
- The `__Host-openfish_session` cookie is host-only (no Domain attribute), so each Worker hostname retains its own browser cookie while the opaque session token can be validated by a common Auth DO.
- Production release workflows are marker-gated; ordinary pushes do not deploy production.

## Target topology

1. Add a dedicated `OpenFishAuth` Durable Object class, owned by the production Worker.
2. Create exactly one `OPENFISH_AUTH` namespace for that class.
3. Bind the production Worker to that namespace as a local DO binding.
4. Bind the preview Worker to the same namespace through a cross-script Durable Object binding (the production script as owner), while leaving its `OPENFISH_RELAY` binding untouched. Cloudflare Wrangler supports this with `script_name = "openfish-ai-browser-relay"` on the preview `OPENFISH_AUTH` binding; the production binding omits `script_name` because the class is local.
5. Route administrator identity operations to `OpenFishAuth`: bootstrap, login, logout, current-session lookup, session validation, password change, recovery, login throttling, recovery throttling, and identity audit records.
6. Keep environment-specific Vault operations in each environment's existing `OpenFishRelay` storage: vault read/write, encrypted backup/restore, credentials retrieval, and Relay-token verification.
7. Make each environment's Worker authenticate a shared session through `OPENFISH_AUTH`, then invoke its own Relay DO for Vault operations. Never send Vault encryption keys or Vault contents to the shared Auth DO.
8. Do not use a shared `OPENFISH_RELAY` namespace. Do not merge browser sessions, task state, WebSockets, Relay tokens, or provider API keys.

## Required code boundaries

- Split the current combined `handleAuthVaultRoute(request, ctx, env)` responsibilities into identity operations and local Vault operations.
- The shared Auth DO must not implement or receive `readVault`, `writeVault`, `OPENFISH_VAULT_KEY`, or provider credentials.
- Local Relay DO requests for `/auth/credentials`, `/auth/relay-verify`, `/auth/vault`, and `/auth/vault/backup` must validate the session against the shared Auth DO before accessing local storage.
- Internal DO-to-DO calls must be authenticated by binding-level trust and a narrow internal route contract; do not trust client-supplied identity headers.
- Preserve CSRF same-origin checks on state-changing browser requests.
- Preserve the `__Host-` cookie attributes and do not add a Domain attribute.
- Shared password change/recovery must revoke sessions globally.

## Safe migration rules

The two current Relay namespaces may contain different administrator records. No environment may be silently selected as authoritative.

Before enabling shared authentication:

1. Take and retain independent backups of both environments' Vaults using the existing encrypted backup flow.
2. Read a safe, authenticated migration status from each existing Relay DO. It may report only whether `auth:user` exists and a one-way fingerprint of the serialized identity record; never expose the password hash, salt, recovery secret, or Vault material to a browser.
3. If neither environment has an administrator, allow one-time bootstrap in the shared Auth DO after both environments are verified ready.
4. If exactly one environment has an administrator, migrate that exact password verifier record through a server-to-server, one-time, authenticated operation. Do not reset the password or expose the verifier to the browser.
5. If both have administrator records, migrate only if the records are byte-for-byte equivalent after canonical serialization. If they differ, stop and require an explicit account reconciliation process; do not overwrite either record.
6. Do not migrate old sessions. Require a fresh login after cutover; this avoids importing potentially stale or environment-specific sessions.
7. Preserve the old identity records read-only during a rollback window. Do not delete old records as part of cutover.
8. After the rollback window, remove the legacy identity path only in a separately tested release.

If the two legacy records cannot be safely inspected or proven equivalent, keep the current login path active and do not activate shared-auth routing.

## Test matrix required before preview deployment

- Shared bootstrap succeeds once; second bootstrap returns conflict.
- Login on preview is accepted by production and vice versa using the same shared cookie token.
- Password change from either hostname revokes sessions on both hostnames.
- Logout revokes the shared session.
- Login and recovery rate limits are shared.
- Preview Vault writes are visible only in preview; production Vault writes are visible only in production.
- Preview Relay token is rejected by production and production Relay token is rejected by preview.
- Browser tasks, active WebSockets, and Relay state remain isolated.
- Missing Auth binding fails closed for cloud/admin routes and does not fall back to local legacy identity after cutover.
- CSRF, cookie, encrypted backup/restore, and existing cloud-auth tests continue to pass.

## Deployment sequence

1. Implement and test the split identity/Vault service locally.
2. Deploy the Auth DO class and production namespace without changing either Worker's live routing.
3. Configure both Workers with the same Auth namespace binding; keep their existing Relay namespace IDs unchanged.
4. Run the migration preflight against both legacy Relay DOs. Abort on unknown status, conflicting fingerprints, missing bindings, or failed Vault backup verification.
5. Cut over preview first and run the full cross-environment test matrix.
6. Cut over production only after preview passes.
7. Verify both public endpoints and confirm the two Relay namespace IDs remain unchanged.
8. Keep rollback possible by retaining legacy records and the previous Worker deployments until acceptance.

## Verified Cloudflare binding details (read-only inspection, 2026-12-02)

- The production Worker currently has `OPENFISH_RELAY` bound to namespace `b05a70b4b3964ad2afc8bc53c0732064`; the preview Worker remains bound to `3681e7b266184005b9cb5114db0704b4`. These live bindings are still separate.
- Both live Workers currently list `OPENFISH_BOOTSTRAP_SECRET`, `OPENFISH_VAULT_KEY`, and `OPENFISH_RELAY_TOKEN` as secret bindings. The production Worker also lists `OPENFISH_ADMIN_RECOVERY_SECRET`; the preview Worker does not. This inspection reveals binding names only, not secret values or whether their contents are valid.
- A preview Wrangler binding for the shared Auth DO must point to the production owner script, for example:

```toml
[[durable_objects.bindings]]
name = "OPENFISH_AUTH"
class_name = "OpenFishAuth"
script_name = "openfish-ai-browser-relay"
```

- The production Wrangler configuration must declare the class locally and add its own new-class migration. Do not add or alter the existing `OPENFISH_RELAY` migration or namespace.
- Cloudflare documents `script_name` as the external Worker owner for a Durable Object class binding. This supports the planned topology, but does not itself create the class or namespace.


## Preview configuration and shared Auth implementation

A separate `cloudflare/wrangler.preview.toml` has been added on this branch. It declares the existing preview-owned `OpenFishRelay` binding and an external `OpenFishAuth` binding owned by `openfish-ai-browser-relay`. This is configuration scaffolding only: the `OpenFishAuth` class has not yet been implemented or deployed, so this file must not be used to deploy preview yet. The existing production `cloudflare/wrangler.toml` and both live Worker bindings remain unchanged.

## Current blockers / not yet done

- Live public status requests from the current execution environment returned a plain `Forbidden` response, so initialization state for either environment has not been established.
- Cloudflare's settings API confirms distinct Relay namespace IDs, but the preview Worker does not currently have a checked-in Wrangler configuration; its deployment/binding process must be made reproducible before automated cutover.
- Shared-auth application code has been added to the feature branch and CI passes on the latest validated commit. No secret values have been read or modified, no Durable Object has been created in Cloudflare, and no Worker has been deployed.

- The checked-in CI workflow runs `npm run check`, `npm test`, and a Wrangler dry-run for `cloudflare/wrangler.toml` on PRs. The production deploy workflows are gated by release-marker files on `main`; merging this draft PR alone does not publish production. No preview deployment workflow or preview Wrangler configuration was found in the repository tree, so preview deployment must be explicitly added and verified before any preview cutover.
- Live Worker settings were inspected read-only; no secret values were retrieved, changed, or exposed. No live Worker, namespace, account, or password was modified during this verification.



## Implemented branch wiring (not deployed)

The feature branch now contains the first executable split:

- `OpenFishAuth` owns bootstrap, login, logout, session validation, password change, recovery, rate limits, and identity audit records.
- Production owns the `OPENFISH_AUTH` Durable Object class under migration tag `v2`; the existing `OpenFishRelay` `v1` migration remains unchanged.
- Preview binds `OPENFISH_AUTH` to the production script with `script_name = "openfish-ai-browser-relay"`, while retaining its own `OPENFISH_RELAY` namespace.
- Local Relay Vault routes validate the browser cookie against the shared Auth DO, then read/write only that Relay instance's encrypted Vault.
- The shared Auth handler is passed a deliberately empty environment object; bootstrap/recovery authorization is forwarded as internal Worker-generated request headers. It is not passed the local Vault encryption key.
- Missing shared Auth binding returns an error and does not fall back to local identity.

This is an implementation checkpoint, not a migration or deployment approval. Existing production and preview identity records have not been reconciled or moved. Before any deployment, complete CI, inspect the Auth/Vault bridge end-to-end, back up both Vaults, and run a server-side identity compatibility preflight. Do not deploy the preview binding until the production-owned Auth class exists in production.


## Current verification checkpoint (2026-12-02)

- Latest validated CI run: `46815306091`, all jobs and steps successful, including `npm run check`, `npm test`, Playwright Chromium installation, diagnostics, container image build, and Worker dry-run.
- The latest branch tests now additionally exercise one shared Auth session against two separate Relay contexts, distinct Vault encryption keys and Relay tokens, cross-token rejection, and global session revocation after password change.
- The identity migration preflight is still a blocker. Existing `auth:user` records remain in the two legacy Relay stores. No fingerprint, password verifier, or session has been moved. A safe server-to-server preflight and backup/rollback sequence must be implemented and verified before deployment.
- The previous sections describing the initial design remain historical context; the implementation checkpoint above supersedes any earlier statement that no shared-auth code exists.


The CI workflow now dry-runs both `cloudflare/wrangler.toml` and `cloudflare/wrangler.preview.toml`. This validates the external Durable Object binding syntax without deploying either Worker.

## Implemented server-side legacy identity migration

The migration code is now integrated into this feature branch and is intentionally separate from Vault migration:

- The production Worker reads the production Relay DO and the preview Relay DO through `OPENFISH_RELAY` and the cross-script `OPENFISH_PREVIEW_RELAY` binding.
- Each Relay DO exposes only an internal `/_internal/legacy-identity` response. The route requires `OPENFISH_MIGRATION_SECRET` and returns the old `auth:user` record only to the calling Worker. It does not return sessions, Vault data, password material to browser routes, or recovery state.
- The Worker computes a one-way fingerprint for both records. Matching records or a single existing record can be imported; differing or malformed records stop with a conflict and no write.
- The Worker sends the selected record directly to `OpenFishAuth` over its Durable Object binding. The Auth DO independently validates the migration authorization and recomputes the fingerprint before writing.
- The Auth DO performs the existing-admin check, credential write, and migration marker write in one storage transaction. An existing administrator is never overwritten. Repeating the same import returns `already_imported`; a different fingerprint after a previous import returns `migration_conflict`.
- Legacy records remain in their original Relay DOs for rollback. No sessions are imported; users log in again after cutover.
- The preview and production Vaults remain environment-local. Their encryption keys, provider credentials, Relay tokens, and encrypted backups are not copied into the shared Auth DO.

### Operator sequence

1. Configure the same randomly generated `OPENFISH_MIGRATION_SECRET` (at least 32 characters) on the production Worker and preview Worker. Do not put it in browser settings or frontend configuration.
2. Deploy the new Auth class and migration routes with `OPENFISH_SHARED_AUTH_ENABLED = "false"` in both Workers. This preserves the current local login path while the Auth namespace is created.
3. Send a same-origin `POST /api/auth/migration-preflight` to the production Worker. It returns only the comparison status, source and username, never the password salt or hash.
4. Continue only for `matching_legacy_identity`, `single_legacy_identity`, or `no_legacy_identity`. Stop for `identity_conflict`, `invalid_legacy_record`, or `legacy_read_failed`.
5. For one or matching records, send same-origin `POST /api/auth/migrate-legacy` to the production Worker. The server performs the import; no credentials are supplied by the browser.
6. Enable shared-auth routing on preview only, then verify preview login, password change, local Vault access and Relay-token isolation. Keep production on legacy mode during this preview acceptance.
7. Enable shared-auth routing on production only after preview acceptance passes. Retain legacy records and prior Worker deployments for rollback.
8. After both environments verify the imported administrator and shared login, remove `OPENFISH_MIGRATION_SECRET` from both Worker scripts. This disables the migration endpoints; keep the per-source migration marker and legacy records during the rollback window.

### Durable Object integration coverage

`packages/runtime/test/durable-object.integration.test.js` launches a local Wrangler/Miniflare Worker with real SQLite-backed Durable Objects. It exercises both independent legacy Relay namespaces, service-side identity reads, conflict rejection, one-time import, repeat import, shared login/session validation, local Vault isolation, Relay-token isolation, and global session revocation after password change. The integration test is part of `npm test`; it does not deploy or contact Cloudflare production.

### Staged preview deployment

The repository now includes `.github/workflows/deploy-shared-auth-preview.yml` and a separate `wrangler.preview.shared-auth.toml` cutover config. Before deploying, the workflow checks the existing production and preview Vaults, pins both known Relay namespace IDs and the currently deployed Worker versions, and verifies those namespace IDs remain unchanged after deployment. If any staged step fails, it attempts to restore both prior Worker versions. Running the workflow (or merging the dedicated release marker to main) performs this order:

1. Verify the current production administrator and Vault key before any deployment.
2. Deploy the production-owned Auth class while production shared-auth routing remains disabled.
3. Deploy the preview Relay while preview shared-auth routing remains disabled.
4. Generate one migration authorization secret and configure it server-side in both Worker scripts.
5. Read and compare both legacy administrator records, then import only if the preflight is safe.
6. Enable shared Auth on preview only and verify the preview Auth and local Vault endpoints.
7. Leave production shared-auth routing disabled. Production cutover is a separate later step.

If any stage fails after preview deployment, the workflow attempts to redeploy the preview legacy-routing config. The one-time migration secret is retained during the preview acceptance/rollback window and should be removed after production cutover is verified.
