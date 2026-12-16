import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  ADMIN_SESSION_COOKIE,
  authenticateAdminRequest,
  evaluateRouteAccess,
  isTrustedRequestOrigin,
  resetRateLimitStore,
  resolveRequestHost,
  sanitizeTenantHost,
  signAdminSessionToken,
  verifyAdminSessionToken,
} from "../lib/access-control";
import {
  handleAdminAuditGet,
  handleContactPost,
  handleQuotePost,
} from "../lib/lead-handlers";

const TEST_SECRET = "test-admin-session-secret-0123456789abcdef";
const TEST_API_KEY = "test-admin-api-key-0123456789abcdef";

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_FETCH = globalThis.fetch;

beforeEach(() => {
  resetRateLimitStore();
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
  process.env.ADMIN_API_KEY = TEST_API_KEY;
  process.env.NOTIFICATION_EMAIL = "internal-secret@powerdigitizing.com";
  process.env.RESEND_API_KEY = "re_test_key_placeholder";
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  globalThis.fetch = ORIGINAL_FETCH;
});

describe("Deny-by-default route & API access policy", () => {
  it("denies privileged page prefixes by default", () => {
    for (const path of ["/admin", "/admin/leads", "/dashboard", "/internal/config"]) {
      const decision = evaluateRouteAccess(path, "GET");
      assert.equal(decision.action, "require_admin");
      if (decision.action === "require_admin") {
        assert.equal(decision.isApi, false);
      }
    }
  });

  it("denies unallowlisted API endpoints by default", () => {
    for (const path of ["/api/admin/audit", "/api/users", "/api/quotes", "/api/internal"]) {
      const decision = evaluateRouteAccess(path, "GET");
      assert.equal(decision.action, "require_admin");
      if (decision.action === "require_admin") {
        assert.equal(decision.isApi, true);
      }
    }
  });

  it("rejects unsupported HTTP methods on public lead endpoints", () => {
    assert.deepEqual(evaluateRouteAccess("/api/contact", "GET"), {
      action: "method_not_allowed",
      allowedMethods: ["POST"],
    });
    assert.deepEqual(evaluateRouteAccess("/api/quote", "DELETE"), {
      action: "method_not_allowed",
      allowedMethods: ["POST"],
    });
  });

  it("allows explicitly allowlisted public pages and POST lead endpoints", () => {
    assert.equal(evaluateRouteAccess("/", "GET").action, "allow_public");
    assert.equal(evaluateRouteAccess("/quote", "GET").action, "allow_public");
    assert.equal(evaluateRouteAccess("/contact", "GET").action, "allow_public");
    assert.equal(evaluateRouteAccess("/blog/custom-patches", "GET").action, "allow_public");
    assert.equal(evaluateRouteAccess("/collections/pvc-patches", "GET").action, "allow_public");
    assert.equal(evaluateRouteAccess("/api/contact", "POST").action, "allow_public");
    assert.equal(evaluateRouteAccess("/api/quote", "POST").action, "allow_public");
  });
});

