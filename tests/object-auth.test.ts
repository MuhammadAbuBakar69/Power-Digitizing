import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  authorizeObjectAccess,
  authorizeUserScope,
  resetRateLimitStore,
  signAdminSessionToken,
  validateResourceId,
  verifySessionToken,
  type AdminTokenPayload,
  type OwnedResource,
} from "../lib/access-control";
import {
  handleAdminAuditGet,
  handleContactPost,
  handleQuotePost,
} from "../lib/lead-handlers";

const TEST_SECRET = "test-admin-session-secret-0123456789abcdef";
const ORIGINAL_ENV = { ...process.env };

const TENANT_A_USER_1: AdminTokenPayload = {
  sub: "user-a1",
  role: "customer",
  tenantId: "powerdigitizing",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const TENANT_A_USER_2: AdminTokenPayload = {
  sub: "user-a2",
  role: "customer",
  tenantId: "powerdigitizing",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const TENANT_B_USER_1: AdminTokenPayload = {
  sub: "user-b1",
  role: "customer",
  tenantId: "american-patches",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const TENANT_B_ADMIN: AdminTokenPayload = {
  sub: "admin-b",
  role: "admin",
  tenantId: "american-patches",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const ORDER_A1: OwnedResource = {
  id: "ord_1001",
  ownerId: "user-a1",
  tenantId: "powerdigitizing",
};

const DOC_A1_SHARED: OwnedResource = {
  id: "doc_2001",
  ownerId: "user-a1",
  tenantId: "powerdigitizing",
  sharedWith: ["user-a2"],
};

const DOC_B1: OwnedResource = {
  id: "doc_3001",
  ownerId: "user-b1",
  tenantId: "american-patches",
  sharedWith: ["user-a1"], // must still be blocked across tenants
};

beforeEach(() => {
  resetRateLimitStore();
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("Resource identifier validation", () => {
  it("rejects empty, traversal, and delimiter-injected IDs", () => {
    for (const badId of ["", "   ", "../ord_1", "ord/123", "ord\\123", "ord?x=1", "ord#frag"]) {
      const res = validateResourceId(badId, "orderId");
      assert.equal(res.valid, false);
    }
  });

  it("accepts clean alphanumeric/dash/underscore resource IDs", () => {
    const res = validateResourceId("ord_2026-12_001", "orderId");
    assert.equal(res.valid, true);
    if (res.valid) {
      assert.equal(res.value, "ord_2026-12_001");
    }
  });
});

describe("Object-level authorization (BOLA / IDOR protection)", () => {
  it("allows an owner to read, update, and delete their own order within their tenant", () => {
    for (const action of ["read", "update", "delete"] as const) {
      const res = authorizeObjectAccess(TENANT_A_USER_1, ORDER_A1, action);
      assert.equal(res.allowed, true);
    }
  });

  it("denies Account A2 accessing Account A1's orderId in the same tenant (IDOR)", () => {
    for (const action of ["read", "update", "delete"] as const) {
      const res = authorizeObjectAccess(TENANT_A_USER_2, ORDER_A1, action);
      assert.equal(res.allowed, false);
      if (!res.allowed) {
        assert.equal(res.status, 403);
      }
    }
  });

  it("supports masking unauthorized resource lookups as 404 to prevent ID enumeration", () => {
    const res = authorizeObjectAccess(TENANT_A_USER_2, ORDER_A1, "read", {
      maskUnauthorizedAsNotFound: true,
    });
    assert.equal(res.allowed, false);
    if (!res.allowed) {
      assert.equal(res.status, 404);
    }
  });

  it("allows read-only access for explicitly shared users in the same tenant, but blocks write/delete", () => {
    const readRes = authorizeObjectAccess(TENANT_A_USER_2, DOC_A1_SHARED, "read");
    assert.equal(readRes.allowed, true);

    for (const writeAction of ["update", "delete"] as const) {
      const writeRes = authorizeObjectAccess(TENANT_A_USER_2, DOC_A1_SHARED, writeAction);
      assert.equal(writeRes.allowed, false);
      if (!writeRes.allowed) {
        assert.equal(writeRes.status, 403);
      }
    }
  });

  it("fails closed when resource ownerId or tenantId is missing", () => {
    const missingOwner = authorizeObjectAccess(
      TENANT_A_USER_1,
      { id: "doc_99", tenantId: "powerdigitizing" },
      "read"
    );
    assert.equal(missingOwner.allowed, false);

    const missingTenant = authorizeObjectAccess(
      TENANT_A_USER_1,
      { id: "doc_99", ownerId: "user-a1" },
      "read"
    );
    assert.equal(missingTenant.allowed, false);
  });
});

describe("Cross-account & cross-tenant isolation", () => {
  it("blocks Tenant B user from accessing Tenant A order", () => {
    const res = authorizeObjectAccess(TENANT_B_USER_1, ORDER_A1, "read");
    assert.equal(res.allowed, false);
    if (!res.allowed) {
      assert.equal(res.status, 403);
    }
  });

  it("blocks Tenant B admin from accessing Tenant A order or document", () => {
    const res = authorizeObjectAccess(TENANT_B_ADMIN, ORDER_A1, "read");
    assert.equal(res.allowed, false);
    if (!res.allowed) {
      assert.equal(res.status, 403);
    }
  });

  it("blocks cross-tenant access even if sharedWith contains the caller's userId", () => {
    const res = authorizeObjectAccess(TENANT_A_USER_1, DOC_B1, "read");
    assert.equal(res.allowed, false);
    if (!res.allowed) {
      assert.equal(res.status, 403);
    }
  });

  it("blocks non-admin user from querying another userId via authorizeUserScope", () => {
    const crossUser = authorizeUserScope(
      TENANT_A_USER_1,
      TENANT_A_USER_2.sub,
      TENANT_A_USER_1.tenantId
    );
    assert.equal(crossUser.allowed, false);
    if (!crossUser.allowed) {
      assert.equal(crossUser.status, 403);
    }

    const ownUser = authorizeUserScope(
      TENANT_A_USER_1,
      TENANT_A_USER_1.sub,
      TENANT_A_USER_1.tenantId
    );
    assert.equal(ownUser.allowed, true);
  });

  it("enforces cross-tenant query isolation on handleAdminAuditGet", async () => {
    const tenantAToken = await signAdminSessionToken({
      sub: "admin-a",
      role: "admin",
      tenantId: "powerdigitizing",
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    const verified = await verifySessionToken(tenantAToken);
    assert.equal(verified.authenticated, true);

    const crossTenantReq = new Request(
      "https://powerdigitizing.com/api/admin/audit?tenantId=american-patches",
      {
        method: "GET",
        headers: { authorization: `Bearer ${tenantAToken}` },
      }
    );
    const crossRes = await handleAdminAuditGet(crossTenantReq);
    assert.equal(crossRes.status, 403);

    const sameTenantReq = new Request(
      "https://powerdigitizing.com/api/admin/audit?tenantId=powerdigitizing",
      {
        method: "GET",
        headers: { authorization: `Bearer ${tenantAToken}` },
      }
    );
    const sameRes = await handleAdminAuditGet(sameTenantReq);
    assert.equal(sameRes.status, 200);
  });
});

describe("Public intake identifier tampering & mass-assignment defense", () => {
  it("rejects injected userId / ownerId / tenantId / role on POST /api/contact with 403", async () => {
    for (const tamperedField of [
      { userId: "victim-123" },
      { ownerId: "victim-123" },
      { tenantId: "american-patches" },
      { role: "admin" },
    ]) {
      const req = new Request("https://powerdigitizing.com/api/contact", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Attacker",
          email: "attacker@example.com",
          message: "Trying parameter tampering",
          ...tamperedField,
        }),
      });
      const res = await handleContactPost(req);
      assert.equal(res.status, 403);
    }
  });

  it("rejects injected orderId / quoteId / documentId / toEmail on POST /api/quote with 403", async () => {
    for (const [key, val] of [
      ["orderId", "ord_999"],
      ["quoteId", "qt_999"],
      ["documentId", "doc_999"],
      ["toEmail", "evil@attacker.example"],
    ]) {
      const fd = new FormData();
      fd.set("name", "Attacker");
      fd.set("email", "attacker@example.com");
      fd.set(key, val);

      const req = new Request("https://powerdigitizing.com/api/quote", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
        },
        body: fd,
      });
      const res = await handleQuotePost(req);
      assert.equal(res.status, 403);
    }
  });
});
