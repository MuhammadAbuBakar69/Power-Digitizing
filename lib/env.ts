/**
 * Centralized server-only environment validation and redacted diagnostics.
 * Prevents accidental NEXT_PUBLIC_ exposure and never logs or returns raw secret values.
 */

const CONFIDENTIAL_ENV_KEYS = [
  "RESEND_API_KEY",
  "ADMIN_SESSION_SECRET",
  "ADMIN_SESSION_PREVIOUS_SECRET",
  "JWT_REFRESH_SECRET",
  "ADMIN_API_KEY",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "PAYMENT_PROVIDER_API_KEY",
  "PAYMENT_WEBHOOK_SECRET",
  "UPSTASH_REDIS_REST_TOKEN",
] as const;

const MIN_HIGH_ENTROPY_LEN = 16;

export interface EnvAuditSummary {
  configuredKeys: string[];
  missingKeys: string[];
  weakKeys: string[];
  publicLeakWarnings: string[];
}

/**
 * Inspect confidential environment variables and return ONLY status names
 * (`configuredKeys`, `missingKeys`, `weakKeys`) — never returning secret values.
 */
export function getRedactedEnvStatus(
  env: Record<string, string | undefined> = process.env
): EnvAuditSummary {
  const configuredKeys: string[] = [];
  const missingKeys: string[] = [];
  const weakKeys: string[] = [];
  const publicLeakWarnings: string[] = [];

  for (const key of CONFIDENTIAL_ENV_KEYS) {
    const val = (env[key] ?? "").trim();
    if (!val) {
      missingKeys.push(key);
    } else {
      configuredKeys.push(key);
      if (val.length < MIN_HIGH_ENTROPY_LEN) {
        weakKeys.push(key);
      }
    }
  }

  for (const envName of Object.keys(env)) {
    if (!envName.startsWith("NEXT_PUBLIC_")) continue;
    const upper = envName.toUpperCase();
    if (
      upper.includes("SECRET") ||
      upper.includes("PRIVATE") ||
      upper.includes("RESEND") ||
      upper.includes("STRIPE_SECRET") ||
      upper.includes("ADMIN_")
    ) {
      publicLeakWarnings.push(envName);
    }
  }

  return {
    configuredKeys,
    missingKeys,
    weakKeys,
    publicLeakWarnings,
  };
}

/**
 * Require a confidential server environment variable at runtime, throwing
 * a safe error without echoing any partial secret value.
 */
export function requireServerSecret(
  name: (typeof CONFIDENTIAL_ENV_KEYS)[number],
  minLength = 32
): string {
  const value = (process.env[name] ?? "").trim();
  if (!value || value.length < minLength) {
    throw new Error(`Required server secret ${name} is missing or too short.`);
  }
  return value;
}
