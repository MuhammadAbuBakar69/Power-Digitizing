import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  ADMIN_SESSION_COOKIE,
  JWT_AUDIENCE,
  JWT_ISSUER,
  REFRESH_TOKEN_COOKIE,
  TRUSTED_JWT_ALGORITHMS,
  authenticateSessionRequest,
  evaluateRouteAccess,
  resetRateLimitStore,
  resetRevokedSessions,
  signAdminSessionToken,
  verifyAdminSessionToken,
  verifySessionToken,
} from "../lib/access-control";
import { CSRF_COOKIE_NAME } from "../lib/csrf";
import {
  AtomicAuthChallengeStore,
  InMemoryRefreshTokenStore,
  handleLoginPost,
  handleLogoutPost,
  handleRefreshPost,
} from "../lib/auth-flows";
import { InMemoryUserStore, ROLE_PERMISSIONS, hashPassword } from "../lib/users";
import { issueActionConfirmationToken } from "../lib/ai-guard";

const TEST_SECRET = "test-admin-session-secret-0123456789abcdef";
const ROTATED_SECRET = "rotated-new-admin-session-secret-0123456789ab";
const REFRESH_SECRET = "dedicated-refresh-secret-0123456789abcdefghij";
const ORIGINAL_ENV = { ...process.env };

