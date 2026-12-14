import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { getRedactedEnvStatus, requireServerSecret } from "../lib/env";

const ROOT = process.cwd();

const SOURCE_DIRS = ["app", "components", "lib", "config"];
const SOURCE_FILES = ["middleware.ts", "next.config.mjs", ".env.example"];

const CONFIDENTIAL_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: "Resend API key literal", regex: /\bre_[A-Za-z0-9_]{16,}\b/ },
  { name: "Base64-encoded Resend key", regex: /\bcmVf[A-Za-z0-9+/=]{12,}\b/ },
  { name: "Stripe secret key", regex: /\bsk_(live|test)_[A-Za-z0-9]{16,}\b/ },
  { name: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: "Private key PEM block", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

const SERVER_ONLY_ENV_NAMES = [
  "RESEND_API_KEY",
  "ADMIN_SESSION_SECRET",
  "ADMIN_API_KEY",
  "NOTIFICATION_EMAIL",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "PAYMENT_PROVIDER_API_KEY",
  "PAYMENT_WEBHOOK_SECRET",
];

function collectFiles(dir: string): string[] {
  const fullDir = path.join(ROOT, dir);
  if (!fs.existsSync(fullDir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(rel));
    } else if (/\.(ts|tsx|js|mjs|json)$/i.test(entry.name)) {
      results.push(rel);
    }
  }
  return results;
}

describe("Credential & secret leakage prevention", () => {
  it("contains no hardcoded confidential credentials in source or config files", () => {
    const files = [
      ...SOURCE_DIRS.flatMap(collectFiles),
      ...SOURCE_FILES.filter((f) => fs.existsSync(path.join(ROOT, f))),
    ];

    for (const relPath of files) {
      const content = fs.readFileSync(path.join(ROOT, relPath), "utf8");
      for (const { name, regex } of CONFIDENTIAL_PATTERNS) {
        assert.equal(
          regex.test(content),
          false,
          `Found ${name} in ${relPath}`
        );
      }
    }
  });

  it("never references server-only secret env vars or private operator email in client components", () => {
    const files = [
      ...collectFiles("app"),
      ...collectFiles("components"),
    ];

    for (const relPath of files) {
      const content = fs.readFileSync(path.join(ROOT, relPath), "utf8");
      const isClientComponent = /^\s*["']use client["']/.test(content);
      if (!isClientComponent) continue;

      for (const envName of SERVER_ONLY_ENV_NAMES) {
        assert.equal(
          content.includes(envName),
          false,
          `Client component ${relPath} references server-only env ${envName}`
        );
      }

      assert.equal(
        content.includes("jeffsmith.powerdigitizing@gmail.com"),
        false,
        `Client component ${relPath} exposes private operator email`
      );
    }
  });

  it("keeps sensitive env, key, cert, and log files ignored in .gitignore and uses placeholders in .env.example", () => {
    const gitignore = fs.readFileSync(path.join(ROOT, ".gitignore"), "utf8");
    for (const pattern of [".env", ".env.*", "!.env.example", ".vercel", "*.pem", "*.key", "*.log"]) {
      assert.equal(gitignore.includes(pattern), true, `.gitignore should include ${pattern}`);
    }

    const envExample = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");
    assert.equal(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(envExample),
      false,
      ".env.example should contain placeholders instead of real UUID keys"
    );
  });

  it("audits environment variables with redacted status and flags NEXT_PUBLIC_ secret leaks", () => {
    const fakeSecret = "synthetic-secret-value-never-exposed";
    const status = getRedactedEnvStatus({
      RESEND_API_KEY: fakeSecret,
      ADMIN_SESSION_SECRET: "short",
      NEXT_PUBLIC_ADMIN_SECRET: "exposed-in-client",
    });

    assert.equal(status.configuredKeys.includes("RESEND_API_KEY"), true);
    assert.equal(status.weakKeys.includes("ADMIN_SESSION_SECRET"), true);
    assert.equal(status.publicLeakWarnings.includes("NEXT_PUBLIC_ADMIN_SECRET"), true);
    assert.equal(JSON.stringify(status).includes(fakeSecret), false);
    assert.equal(JSON.stringify(status).includes("exposed-in-client"), false);
  });

  it("validates server secrets via requireServerSecret without leaking values in errors", () => {
    const original = process.env.ADMIN_SESSION_SECRET;
    try {
      process.env.ADMIN_SESSION_SECRET = "too-short";
      let caughtMessage = "";
      try {
        requireServerSecret("ADMIN_SESSION_SECRET", 32);
      } catch (err) {
        caughtMessage = err instanceof Error ? err.message : String(err);
      }
      assert.equal(caughtMessage.length > 0, true);
      assert.equal(caughtMessage.includes("too-short"), false);

      const validValue = "valid-synthetic-session-secret-32-chars-minimum";
      process.env.ADMIN_SESSION_SECRET = validValue;
      assert.equal(requireServerSecret("ADMIN_SESSION_SECRET", 32), validValue);
    } finally {
      if (original === undefined) {
        delete process.env.ADMIN_SESSION_SECRET;
      } else {
        process.env.ADMIN_SESSION_SECRET = original;
      }
    }
  });

  it("passes the repository secret scanner cleanly", () => {
    const output = execFileSync(process.execPath, [path.join(ROOT, "scripts", "scan-secrets.mjs")], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(output.includes("passed"), true);
  });
});
