import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ADMIN_SESSION_COOKIE,
  REFRESH_TOKEN_COOKIE,
  buildLogoutCookieHeader,
  buildRefreshCookieHeader,
  buildSessionCookieHeader,
  evaluateRouteAccess,
  isTrustedRequestOrigin,
  resetRateLimitStore,
  signAdminSessionToken,
} from "../lib/access-control";
import {
  CSRF_COOKIE_NAME,
  generateSignedCsrfToken,
  handleCsrfTokenGet,
  verifySignedCsrfToken,
} from "../lib/csrf";
import { handleLogoutPost, handleRefreshPost } from "../lib/auth-flows";
import { InMemoryUserStore, ROLE_PERMISSIONS, handleProfileRequest, hashPassword } from "../lib/users";
import { handleContactPost } from "../lib/lead-handlers";
import { handleCheckoutPost } from "../lib/pricing";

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

describe("Double-submit signed CSRF token lifecycle & cookie SameSite settings", () => {
  it("issues signed CSRF token on GET /api/auth/csrf without mutating state", async () => {
    assert.equal(evaluateRouteAccess("/api/auth/csrf", "GET").action, "allow_public");
    assert.equal(evaluateRouteAccess("/api/auth/csrf", "POST").action, "method_not_allowed");

    const res = await handleCsrfTokenGet(
      new Request("https://powerdigitizing.com/api/auth/csrf", {
        method: "GET",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
        },
      })
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const setCookie = res.headers.get("set-cookie") ?? "";
    assert.ok(setCookie.includes(`${CSRF_COOKIE_NAME}=`));
    assert.ok(setCookie.includes("SameSite=Lax"));

    const body = (await res.json()) as { success: boolean; csrfToken: string };
    assert.equal(body.success, true);
    assert.equal(await verifySignedCsrfToken(body.csrfToken), true);
  });

  it("enforces HttpOnly + SameSite=Lax on session cookie and SameSite=Strict on refresh cookie", () => {
    const sess = buildSessionCookieHeader("tok", 900, true);
    assert.ok(sess.includes("HttpOnly"));
    assert.ok(sess.includes("SameSite=Lax"));
    assert.ok(sess.includes("Secure"));

    const ref = buildRefreshCookieHeader("ref", 3600, true);
    assert.ok(ref.includes("HttpOnly"));
    assert.ok(ref.includes("SameSite=Strict"));
    assert.ok(ref.includes("Path=/api/auth"));
    assert.ok(ref.includes("Secure"));

    const clr = buildLogoutCookieHeader(true);
    assert.ok(clr.includes("Max-Age=0"));
  });

  it("blocks cookie-authenticated mutations lacking valid matching signed X-CSRF-Token (403)", async () => {
    const userStore = new InMemoryUserStore();
    await userStore.createUser({
      id: "usr_csrf_1",
      ownerId: "usr_csrf_1",
      tenantId: "powerdigitizing",
      email: "csrf@example.com",
      name: "CSRF User",
      phone: "",
      company: "",
      shippingState: "DE",
      role: "customer",
      permissions: [...ROLE_PERMISSIONS.customer],
      status: "active",
      emailVerified: true,
      passwordHash: await hashPassword("StrongPass!2026"),
      createdAtIso: new Date().toISOString(),
      updatedAtIso: new Date().toISOString(),
    });

    const sessionJwt = await signAdminSessionToken({
      sub: "usr_csrf_1",
      role: "customer",
      tenantId: "powerdigitizing",
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const csrfToken = await generateSignedCsrfToken(300);

    // 1. Missing X-CSRF-Token on PATCH /api/account/profile -> 403
    const missingHeaderRes = await handleProfileRequest(
      new Request("https://powerdigitizing.com/api/account/profile", {
        method: "PATCH",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
          cookie: `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(sessionJwt)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(csrfToken)}`,
        },
        body: JSON.stringify({ name: "Updated" }),
      }),
      { store: userStore }
    );
    assert.equal(missingHeaderRes.status, 403);

    // 2. Forged/unsigned matching CSRF cookie+header (cookie-tossing attempt) -> 403
    const forgedToken = "a".repeat(32) + ".9999999999." + "b".repeat(64);
    const forgedRes = await handleLogoutPost(
      new Request("https://powerdigitizing.com/api/auth/logout", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "x-csrf-token": forgedToken,
          cookie: `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(sessionJwt)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(forgedToken)}`,
        },
      })
    );
    assert.equal(forgedRes.status, 403);

    // 3. Mismatched cookie vs header on /api/checkout or /api/auth/refresh -> 403
    const checkoutMismatch = await handleCheckoutPost(
      new Request("https://powerdigitizing.com/api/checkout", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          cookie: `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(sessionJwt)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(forgedToken)}`,
        },
        body: JSON.stringify({ items: [{ sku: "embroidered-patches", quantity: 10 }] }),
      })
    );
    assert.equal(checkoutMismatch.status, 403);

    const refreshMissingCsrf = await handleRefreshPost(
      new Request("https://powerdigitizing.com/api/auth/refresh", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          cookie: `${REFRESH_TOKEN_COOKIE}=dummy`,
        },
      })
    );
    assert.equal(refreshMissingCsrf.status, 403);

    // 4. Valid matching signed CSRF token + cookie succeeds (200)
    const validPatchRes = await handleProfileRequest(
      new Request("https://powerdigitizing.com/api/account/profile", {
        method: "PATCH",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          cookie: `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(sessionJwt)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(csrfToken)}`,
        },
        body: JSON.stringify({ name: "Verified CSRF Update" }),
      }),
      { store: userStore }
    );
    assert.equal(validPatchRes.status, 200);
  });
});

