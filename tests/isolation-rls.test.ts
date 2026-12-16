import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  authenticateAdminRequest,
  authorizeObjectAccess,
  authorizeUserScope,
  resetRateLimitStore,
  type AdminTokenPayload,
} from "../lib/access-control";
import {
  projectFileMetadataView,
  projectOrderView,
  queryAuthorizedFilesView,
  queryAuthorizedOrdersView,
  type FileRecordLike,
  type OrderRecordLike,
} from "../lib/query-security";

const ROOT = process.cwd();
const ORIGINAL_ENV = { ...process.env };

const TENANT_A_USER_1: AdminTokenPayload = {
  sub: "usr_a1",
  role: "customer",
  tenantId: "powerdigitizing",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const TENANT_A_USER_2: AdminTokenPayload = {
  sub: "usr_a2",
  role: "customer",
  tenantId: "powerdigitizing",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const TENANT_A_ADMIN: AdminTokenPayload = {
  sub: "adm_a",
  role: "admin",
  tenantId: "powerdigitizing",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const TENANT_B_ADMIN: AdminTokenPayload = {
  sub: "adm_b",
  role: "admin",
  tenantId: "american-patches",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const TENANTLESS_ADMIN: AdminTokenPayload = {
  sub: "adm_global_attempt",
  role: "admin",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const SAMPLE_ORDERS: OrderRecordLike[] = [
  {
    id: "ord_a1",
    ownerId: "usr_a1",
    tenantId: "powerdigitizing",
    currency: "USD",
    expectedTotalCents: 2500,
    paymentStatus: "paid",
    fulfillmentStatus: "fulfilled",
    verifiedProviderTxId: "pi_secret_internal_1",
  },
  {
    id: "ord_a2",
    ownerId: "usr_a2",
    tenantId: "powerdigitizing",
    currency: "USD",
    expectedTotalCents: 4900,
    paymentStatus: "paid",
    fulfillmentStatus: "unfulfilled",
    verifiedProviderTxId: "pi_secret_internal_2",
  },
  {
    id: "ord_b1",
    ownerId: "usr_b1",
    tenantId: "american-patches",
    currency: "USD",
    expectedTotalCents: 9900,
    paymentStatus: "paid",
    fulfillmentStatus: "fulfilled",
    verifiedProviderTxId: "pi_secret_internal_3",
  },
];

const SAMPLE_FILES: FileRecordLike[] = [
  {
    id: "fil_a1",
    ownerId: "usr_a1",
    tenantId: "powerdigitizing",
    storageKey: "isolated-uploads/powerdigitizing/fil_a1.png",
    safeFilename: "logo-a1.png",
    mimeType: "image/png",
    sizeBytes: 1024,
    scanStatus: "clean",
    uploadedAtIso: "2026-12-01T00:00:00Z",
    sharedWith: ["usr_a2"],
  },
  {
    id: "fil_b1",
    ownerId: "usr_b1",
    tenantId: "american-patches",
    storageKey: "isolated-uploads/american-patches/fil_b1.pdf",
    safeFilename: "art-b1.pdf",
    mimeType: "application/pdf",
    sizeBytes: 2048,
    scanStatus: "clean",
    uploadedAtIso: "2026-12-01T00:00:00Z",
    sharedWith: ["usr_a1"], // must still fail cross-tenant
  },
];

beforeEach(() => {
  resetRateLimitStore();
  process.env.ADMIN_API_KEY = "test-admin-api-key-0123456789abcdef";
  process.env.ADMIN_SERVICE_TENANT_ID = "powerdigitizing";
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("Cross-user & cross-tenant database views and function isolation", () => {
  it("blocks tenantless principals from bypassing cross-tenant isolation", () => {
    const decision = authorizeObjectAccess(TENANTLESS_ADMIN, SAMPLE_ORDERS[0], "read");
    assert.equal(decision.allowed, false);
    if (!decision.allowed) {
      assert.equal(decision.status, 403);
    }
  });

  it("restricts queryAuthorizedOrdersView strictly to authorized user & tenant records and redacts internal provider tx IDs", () => {
    const userA1View = queryAuthorizedOrdersView(TENANT_A_USER_1, SAMPLE_ORDERS);
    assert.equal(userA1View.length, 1);
    assert.equal(userA1View[0].id, "ord_a1");
    assert.equal("verifiedProviderTxId" in userA1View[0], false);

    // Tenant A admin sees only Tenant A orders (2), never Tenant B (ord_b1)
    const adminAView = queryAuthorizedOrdersView(TENANT_A_ADMIN, SAMPLE_ORDERS);
    assert.deepEqual(
      adminAView.map((o) => o.id),
      ["ord_a1", "ord_a2"]
    );

    // Tenant B admin sees only Tenant B orders (1), never Tenant A
    const adminBView = queryAuthorizedOrdersView(TENANT_B_ADMIN, SAMPLE_ORDERS);
    assert.deepEqual(
      adminBView.map((o) => o.id),
      ["ord_b1"]
    );

    assert.equal(projectOrderView(TENANT_A_USER_2, SAMPLE_ORDERS[0]), null);
  });

  it("enforces same-tenant boundary on shared files and strips internal storageKey paths in view projections", () => {
    // usr_a2 can view fil_a1 via same-tenant share, never fil_b1
    const filesForA2 = queryAuthorizedFilesView(TENANT_A_USER_2, SAMPLE_FILES);
    assert.equal(filesForA2.length, 1);
    assert.equal(filesForA2[0].id, "fil_a1");
    assert.equal("storageKey" in filesForA2[0], false);

    // usr_a1 cannot read fil_b1 even when listed in sharedWith because tenantId differs
    assert.equal(projectFileMetadataView(TENANT_A_USER_1, SAMPLE_FILES[1]), null);
  });

  it("binds privileged ADMIN_API_KEY service account to explicit tenant scope", async () => {
    const auth = await authenticateAdminRequest(
      new Headers({
        "x-admin-api-key": "test-admin-api-key-0123456789abcdef",
        "x-tenant-host": "american-patches.com",
      })
    );
    assert.equal(auth.authenticated, true);
    assert.equal(auth.authorized, true);
    if (auth.authenticated && auth.authorized) {
      assert.equal(auth.principal.tenantId, "powerdigitizing");
      const crossTenant = authorizeUserScope(
        auth.principal,
        "usr_b1",
        "american-patches"
      );
      assert.equal(crossTenant.allowed, false);
      assert.equal(
        authorizeObjectAccess(auth.principal, SAMPLE_ORDERS[2], "read").allowed,
        false
      );
    }
  });
});

describe("Firestore RLS & Storage security rules policy checks", () => {
  it("enforces non-empty uid/tenant checks and client lockdown on privileged collections in firestore.rules", () => {
    const rules = fs.readFileSync(path.join(ROOT, "firestore.rules"), "utf8");
    assert.ok(rules.includes("request.auth.uid.size() > 0"));
    assert.ok(rules.includes("request.auth.token.tenantId.size() > 0"));
    assert.ok(rules.includes("match /auditLogs/{logId}"));
    assert.ok(rules.includes("match /refreshTokens/{jti}"));
    assert.ok(rules.includes("match /authChallenges/{challengeId}"));
    assert.ok(rules.includes("match /adminConfig/{docId}"));
    assert.ok(rules.includes("match /files/{fileId}"));
  });

  it("enforces isolated tenant/user create-only permissions and denies list/overwrite in storage.rules", () => {
    const storageRules = fs.readFileSync(path.join(ROOT, "storage.rules"), "utf8");
    assert.ok(storageRules.includes("allow get: if matchesTenant(tenantId) && request.auth.uid == userId;"));
    assert.ok(storageRules.includes("allow list: if false;"));
    assert.ok(storageRules.includes("allow create: if matchesTenant(tenantId)"));
    assert.ok(storageRules.includes("allow update, delete: if false;"));
    assert.ok(storageRules.includes("fileName.matches("));
  });
});
