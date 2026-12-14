import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateRouteAccess,
  resetRateLimitStore,
  signAdminSessionToken,
} from "../lib/access-control";
import {
  InMemoryUserStore,
  ROLE_PERMISSIONS,
  handleAdminRoleAssignPatch,
  handleProfileRequest,
  handleRegisterPost,
  hasPermission,
  type UserAccountRecord,
} from "../lib/users";

const TEST_SECRET = "test-admin-session-secret-0123456789abcdef";
const ORIGINAL_ENV = { ...process.env };

let store: InMemoryUserStore;

function seedUserRecord(
  overrides: Partial<UserAccountRecord> = {}
): UserAccountRecord {
  const id = overrides.id ?? "usr_alice";
  const role = overrides.role ?? "customer";
  return {
    id,
    ownerId: id,
    tenantId: "powerdigitizing",
    email: "alice@example.com",
    name: "Alice",
    phone: "+13165550100",
    company: "Alice Apparel",
    shippingState: "DE",
    role,
    permissions: [...ROLE_PERMISSIONS[role]],
    status: "active",
    passwordHash: "pbkdf2_sha256$100000$salt$hash",
    createdAtIso: "2026-12-01T00:00:00Z",
    updatedAtIso: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

beforeEach(async () => {
  resetRateLimitStore();
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
  store = new InMemoryUserStore();
  await store.createUser(seedUserRecord({ id: "usr_alice", email: "alice@example.com" }));
  await store.createUser(seedUserRecord({ id: "usr_bob", email: "bob@example.com" }));
  await store.createUser(
    seedUserRecord({
      id: "usr_staff",
      email: "staff@powerdigitizing.com",
      role: "staff",
    })
  );
  await store.createUser(
    seedUserRecord({
      id: "usr_admin",
      email: "admin@powerdigitizing.com",
      role: "admin",
    })
  );
  await store.createUser(
    seedUserRecord({
      id: "usr_tenant_b",
      tenantId: "american-patches",
      email: "bob-b@theamericanpatches.com",
      role: "customer",
    })
  );
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("RBAC route policies & server-side permission matrix", () => {
  it("enforces route policy for register, profile, and admin role management", () => {
    assert.equal(evaluateRouteAccess("/api/auth/register", "POST").action, "allow_public");
    assert.equal(evaluateRouteAccess("/api/auth/register", "GET").action, "method_not_allowed");
    assert.equal(evaluateRouteAccess("/api/account/profile", "GET").action, "require_authenticated");
    assert.equal(evaluateRouteAccess("/api/account/profile", "PATCH").action, "require_authenticated");
    assert.equal(evaluateRouteAccess("/api/account/profile", "DELETE").action, "method_not_allowed");
    assert.equal(evaluateRouteAccess("/api/admin/users/usr_alice/role", "PATCH").action, "require_admin");
  });

  it("derives permissions strictly from server ROLE_PERMISSIONS", () => {
    assert.equal(hasPermission({ role: "customer" }, "profile:update:own"), true);
    assert.equal(hasPermission({ role: "customer" }, "users:role:assign"), false);
    assert.equal(hasPermission({ role: "staff" }, "orders:read:tenant"), true);
    assert.equal(hasPermission({ role: "staff" }, "users:role:assign"), false);
    assert.equal(hasPermission({ role: "admin" }, "users:role:assign"), true);
    assert.equal(hasPermission({ role: "super_admin_hack" }, "users:role:assign"), false);
  });
});

describe("Registration server-side role assignment & privilege-escalation prevention", () => {
  it("always assigns customer role server-side and strips passwordHash from response", async () => {
    const req = new Request("https://powerdigitizing.com/api/auth/register", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: "newuser@example.com",
        password: "StrongPassword!123",
        name: "New Customer",
      }),
    });

    const res = await handleRegisterPost(req, { store, tenantId: "powerdigitizing" });
    assert.equal(res.status, 201);
    const json = (await res.json()) as {
      success: boolean;
      user: { role: string; permissions: string[]; passwordHash?: string };
    };
    assert.equal(json.success, true);
    assert.equal(json.user.role, "customer");
    assert.deepEqual(json.user.permissions, [...ROLE_PERMISSIONS.customer]);
    assert.equal("passwordHash" in json.user, false);
  });

  it("rejects any attempt to inject role, permissions, isAdmin, or tenantId on registration (403)", async () => {
    for (const override of [
      { role: "admin" },
      { roles: ["admin"] },
      { permissions: ["users:role:assign"] },
      { isAdmin: true },
      { tenantId: "american-patches" },
      { userId: "usr_admin" },
    ]) {
      const req = new Request("https://powerdigitizing.com/api/auth/register", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: "attacker@example.com",
          password: "StrongPassword!123",
          name: "Attacker",
          ...override,
        }),
      });
      const res = await handleRegisterPost(req, { store, tenantId: "powerdigitizing" });
      assert.equal(res.status, 403);
    }
  });
});

