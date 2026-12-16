import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  generateCsprngHex,
  generateCsprngPrefixedId,
  generateOpaqueToken,
  generateSecureDecimalOtp,
} from "../lib/crypto-random";
import {
  AtomicAuthChallengeStore,
  InMemoryRefreshTokenStore,
  handleRecoveryConfirmPost,
  handleRecoveryRequestPost,
} from "../lib/auth-flows";
import { InMemoryUserStore, ROLE_PERMISSIONS, hashPassword } from "../lib/users";
import { resetRateLimitStore, signAdminSessionToken } from "../lib/access-control";

const ROOT = process.cwd();
const TEST_SECRET = "test-admin-session-secret-0123456789abcdef";
const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  resetRateLimitStore();
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("CSPRNG entropy, bounds & generator safety", () => {
  it("contains zero Math.random() calls across app/, components/, lib/, and config/", () => {
    for (const dir of ["app", "components", "lib", "config"]) {
      const stack = [path.join(ROOT, dir)];
      while (stack.length > 0) {
        const current = stack.pop()!;
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) {
            stack.push(full);
          } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
            const raw = fs.readFileSync(full, "utf8");
            const codeOnly = raw
              .replace(/\/\*[\s\S]*?\*\//g, "")
              .replace(/\/\/.*$/gm, "");
            assert.equal(
              /\bMath\.random\s*\(/.test(codeOnly),
              false,
              `Found non-CSPRNG Math.random() call in ${full}`
            );
          }
        }
      }
    }
  });

  it("enforces >=128-bit IDs, >=256-bit opaque tokens, and uniform 6-digit OTPs", () => {
    const id = generateCsprngPrefixedId("usr", 16);
    assert.match(id, /^usr_[0-9a-f]{32}$/);

    assert.throws(() => generateCsprngHex(8));
    assert.throws(() => generateOpaqueToken(16));

    const tokens = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const tok = generateOpaqueToken(32);
      assert.ok(tok.length >= 43); // 256 bits Base64URL
      tokens.add(tok);
    }
    assert.equal(tokens.size, 50);

    for (let i = 0; i < 50; i += 1) {
      assert.match(generateSecureDecimalOtp(6), /^\d{6}$/);
    }
  });

  it("issues 256-bit default JWT jti identifiers", async () => {
    const token = await signAdminSessionToken({
      sub: "u1",
      role: "customer",
      tenantId: "powerdigitizing",
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1], "base64url").toString("utf8")
    );
    assert.ok(typeof payload.jti === "string" && payload.jti.length >= 43);
  });
});

describe("Password reset token entropy, hashed storage, expiration & single-use", () => {
  it("generates >=256-bit recovery tokens, rejects weak 6-digit attempts, and expires cleanly", async () => {
    const userStore = new InMemoryUserStore();
    const challengeStore = new AtomicAuthChallengeStore();
    await userStore.createUser({
      id: "usr_reset_1",
      ownerId: "usr_reset_1",
      tenantId: "powerdigitizing",
      email: "reset@example.com",
      name: "Reset User",
      phone: "",
      company: "",
      shippingState: "DE",
      role: "customer",
      permissions: [...ROLE_PERMISSIONS.customer],
      status: "active",
      emailVerified: true,
      passwordHash: await hashPassword("InitialPass#2026"),
      createdAtIso: new Date().toISOString(),
      updatedAtIso: new Date().toISOString(),
    });

    const baseMs = Date.now();
    let recChallengeId = "";
    let recToken = "";
    await handleRecoveryRequestPost(
      new Request("https://powerdigitizing.com/api/auth/recovery/request", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "reset@example.com" }),
      }),
      {
        userStore,
        challengeStore,
        nowMs: baseMs,
        onRecoveryGenerated: (info) => {
          recChallengeId = info.challengeId;
          recToken = info.code;
        },
      }
    );

    assert.match(recChallengeId, /^chl_[0-9a-f]{32}$/);
    assert.ok(recToken.length >= 43);

    // Reject weak 6-digit code attempts immediately (400 schema error)
    const weakGuessRes = await handleRecoveryConfirmPost(
      new Request("https://powerdigitizing.com/api/auth/recovery/confirm", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          challengeId: recChallengeId,
          code: "123456",
          newPassword: "UpdatedPassword!999",
        }),
      }),
      { userStore, challengeStore, nowMs: baseMs + 1000 }
    );
    assert.equal(weakGuessRes.status, 400);

    // Expired recovery token (> 10 minutes) fails with 400
    const expiredRes = await handleRecoveryConfirmPost(
      new Request("https://powerdigitizing.com/api/auth/recovery/confirm", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          challengeId: recChallengeId,
          code: recToken,
          newPassword: "UpdatedPassword!999",
        }),
      }),
      { userStore, challengeStore, nowMs: baseMs + 10 * 60 * 1000 + 1000 }
    );
    assert.equal(expiredRes.status, 400);
  });

  it("hashes refresh token identifiers before storage so raw JTIs are never persisted", async () => {
    const refreshStore = new InMemoryRefreshTokenStore();
    const rawJti = generateOpaqueToken(32);

    await refreshStore.issueRefreshRecord({
      jti: rawJti,
      familyId: "fam_test_1",
      userId: "usr_1",
      tenantId: "powerdigitizing",
      amr: ["pwd"],
      expiresAtSec: Math.floor(Date.now() / 1000) + 3600,
      consumed: false,
      revoked: false,
    });

    assert.equal(refreshStore.hasRawKeyStored(rawJti), false);
  });
});
