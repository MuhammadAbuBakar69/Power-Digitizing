import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  ADMIN_SESSION_COOKIE,
  evaluateRouteAccess,
  resetRateLimitStore,
  resetRevokedSessions,
  verifySessionToken,
} from "../lib/access-control";
import { CSRF_COOKIE_NAME } from "../lib/csrf";
import {
  AtomicAuthChallengeStore,
  handleLoginPost,
  handleLogoutPost,
  handleOtpRequestPost,
  handleOtpVerifyPost,
  handleRecoveryConfirmPost,
  handleRecoveryRequestPost,
  handleTwoFactorVerifyPost,
} from "../lib/auth-flows";
import {
  InMemoryUserStore,
  handleProfileRequest,
  handleRegisterPost,
} from "../lib/users";

const TEST_SECRET = "test-admin-session-secret-0123456789abcdef";
const ORIGINAL_ENV = { ...process.env };

let userStore: InMemoryUserStore;
let challengeStore: AtomicAuthChallengeStore;

function extractCookieToken(setCookie: string | null): string {
  assert.ok(setCookie, "Expected Set-Cookie header");
  const match = setCookie.match(new RegExp(`${ADMIN_SESSION_COOKIE}=([^;]+)`));
  assert.ok(match && match[1], "Expected session cookie value");
  return decodeURIComponent(match[1]);
}

async function registerCustomer(email: string, password: string, name = "Test User") {
  const req = new Request("https://powerdigitizing.com/api/auth/register", {
    method: "POST",
    headers: {
      host: "powerdigitizing.com",
      origin: "https://powerdigitizing.com",
      "content-type": "application/json",
    },
    body: JSON.stringify({ email, password, name }),
  });
  const res = await handleRegisterPost(req, {
    store: userStore,
    tenantId: "powerdigitizing",
  });
  assert.equal(res.status, 201);
  return (await res.json()) as { success: boolean; user: { id: string; email: string } };
}

beforeEach(() => {
  resetRateLimitStore();
  resetRevokedSessions();
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
  userStore = new InMemoryUserStore();
  challengeStore = new AtomicAuthChallengeStore();
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("Authentication route access policies", () => {
  it("enforces POST-only public auth routes and authenticated POST-only logout", () => {
    for (const path of [
      "/api/auth/login",
      "/api/auth/register",
      "/api/auth/2fa/verify",
      "/api/auth/otp/request",
      "/api/auth/otp/verify",
      "/api/auth/recovery/request",
      "/api/auth/recovery/confirm",
    ]) {
      assert.equal(evaluateRouteAccess(path, "POST").action, "allow_public");
      assert.equal(evaluateRouteAccess(path, "GET").action, "method_not_allowed");
    }

    assert.equal(
      evaluateRouteAccess("/api/auth/logout", "POST").action,
      "require_authenticated"
    );
    assert.equal(
      evaluateRouteAccess("/api/auth/logout", "GET").action,
      "method_not_allowed"
    );
  });
});

describe("Login security, brute-force lockout & secure session cookies", () => {
  it("issues HttpOnly SameSite=Lax cookie on valid login and locks account after 5 failures", async () => {
    await registerCustomer("alice@example.com", "CorrectPass!123");

    // 4 failed attempts -> 401 generic message
    for (let i = 0; i < 4; i += 1) {
      const badReq = new Request("https://powerdigitizing.com/api/auth/login", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
          "x-forwarded-for": `198.51.100.${i + 1}`,
        },
        body: JSON.stringify({
          email: "alice@example.com",
          password: "WrongPassword!",
        }),
      });
      const badRes = await handleLoginPost(badReq, { userStore, challengeStore });
      assert.equal(badRes.status, 401);
    }

    // 5th failure triggers temporary lockout (429)
    const fifthBad = new Request("https://powerdigitizing.com/api/auth/login", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: "alice@example.com",
        password: "WrongPassword!",
      }),
    });
    assert.equal(
      (await handleLoginPost(fifthBad, { userStore, challengeStore })).status,
      429
    );

    // Even the correct password is blocked while locked
    const lockedGood = new Request("https://powerdigitizing.com/api/auth/login", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: "alice@example.com",
        password: "CorrectPass!123",
      }),
    });
    assert.equal(
      (await handleLoginPost(lockedGood, { userStore, challengeStore })).status,
      429
    );

    // After lockout window expires (16 minutes later), valid login succeeds with HttpOnly cookie
    const futureMs = Date.now() + 16 * 60 * 1000;
    const goodReq = new Request("https://powerdigitizing.com/api/auth/login", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: "alice@example.com",
        password: "CorrectPass!123",
      }),
    });
    const okRes = await handleLoginPost(goodReq, {
      userStore,
      challengeStore,
      nowMs: futureMs,
    });
    assert.equal(okRes.status, 200);
    const setCookie = okRes.headers.get("set-cookie");
    assert.ok(setCookie?.includes("HttpOnly"));
    assert.ok(setCookie?.includes("SameSite=Lax"));
    assert.equal(okRes.headers.get("cache-control"), "no-store");
  });
});