function encodeB64Url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function extractCookie(setCookie: string | null, name: string): string {
  if (!setCookie) return "";
  const match = setCookie.match(new RegExp(`${name}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : "";
}

beforeEach(() => {
  resetRateLimitStore();
  resetRevokedSessions();
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
  delete process.env.ADMIN_SESSION_PREVIOUS_SECRET;
  delete process.env.JWT_REFRESH_SECRET;
  delete process.env.JWT_ACTIVE_KID;
  delete process.env.JWT_PREVIOUS_KID;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("JWT format, trusted algorithm allowlist & signature verification", () => {
  it("issues 3-part HS256 JWTs with explicit alg, typ, kid, iss, aud, and purpose", async () => {
    assert.deepEqual([...TRUSTED_JWT_ALGORITHMS], ["HS256"]);

    const nowSec = Math.floor(Date.now() / 1000);
    const token = await signAdminSessionToken({
      sub: "user_1",
      role: "admin",
      exp: nowSec + 300,
    });

    const parts = token.split(".");
    assert.equal(parts.length, 3);
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));

    assert.equal(header.alg, "HS256");
    assert.equal(header.typ, "JWT");
    assert.equal(header.kid, "k1");
    assert.equal(payload.iss, JWT_ISSUER);
    assert.equal(payload.aud, JWT_AUDIENCE);
    assert.equal(payload.purpose, "session");
  });

  it("rejects alg=none, untrusted algorithms (RS256/HS512), crit headers, and 2-part tokens", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const valid = await signAdminSessionToken({
      sub: "admin-1",
      role: "admin",
      exp: nowSec + 300,
    });
    const [, payloadB64, sigB64] = valid.split(".");

    const badHeaders = [
      { alg: "none", typ: "JWT", kid: "k1" },
      { alg: "NONE", typ: "JWT", kid: "k1" },
      { alg: "RS256", typ: "JWT", kid: "k1" },
      { alg: "HS512", typ: "JWT", kid: "k1" },
      { alg: "HS256", typ: "OTHER", kid: "k1" },
      { alg: "HS256", typ: "JWT", kid: "k1", crit: ["exp"] },
      { alg: "HS256", typ: "JWT" },
    ];

    for (const h of badHeaders) {
      const forged = `${encodeB64Url(h)}.${payloadB64}.${sigB64}`;
      const res = await verifyAdminSessionToken(forged);
      assert.equal(res.authenticated, false);
      assert.equal(res.status, 401);
    }

    // Legacy 2-part token must be rejected
    const twoPart = await verifyAdminSessionToken(`${payloadB64}.${sigB64}`);
    assert.equal(twoPart.authenticated, false);
    assert.equal(twoPart.status, 401);
  });
});

describe("Issuer, audience, temporal claims & token purpose separation", () => {
  it("rejects wrong issuer, wrong audience, future nbf, and excessive token TTL", async () => {
    const nowSec = Math.floor(Date.now() / 1000);

    const badIssuer = await signAdminSessionToken({
      sub: "u1",
      role: "customer",
      iss: "evil-issuer",
      exp: nowSec + 300,
    });
    assert.equal((await verifySessionToken(badIssuer)).authenticated, false);

    const badAudience = await signAdminSessionToken({
      sub: "u1",
      role: "customer",
      aud: "wrong-audience",
      exp: nowSec + 300,
    });
    assert.equal((await verifySessionToken(badAudience)).authenticated, false);

    const futureNbf = await signAdminSessionToken({
      sub: "u1",
      role: "customer",
      nbf: nowSec + 120,
      exp: nowSec + 600,
    });
    assert.equal((await verifySessionToken(futureNbf)).authenticated, false);

    const oversizedTtl = await signAdminSessionToken({
      sub: "u1",
      role: "customer",
      iat: nowSec,
      exp: nowSec + 86400 * 30,
    });
    assert.equal((await verifySessionToken(oversizedTtl)).authenticated, false);
  });

  it("blocks cross-purpose misuse of refresh, mfa_pending, and ai_confirm tokens", async () => {
    const nowSec = Math.floor(Date.now() / 1000);

    const mfaToken = await signAdminSessionToken(
      {
        sub: "u1",
        role: "mfa_pending",
        purpose: "mfa_pending",
        exp: nowSec + 300,
      },
      { purpose: "mfa_pending" }
    );
    const mfaAsSession = await verifySessionToken(mfaToken);
    assert.equal(mfaAsSession.authorized, false);
    assert.equal(mfaAsSession.status, 403);

    const { confirmToken } = await issueActionConfirmationToken({
      principal: { sub: "u1", role: "customer", tenantId: "powerdigitizing", exp: nowSec + 300 },
      toolName: "cancel_order",
      args: { orderId: "ord_1" },
    });
    const confirmAsSession = await authenticateSessionRequest(
      new Headers({ authorization: `Bearer ${confirmToken}` })
    );
    assert.equal(confirmAsSession.authorized, false);
    assert.equal(confirmAsSession.status, 403);

    const refreshToken = await signAdminSessionToken(
      {
        sub: "u1",
        role: "customer",
        purpose: "refresh",
        familyId: "fam_1",
        exp: nowSec + 3600,
      },
      { purpose: "refresh" }
    );
    // Refresh tokens use cryptographic domain separation and fail verification as access tokens (401)
    const refreshAsSession = await verifySessionToken(refreshToken);
    assert.equal(refreshAsSession.authenticated, false);
    assert.equal(refreshAsSession.status, 401);
  });
});

describe("Key management, rotation & refresh-token rotation workflow", () => {
  it("supports zero-downtime key rotation via kid and rejects weak (<32 char) or unknown keys", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    process.env.JWT_ACTIVE_KID = "k1";
    process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
    const tokenK1 = await signAdminSessionToken({
      sub: "admin-1",
      role: "admin",
      exp: nowSec + 300,
    });

    // Rotate active key to k2 while keeping k1 as previous key
    process.env.JWT_ACTIVE_KID = "k2";
    process.env.ADMIN_SESSION_SECRET = ROTATED_SECRET;
    process.env.JWT_PREVIOUS_KID = "k1";
    process.env.ADMIN_SESSION_PREVIOUS_SECRET = TEST_SECRET;

    const k1StillValid = await verifyAdminSessionToken(tokenK1);
    assert.equal(k1StillValid.authenticated, true);
    assert.equal(k1StillValid.authorized, true);

    const tokenK2 = await signAdminSessionToken({
      sub: "admin-1",
      role: "admin",
      exp: nowSec + 300,
    });
    const headerK2 = JSON.parse(
      Buffer.from(tokenK2.split(".")[0], "base64url").toString("utf8")
    );
    assert.equal(headerK2.kid, "k2");

    // Once previous key is removed, k1 tokens immediately fail verification (401)
    delete process.env.ADMIN_SESSION_PREVIOUS_SECRET;
    const k1Retired = await verifyAdminSessionToken(tokenK1);
    assert.equal(k1Retired.authenticated, false);
    assert.equal(k1Retired.status, 401);

    // Weak secret (< 32 chars) fails closed
    process.env.ADMIN_SESSION_SECRET = "short-key-under-32-chars";
    const weakRes = await verifyAdminSessionToken(tokenK2);
    assert.equal(weakRes.authenticated, false);
    assert.equal(weakRes.status, 401);
  });

  it("rotates refresh tokens on POST /api/auth/refresh and revokes family on reuse", async () => {
    assert.equal(evaluateRouteAccess("/api/auth/refresh", "POST").action, "allow_public");
    process.env.JWT_REFRESH_SECRET = REFRESH_SECRET;

    const userStore = new InMemoryUserStore();
    const challengeStore = new AtomicAuthChallengeStore();
    const refreshStore = new InMemoryRefreshTokenStore();

    const passwordHash = await hashPassword("StrongPass#2026");
    await userStore.createUser({
      id: "usr_rot_1",
      ownerId: "usr_rot_1",
      tenantId: "powerdigitizing",
      email: "rot@example.com",
      name: "Rotator",
      phone: "",
      company: "",
      shippingState: "DE",
      role: "customer",
      permissions: [...ROLE_PERMISSIONS.customer],
      status: "active",
      emailVerified: true,
      passwordHash,
      createdAtIso: new Date().toISOString(),
      updatedAtIso: new Date().toISOString(),
    });

    const loginRes = await handleLoginPost(
      new Request("https://powerdigitizing.com/api/auth/login", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "rot@example.com", password: "StrongPass#2026" }),
      }),
      { userStore, challengeStore, refreshStore }
    );
    assert.equal(loginRes.status, 200);

    const loginCookies = loginRes.headers.get("set-cookie");
    const session1 = extractCookie(loginCookies, ADMIN_SESSION_COOKIE);
    const refresh1 = extractCookie(loginCookies, REFRESH_TOKEN_COOKIE);
    const csrf1 = extractCookie(loginCookies, CSRF_COOKIE_NAME);
    assert.ok(session1.length > 20);
    assert.ok(refresh1.length > 20);
    assert.ok(csrf1.length > 20);

    // Refresh #1 succeeds and rotates access, refresh, and CSRF tokens
    const refreshRes1 = await handleRefreshPost(
      new Request("https://powerdigitizing.com/api/auth/refresh", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "x-csrf-token": csrf1,
          cookie: `${REFRESH_TOKEN_COOKIE}=${encodeURIComponent(refresh1)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(csrf1)}`,
        },
      }),
      { userStore, refreshStore }
    );
    assert.equal(refreshRes1.status, 200);
    const rotCookies = refreshRes1.headers.get("set-cookie");
    const session2 = extractCookie(rotCookies, ADMIN_SESSION_COOKIE);
    const refresh2 = extractCookie(rotCookies, REFRESH_TOKEN_COOKIE);
    const csrf2 = extractCookie(rotCookies, CSRF_COOKIE_NAME);
    assert.notEqual(refresh2, refresh1);
    assert.notEqual(session2, session1);

    // Replaying refresh1 triggers reuse detection -> 401 and revokes entire family + user sessions
    const reuseRes = await handleRefreshPost(
      new Request("https://powerdigitizing.com/api/auth/refresh", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "x-csrf-token": csrf2,
          cookie: `${REFRESH_TOKEN_COOKIE}=${encodeURIComponent(refresh1)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(csrf2)}`,
        },
      }),
      { userStore, refreshStore }
    );
    assert.equal(reuseRes.status, 401);

    // Attacker/victim's rotated refresh2 is now revoked too (401)
    const afterReuseRes = await handleRefreshPost(
      new Request("https://powerdigitizing.com/api/auth/refresh", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "x-csrf-token": csrf2,
          cookie: `${REFRESH_TOKEN_COOKIE}=${encodeURIComponent(refresh2)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(csrf2)}`,
        },
      }),
      { userStore, refreshStore }
    );
    assert.equal(afterReuseRes.status, 401);

    // Session issued before reuse revocation is also revoked
    const postCompromiseSessionCheck = await verifySessionToken(session2);
    assert.equal(postCompromiseSessionCheck.authenticated, false);
    assert.equal(postCompromiseSessionCheck.status, 401);
  });

  it("revokes refresh family upon logout", async () => {
    const userStore = new InMemoryUserStore();
    const challengeStore = new AtomicAuthChallengeStore();
    const refreshStore = new InMemoryRefreshTokenStore();
    const passwordHash = await hashPassword("StrongPass#2026");
    await userStore.createUser({
      id: "usr_logout_1",
      ownerId: "usr_logout_1",
      tenantId: "powerdigitizing",
      email: "logout@example.com",
      name: "Logout User",
      phone: "",
      company: "",
      shippingState: "DE",
      role: "customer",
      permissions: [...ROLE_PERMISSIONS.customer],
      status: "active",
      emailVerified: true,
      passwordHash,
      createdAtIso: new Date().toISOString(),
      updatedAtIso: new Date().toISOString(),
    });

    const loginRes = await handleLoginPost(
      new Request("https://powerdigitizing.com/api/auth/login", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "logout@example.com", password: "StrongPass#2026" }),
      }),
      { userStore, challengeStore, refreshStore }
    );
    const cookies = loginRes.headers.get("set-cookie");
    const sessionToken = extractCookie(cookies, ADMIN_SESSION_COOKIE);
    const refreshToken = extractCookie(cookies, REFRESH_TOKEN_COOKIE);
    const csrfToken = extractCookie(cookies, CSRF_COOKIE_NAME);

    const logoutRes = await handleLogoutPost(
      new Request("https://powerdigitizing.com/api/auth/logout", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "x-csrf-token": csrfToken,
          cookie: `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(sessionToken)}; ${REFRESH_TOKEN_COOKIE}=${encodeURIComponent(refreshToken)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(csrfToken)}`,
        },
      }),
      { refreshStore }
    );
    assert.equal(logoutRes.status, 200);

    const postLogoutRefresh = await handleRefreshPost(
      new Request("https://powerdigitizing.com/api/auth/refresh", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "x-csrf-token": csrfToken,
          cookie: `${REFRESH_TOKEN_COOKIE}=${encodeURIComponent(refreshToken)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(csrfToken)}`,
        },
      }),
      { userStore, refreshStore }
    );
    assert.equal(postLogoutRefresh.status, 401);
  });
});