describe("Server-side authentication & authorization", () => {
  it("fails closed (401) when ADMIN_SESSION_SECRET is missing", async () => {
    const validToken = await signAdminSessionToken(
      { sub: "admin-1", role: "admin", exp: Math.floor(Date.now() / 1000) + 300 },
      TEST_SECRET
    );
    delete process.env.ADMIN_SESSION_SECRET;
    delete process.env.ADMIN_API_KEY;

    const result = await authenticateAdminRequest(
      new Headers({ authorization: `Bearer ${validToken}` })
    );
    assert.equal(result.authenticated, false);
    assert.equal(result.authorized, false);
    if (!result.authorized) {
      assert.equal(result.status, 401);
    }
  });

  it("rejects unauthenticated requests with 401", async () => {
    const result = await authenticateAdminRequest(new Headers());
    assert.equal(result.authenticated, false);
    assert.equal(result.authorized, false);
    if (!result.authorized) {
      assert.equal(result.status, 401);
    }
  });

  it("rejects tampered tokens with 401", async () => {
    const token = await signAdminSessionToken({
      sub: "admin-1",
      role: "admin",
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const [header, body, sig] = token.split(".");
    const tamperedSig = sig.slice(0, -2) + (sig.endsWith("aa") ? "bb" : "aa");
    const result = await verifyAdminSessionToken(`${header}.${body}.${tamperedSig}`);
    assert.equal(result.authenticated, false);
    assert.equal(result.authorized, false);
    if (!result.authorized) {
      assert.equal(result.status, 401);
    }
  });

  it("rejects expired tokens with 401", async () => {
    const expired = await signAdminSessionToken({
      sub: "admin-1",
      role: "admin",
      exp: Math.floor(Date.now() / 1000) - 10,
    });
    const result = await verifyAdminSessionToken(expired);
    assert.equal(result.authenticated, false);
    assert.equal(result.authorized, false);
    if (!result.authorized) {
      assert.equal(result.status, 401);
    }
  });

  it("rejects authenticated non-admin role with 403 Forbidden", async () => {
    const customerToken = await signAdminSessionToken({
      sub: "cust-42",
      role: "customer",
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const result = await authenticateAdminRequest(
      new Headers({ authorization: `Bearer ${customerToken}` })
    );
    assert.equal(result.authenticated, true);
    assert.equal(result.authorized, false);
    if (result.authenticated && !result.authorized) {
      assert.equal(result.status, 403);
    }
  });

  it("accepts valid admin cookie and rejects wrong API key", async () => {
    const adminToken = await signAdminSessionToken({
      sub: "admin-1",
      role: "admin",
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const cookieAuth = await authenticateAdminRequest(
      new Headers({ cookie: `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(adminToken)}` })
    );
    assert.equal(cookieAuth.authenticated, true);
    assert.equal(cookieAuth.authorized, true);

    const badKeyAuth = await authenticateAdminRequest(
      new Headers({ "x-admin-api-key": "wrong-key-value-1234567890" })
    );
    assert.equal(badKeyAuth.authenticated, false);
    assert.equal(badKeyAuth.authorized, false);
  });
});

describe("Admin endpoint server-side enforcement (handleAdminAuditGet)", () => {
  it("returns 401 for unauthenticated requests", async () => {
    const req = new Request("https://powerdigitizing.com/api/admin/audit", {
      method: "GET",
    });
    const res = await handleAdminAuditGet(req);
    assert.equal(res.status, 401);
  });

  it("returns 403 for non-admin user tokens", async () => {
    const userToken = await signAdminSessionToken({
      sub: "user-9",
      role: "user",
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const req = new Request("https://powerdigitizing.com/api/admin/audit", {
      method: "GET",
      headers: { authorization: `Bearer ${userToken}` },
    });
    const res = await handleAdminAuditGet(req);
    assert.equal(res.status, 403);
  });

  it("returns 405 for disallowed HTTP methods", async () => {
    const req = new Request("https://powerdigitizing.com/api/admin/audit", {
      method: "POST",
    });
    const res = await handleAdminAuditGet(req);
    assert.equal(res.status, 405);
  });

  it("returns 200 with policy summary for verified admin", async () => {
    const adminToken = await signAdminSessionToken({
      sub: "admin-root",
      role: "admin",
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const req = new Request("https://powerdigitizing.com/api/admin/audit", {
      method: "GET",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const res = await handleAdminAuditGet(req);
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      success: boolean;
      principal: { sub: string; role: string };
      accessPolicy: { defaultDecision: string };
    };
    assert.equal(json.success, true);
    assert.equal(json.principal.role, "admin");
    assert.equal(json.accessPolicy.defaultDecision, "deny");
  });
});

describe("Tenant host spoofing & origin CSRF protections", () => {
  it("ignores spoofed x-tenant-host and rejects invalid host syntax", () => {
    assert.equal(sanitizeTenantHost("evil.com/admin"), "");
    assert.equal(sanitizeTenantHost("powerdigitizing.com:443"), "powerdigitizing.com");

    const headers = new Headers({
      host: "powerdigitizing.com",
      "x-tenant-host": "client-001.example.com",
    });
    assert.equal(resolveRequestHost(headers), "powerdigitizing.com");
  });

  it("blocks cross-origin browser requests", () => {
    const crossSiteHeaders = new Headers({
      host: "powerdigitizing.com",
      origin: "https://attacker.example",
      "sec-fetch-site": "cross-site",
    });
    assert.equal(
      isTrustedRequestOrigin(crossSiteHeaders, ["powerdigitizing.com"]),
      false
    );

    const sameSiteHeaders = new Headers({
      host: "powerdigitizing.com",
      origin: "https://powerdigitizing.com",
      "sec-fetch-site": "same-origin",
    });
    assert.equal(
      isTrustedRequestOrigin(sameSiteHeaders, ["powerdigitizing.com"]),
      true
    );
  });
});

describe("Public lead endpoints authorization, validation & anti-leakage", () => {
  it("blocks cross-origin POST /api/contact with 403", async () => {
    const req = new Request("https://powerdigitizing.com/api/contact", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Alice",
        email: "alice@example.com",
        message: "Hello",
      }),
    });
    const res = await handleContactPost(req);
    assert.equal(res.status, 403);
  });

  it("rejects invalid contact payloads with 400", async () => {
    const req = new Request("https://powerdigitizing.com/api/contact", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "",
        email: "not-an-email",
        message: "",
      }),
    });
    const res = await handleContactPost(req);
    assert.equal(res.status, 400);
  });

  it("rejects disallowed attachment extensions on POST /api/quote with 400", async () => {
    const fd = new FormData();
    fd.set("name", "Bob");
    fd.set("email", "bob@example.com");
    fd.set(
      "attachment",
      new File(["alert(1)"], "malicious.html", { type: "text/html" })
    );

    const req = new Request("https://powerdigitizing.com/api/quote", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
      },
      body: fd,
    });
    const res = await handleQuotePost(req);
    assert.equal(res.status, 400);
  });

  it("does not leak internal notification emails in POST /api/contact response", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: "email_123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const req = new Request("https://powerdigitizing.com/api/contact", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.10",
      },
      body: JSON.stringify({
        name: "Jane Doe",
        email: "jane@example.com",
        message: "Need custom patches",
      }),
    });
    const res = await handleContactPost(req);
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    assert.equal(bodyText.includes("internal-secret@powerdigitizing.com"), false);
    assert.equal(bodyText.includes("jeffsmith.powerdigitizing@gmail.com"), false);
    assert.equal(bodyText.includes("design@powerdigitizing.com"), false);
  });

  it("enforces rate limiting (429) after repeated submissions from same IP", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: "email_123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const makeReq = () =>
      new Request("https://powerdigitizing.com/api/contact", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.77",
        },
        body: JSON.stringify({
          name: "Rate Tester",
          email: "rate@example.com",
          message: "Testing rate limit",
        }),
      });

    for (let i = 0; i < 10; i += 1) {
      const res = await handleContactPost(makeReq());
      assert.equal(res.status, 200);
    }

    const blocked = await handleContactPost(makeReq());
    assert.equal(blocked.status, 429);
  });
});