describe("OTP expiration, attempt limits & single-use replay protection", () => {
  it("returns generic 200 for unknown emails, enforces 5-attempt lockout, and rejects expired or replayed OTPs", async () => {
    await registerCustomer("otp@example.com", "StrongPass!123");

    // Nonexistent email returns same generic 200 (no account enumeration)
    const unknownReq = new Request("https://powerdigitizing.com/api/auth/otp/request", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        "content-type": "application/json",
      },
      body: JSON.stringify({ email: "nobody@example.com" }),
    });
    assert.equal(
      (await handleOtpRequestPost(unknownReq, { userStore, challengeStore })).status,
      200
    );

    // Real user OTP request
    let issuedChallengeId = "";
    let issuedCode = "";
    const realReq = new Request("https://powerdigitizing.com/api/auth/otp/request", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        "content-type": "application/json",
      },
      body: JSON.stringify({ email: "otp@example.com" }),
    });
    const baseMs = Date.now();
    await handleOtpRequestPost(realReq, {
      userStore,
      challengeStore,
      nowMs: baseMs,
      onOtpGenerated: (info) => {
        issuedChallengeId = info.challengeId;
        issuedCode = info.code;
      },
    });
    assert.ok(issuedChallengeId);
    assert.match(issuedCode, /^\d{6}$/);

    // Expired OTP (> 5 min) fails (400)
    const expiredVerify = new Request("https://powerdigitizing.com/api/auth/otp/verify", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        "content-type": "application/json",
      },
      body: JSON.stringify({ challengeId: issuedChallengeId, code: issuedCode }),
    });
    assert.equal(
      (
        await handleOtpVerifyPost(expiredVerify, {
          userStore,
          challengeStore,
          nowMs: baseMs + 5 * 60 * 1000 + 1000,
        })
      ).status,
      400
    );

    // Issue fresh OTP and test concurrent replay (only 1 of 5 succeeds)
    await handleOtpRequestPost(
      new Request("https://powerdigitizing.com/api/auth/otp/request", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "otp@example.com" }),
      }),
      {
        userStore,
        challengeStore,
        nowMs: baseMs,
        onOtpGenerated: (info) => {
          issuedChallengeId = info.challengeId;
          issuedCode = info.code;
        },
      }
    );

    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () =>
        handleOtpVerifyPost(
          new Request("https://powerdigitizing.com/api/auth/otp/verify", {
            method: "POST",
            headers: {
              host: "powerdigitizing.com",
              origin: "https://powerdigitizing.com",
              "content-type": "application/json",
            },
            body: JSON.stringify({ challengeId: issuedChallengeId, code: issuedCode }),
          }),
          { userStore, challengeStore, nowMs: baseMs + 1000 }
        )
      )
    );
    assert.equal(concurrent.filter((r) => r.status === 200).length, 1);
    assert.equal(concurrent.filter((r) => r.status === 409).length, 4);

    // Test 5 wrong guesses invalidate OTP challenge
    await handleOtpRequestPost(
      new Request("https://powerdigitizing.com/api/auth/otp/request", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "otp@example.com" }),
      }),
      {
        userStore,
        challengeStore,
        nowMs: baseMs,
        onOtpGenerated: (info) => {
          issuedChallengeId = info.challengeId;
          issuedCode = info.code;
        },
      }
    );

    const wrongCode = issuedCode === "000000" ? "111111" : "000000";
    for (let i = 0; i < 4; i += 1) {
      const r = await handleOtpVerifyPost(
        new Request("https://powerdigitizing.com/api/auth/otp/verify", {
          method: "POST",
          headers: {
            host: "powerdigitizing.com",
            origin: "https://powerdigitizing.com",
            "content-type": "application/json",
          },
          body: JSON.stringify({ challengeId: issuedChallengeId, code: wrongCode }),
        }),
        { userStore, challengeStore, nowMs: baseMs + 1000 }
      );
      assert.equal(r.status, 401);
    }

    const fifthWrong = await handleOtpVerifyPost(
      new Request("https://powerdigitizing.com/api/auth/otp/verify", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ challengeId: issuedChallengeId, code: wrongCode }),
      }),
      { userStore, challengeStore, nowMs: baseMs + 1000 }
    );
    assert.equal(fifthWrong.status, 429);

    // Even the real code is now rejected because the challenge was consumed on attempt limit
    const afterLock = await handleOtpVerifyPost(
      new Request("https://powerdigitizing.com/api/auth/otp/verify", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ challengeId: issuedChallengeId, code: issuedCode }),
      }),
      { userStore, challengeStore, nowMs: baseMs + 2000 }
    );
    assert.equal(afterLock.status, 409);
  });
});

