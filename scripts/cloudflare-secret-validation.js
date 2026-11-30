export function validateCloudflareSecrets(env = {}) {
  const required = ["OPENFISH_BOOTSTRAP_SECRET", "OPENFISH_VAULT_KEY"];
  for (const name of required) {
    const value = env[name];
    if (typeof value !== "string" || value.length < 32 || value.length > 4096) {
      throw new Error(name + " must be configured and contain 32–4096 characters.");
    }
  }
  return true;
}