describe("Strict Origin / Referer / Sec-Fetch-Site / Content-Type & GET safety", () => {
  it("blocks cross-site Referer without Origin, Origin: null, Sec-Fetch-Site: same-site without Origin, and HTTPS downgrade", () => {
    const trustedDomains = ["powerdigitizing.com"];

    // Cross-origin Referer with no Origin header -> blocked
    assert.equal(
      isTrustedRequestOrigin(
        new Headers({
          host: "powerdigitizing.com",
          referer: "https://evil.example/attack.html",
        }),
        trustedDomains
      ),
      false
    );

    // Origin: null (sandboxed iframe CSRF) -> blocked
    assert.equal(
      isTrustedRequestOrigin(
        new Headers({
          host: "powerdigitizing.com",
          origin: "null",
        }),
        trustedDomains
      ),
      false
    );

    // Sec-Fetch-Site: same-site (untrusted subdomain) without Origin/Referer -> blocked
    assert.equal(
      isTrustedRequestOrigin(
        new Headers({
          host: "powerdigitizing.com",
          "sec-fetch-site": "same-site",
        }),
        trustedDomains
      ),
      false
    );

    // Downgraded http:// Origin on https request -> blocked
    assert.equal(
      isTrustedRequestOrigin(
        new Headers({
          host: "powerdigitizing.com",
          "x-forwarded-proto": "https",
          origin: "http://powerdigitizing.com",
        }),
        trustedDomains
      ),
      false
    );

    // Same-origin HTTPS Origin -> allowed
    assert.equal(
      isTrustedRequestOrigin(
        new Headers({
          host: "powerdigitizing.com",
          "x-forwarded-proto": "https",
          origin: "https://powerdigitizing.com",
          "sec-fetch-site": "same-origin",
        }),
        trustedDomains
      ),
      true
    );
  });

  it("blocks text/plain and form-urlencoded simple-CORS CSRF on POST /api/contact (415)", async () => {
    for (const badMime of ["text/plain", "application/x-www-form-urlencoded"]) {
      const res = await handleContactPost(
        new Request("https://powerdigitizing.com/api/contact", {
          method: "POST",
          headers: {
            host: "powerdigitizing.com",
            origin: "https://powerdigitizing.com",
            "content-type": badMime,
          },
          body: '{"name":"Alice","email":"a@example.com","message":"hi"}',
        })
      );
      assert.equal(res.status, 415);
    }
  });

  it("ensures GET requests are disabled on all state-changing API endpoints", () => {
    const mutatingEndpoints = [
      "/api/contact",
      "/api/quote",
      "/api/checkout",
      "/api/payments/verify",
      "/api/payments/webhook",
      "/api/rewards/redeem",
      "/api/auth/register",
      "/api/auth/login",
      "/api/auth/logout",
      "/api/auth/refresh",
      "/api/auth/otp/request",
      "/api/auth/otp/verify",
      "/api/auth/2fa/verify",
      "/api/auth/recovery/request",
      "/api/auth/recovery/confirm",
      "/api/files/upload",
      "/api/ai/assistant",
    ];

    for (const endpoint of mutatingEndpoints) {
      const decision = evaluateRouteAccess(endpoint, "GET");
      assert.equal(
        decision.action,
        "method_not_allowed",
        `Expected GET to be disallowed on ${endpoint}`
      );
    }

    // Confirm on-disk API route files only export GET on strictly read-only endpoints
    const allowedGetRoutes = new Set([
      "app/api/account/profile/route.ts",
      "app/api/admin/audit/route.ts",
      "app/api/files/[fileId]/route.ts",
      "app/api/auth/csrf/route.ts",
    ]);
    const apiRoot = path.join(ROOT, "app", "api");
    const stack = [apiRoot];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.name === "route.ts") {
          const rel = path.relative(ROOT, full).replace(/\\/g, "/");
          const src = fs.readFileSync(full, "utf8");
          if (/export\s+async\s+function\s+GET\b/.test(src)) {
            assert.equal(
              allowedGetRoutes.has(rel),
              true,
              `Unexpected GET export in state-changing route ${rel}`
            );
          }
        }
      }
    }
  });
});