describe("Two-factor authentication (2FA) & logout session revocation", () => {
  it("gates 2FA users before issuing session, upgrades session on 2FA verify, and blocks replay after logout", async () => {
    const reg = await registerCustomer("mfa@example.com", "MfaSecret!123");
    const seeded = await userStore.getUserById(reg.user.id);
    assert.ok(seeded);
    await userStore.saveUser({ ...seeded, twoFactorEnabled: true });

    // Login returns 2FA challenge with NO Set-Cookie
    const loginRes = await handleLoginPost(
      new Request("https://powerdigitizing.com/api/auth/login", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: "mfa@example.com",
          password: "MfaSecret!123",
        }),
      }),
      { userStore, challengeStore }
    );
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.headers.get("set-cookie"), null);
    const loginJson = (await loginRes.json()) as {
      requiresTwoFactor: boolean;
      challengeId: string;
      challengeToken: string;
    };
    assert.equal(loginJson.requiresTwoFactor, true);

    // Issue known 2FA code in challengeStore for deterministic verification
    const created2fa = await challengeStore.createChallenge({
      userId: reg.user.id,
      tenantId: "powerdigitizing",
      email: "mfa@example.com",
      purpose: "2fa_login",
      code: "654321",
    });

    // Build matching pending challenge token bound to created2fa.challengeId
    const { signAdminSessionToken } = await import("../lib/access-control");
    const nowSec = Math.floor(Date.now() / 1000);
    const pendingToken = await signAdminSessionToken({
      sub: reg.user.id,
      role: "mfa_pending",
      tenantId: "powerdigitizing",
      iat: nowSec,
      exp: nowSec + 300,
      jti: created2fa.challengeId,
    });

    // Pending mfa_pending token cannot access /api/account/profile (403)
    const pendingProfileRes = await handleProfileRequest(
      new Request("https://powerdigitizing.com/api/account/profile", {
        method: "GET",
        headers: { authorization: `Bearer ${pendingToken}` },
      }),
      { store: userStore }
    );
    assert.equal(pendingProfileRes.status, 403);

    // Verify 2FA -> issues full session cookie
    const verify2faRes = await handleTwoFactorVerifyPost(
      new Request("https://powerdigitizing.com/api/auth/2fa/verify", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          challengeId: created2fa.challengeId,
          challengeToken: pendingToken,
          code: "654321",
        }),
      }),
      { userStore, challengeStore }
    );
    assert.equal(verify2faRes.status, 200);
    const verify2faCookies = verify2faRes.headers.get("set-cookie");
    const sessionToken = extractCookieToken(verify2faCookies);
    const csrfMatch = verify2faCookies?.match(new RegExp(`${CSRF_COOKIE_NAME}=([^;]+)`));
    const csrfToken = csrfMatch ? decodeURIComponent(csrfMatch[1]) : "";
    const verifiedClaims = await verifySessionToken(sessionToken);
    assert.equal(verifiedClaims.authenticated, true);
    if (verifiedClaims.authenticated && verifiedClaims.authorized) {
      assert.deepEqual(verifiedClaims.principal.amr, ["pwd", "mfa"]);
    }

    // Replaying the same 2FA challenge fails (401 because challenge token jti was revoked)
    const replay2faRes = await handleTwoFactorVerifyPost(
      new Request("https://powerdigitizing.com/api/auth/2fa/verify", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          challengeId: created2fa.challengeId,
          challengeToken: pendingToken,
          code: "654321",
        }),
      }),
      { userStore, challengeStore }
    );
    assert.equal(replay2faRes.status, 401);

    // Logout revokes session token (requires valid double-submit CSRF token)
    const logoutRes = await handleLogoutPost(
      new Request("https://powerdigitizing.com/api/auth/logout", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "x-csrf-token": csrfToken,
          cookie: `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(sessionToken)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(csrfToken)}`,
        },
      })
    );
    assert.equal(logoutRes.status, 200);
    assert.ok(logoutRes.headers.get("set-cookie")?.includes("Max-Age=0"));

    // Replaying revoked session token is rejected (401)
    const postLogoutProfile = await handleProfileRequest(
      new Request("https://powerdigitizing.com/api/account/profile", {
        method: "GET",
        headers: { authorization: `Bearer ${sessionToken}` },
      }),
      { store: userStore }
    );
    assert.equal(postLogoutProfile.status, 401);
  });
});