describe("Profile updates: ownership & privileged-field protection", () => {
  it("allows owner to read and update allowed profile fields only", async () => {
    const aliceToken = await signAdminSessionToken({
      sub: "usr_alice",
      role: "customer",
      tenantId: "powerdigitizing",
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    const patchReq = new Request("https://powerdigitizing.com/api/account/profile", {
      method: "PATCH",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        authorization: `Bearer ${aliceToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Alice Updated",
        company: "Alice Studios",
        shippingState: "CA",
      }),
    });

    const patchRes = await handleProfileRequest(patchReq, { store });
    assert.equal(patchRes.status, 200);
    const json = (await patchRes.json()) as {
      success: boolean;
      user: { name: string; role: string; shippingState: string };
    };
    assert.equal(json.user.name, "Alice Updated");
    assert.equal(json.user.shippingState, "CA");
    assert.equal(json.user.role, "customer");
  });

  it("blocks cross-account profile read/update (403) and unauthenticated access (401)", async () => {
    const unauthReq = new Request("https://powerdigitizing.com/api/account/profile", {
      method: "GET",
    });
    assert.equal((await handleProfileRequest(unauthReq, { store })).status, 401);

    const aliceToken = await signAdminSessionToken({
      sub: "usr_alice",
      role: "customer",
      tenantId: "powerdigitizing",
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    const crossPatch = new Request(
      "https://powerdigitizing.com/api/account/profile?userId=usr_bob",
      {
        method: "PATCH",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          authorization: `Bearer ${aliceToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Hacked Bob" }),
      }
    );
    assert.equal((await handleProfileRequest(crossPatch, { store })).status, 403);
  });

  it("rejects modifying role, permissions, tenantId, isAdmin, email, or status on profile update (403)", async () => {
    const aliceToken = await signAdminSessionToken({
      sub: "usr_alice",
      role: "customer",
      tenantId: "powerdigitizing",
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    for (const tampered of [
      { role: "admin" },
      { permissions: ["users:role:assign"] },
      { tenantId: "american-patches" },
      { isAdmin: true },
      { status: "suspended" },
      { email: "hijacked@example.com" },
      { loyaltyPoints: 999999 },
    ]) {
      const req = new Request("https://powerdigitizing.com/api/account/profile", {
        method: "PATCH",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          authorization: `Bearer ${aliceToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(tampered),
      });
      assert.equal((await handleProfileRequest(req, { store })).status, 403);
    }
  });
});

describe("Role management & administrative RBAC authorization", () => {
  it("denies role assignment by unauthenticated (401), customer (403), and staff (403) callers", async () => {
    const unauth = new Request(
      "https://powerdigitizing.com/api/admin/users/usr_alice/role",
      {
        method: "PATCH",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ role: "admin" }),
      }
    );
    assert.equal(
      (await handleAdminRoleAssignPatch(unauth, "usr_alice", { store })).status,
      401
    );

    for (const caller of [
      { sub: "usr_alice", role: "customer" },
      { sub: "usr_staff", role: "staff" },
    ]) {
      const token = await signAdminSessionToken({
        ...caller,
        tenantId: "powerdigitizing",
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const req = new Request(
        "https://powerdigitizing.com/api/admin/users/usr_bob/role",
        {
          method: "PATCH",
          headers: {
            host: "powerdigitizing.com",
            origin: "https://powerdigitizing.com",
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ role: "admin" }),
        }
      );
      assert.equal(
        (await handleAdminRoleAssignPatch(req, "usr_bob", { store })).status,
        403
      );
    }
  });

  it("blocks cross-tenant admin role assignment (403) and admin self-demotion (409)", async () => {
    const adminAToken = await signAdminSessionToken({
      sub: "usr_admin",
      role: "admin",
      tenantId: "powerdigitizing",
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    const crossTenantReq = new Request(
      "https://powerdigitizing.com/api/admin/users/usr_tenant_b/role",
      {
        method: "PATCH",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          authorization: `Bearer ${adminAToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ role: "staff" }),
      }
    );
    assert.equal(
      (await handleAdminRoleAssignPatch(crossTenantReq, "usr_tenant_b", { store }))
        .status,
      403
    );

    const selfDemoteReq = new Request(
      "https://powerdigitizing.com/api/admin/users/usr_admin/role",
      {
        method: "PATCH",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          authorization: `Bearer ${adminAToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ role: "customer" }),
      }
    );
    assert.equal(
      (await handleAdminRoleAssignPatch(selfDemoteReq, "usr_admin", { store }))
        .status,
      409
    );
  });

  it("allows same-tenant admin to assign valid role and recalculates permissions server-side", async () => {
    const adminToken = await signAdminSessionToken({
      sub: "usr_admin",
      role: "admin",
      tenantId: "powerdigitizing",
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    // Reject arbitrary permissions field even from admin
    const directPermReq = new Request(
      "https://powerdigitizing.com/api/admin/users/usr_bob/role",
      {
        method: "PATCH",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ role: "staff", permissions: ["users:role:assign"] }),
      }
    );
    assert.equal(
      (await handleAdminRoleAssignPatch(directPermReq, "usr_bob", { store })).status,
      403
    );

    const validReq = new Request(
      "https://powerdigitizing.com/api/admin/users/usr_bob/role",
      {
        method: "PATCH",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ role: "staff" }),
      }
    );
    const res = await handleAdminRoleAssignPatch(validReq, "usr_bob", { store });
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      success: boolean;
      user: { role: string; permissions: string[] };
    };
    assert.equal(json.user.role, "staff");
    assert.deepEqual(json.user.permissions, [...ROLE_PERMISSIONS.staff]);
  });
});