describe("Account recovery single-use & pre-recovery session invalidation", () => {
  it("resets password once, blocks code replay, and revokes all pre-recovery sessions", async () => {
    await registerCustomer("rec@example.com", "OldPassword!123");

    // Log in before recovery to obtain an active session token
    const loginBefore = await handleLoginPost(
      new Request("https://powerdigitizing.com/api/auth/login", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: "rec@example.com",
          password: "OldPassword!123",
        }),
      }),
      { userStore, challengeStore }
    );
    const oldSessionToken = extractCookieToken(loginBefore.headers.get("set-cookie"));

    const recoveryBaseMs = Date.now();
    let recChallengeId = "";
    let recCode = "";
    await handleRecoveryRequestPost(
      new Request("https://powerdigitizing.com/api/auth/recovery/request", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "rec@example.com" }),
      }),
      {
        userStore,
        challengeStore,
        nowMs: recoveryBaseMs,
        onRecoveryGenerated: (info) => {
          recChallengeId = info.challengeId;
          recCode = info.code;
        },
      }
    );

    const confirmRes = await handleRecoveryConfirmPost(
      new Request("https://powerdigitizing.com/api/auth/recovery/confirm", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          challengeId: recChallengeId,
          code: recCode,
          newPassword: "NewStrongPassword!456",
        }),
      }),
      { userStore, challengeStore, nowMs: recoveryBaseMs + 1000 }
    );
    assert.equal(confirmRes.status, 200);

    // Pre-recovery session token is immediately invalidated against replay
    const staleProfileRes = await handleProfileRequest(
      new Request("https://powerdigitizing.com/api/account/profile", {
        method: "GET",
        headers: { authorization: `Bearer ${oldSessionToken}` },
      }),
      { store: userStore }
    );
    assert.equal(staleProfileRes.status, 401);

    // Replaying the same recovery code fails (409)
    const replayConfirm = await handleRecoveryConfirmPost(
      new Request("https://powerdigitizing.com/api/auth/recovery/confirm", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          challengeId: recChallengeId,
          code: recCode,
          newPassword: "AnotherPassword!789",
        }),
      }),
      { userStore, challengeStore, nowMs: recoveryBaseMs + 2000 }
    );
    assert.equal(replayConfirm.status, 409);

    // Old password rejected, new password accepted
    const oldPwdLogin = await handleLoginPost(
      new Request("https://powerdigitizing.com/api/auth/login", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: "rec@example.com",
          password: "OldPassword!123",
        }),
      }),
      { userStore, challengeStore }
    );
    assert.equal(oldPwdLogin.status, 401);

    const newPwdLogin = await handleLoginPost(
      new Request("https://powerdigitizing.com/api/auth/login", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: "rec@example.com",
          password: "NewStrongPassword!456",
        }),
      }),
      { userStore, challengeStore }
    );
    assert.equal(newPwdLogin.status, 200);
  });
});
