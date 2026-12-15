import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  resetRateLimitStore,
  signAdminSessionToken,
  type AdminTokenPayload,
} from "../lib/access-control";
import {
  buildParameterizedFirestoreQuery,
  filterCatalogItems,
  findUnsafeQueryKeys,
  parseStrictQueryParams,
  safeRecordLookup,
  validateSlug,
} from "../lib/query-security";
import { PRICING_CATALOG, calculateTrustedOrderTotals } from "../lib/pricing";
import { handleAdminAuditGet, handleContactPost } from "../lib/lead-handlers";
import {
  InMemoryUserStore,
  ROLE_PERMISSIONS,
  handleProfileRequest,
  handleRegisterPost,
} from "../lib/users";
import { handleAiAssistantPost } from "../lib/ai-guard";

const ROOT = process.cwd();
const TEST_SECRET = "test-admin-session-secret-0123456789abcdef";
const ORIGINAL_ENV = { ...process.env };

const CUSTOMER_PRINCIPAL: AdminTokenPayload = {
  sub: "user_cust_1",
  role: "customer",
  tenantId: "powerdigitizing",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const ADMIN_PRINCIPAL: AdminTokenPayload = {
  sub: "admin_1",
  role: "admin",
  tenantId: "powerdigitizing",
  exp: Math.floor(Date.now() / 1000) + 600,
};

beforeEach(() => {
  resetRateLimitStore();
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("Prototype-key & operator injection protection", () => {
  it("blocks prototype-chain lookups in safeRecordLookup and pricing engine", () => {
    for (const protoKey of ["toString", "constructor", "valueOf", "__proto__", "prototype"]) {
      assert.equal(safeRecordLookup(PRICING_CATALOG, protoKey), undefined);

      const res = calculateTrustedOrderTotals({
        items: [{ sku: protoKey, quantity: 10 }],
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.status, 400);
      }
    }

    const promoProto = calculateTrustedOrderTotals({
      items: [{ sku: "embroidered-patches", quantity: 10 }],
      promoCode: "constructor",
    });
    assert.equal(promoProto.ok, false);
  });

  it("rejects recursive NoSQL operator keys ($ne, $where, dotted paths, __proto__)", () => {
    const injectedJson = JSON.parse(
      '{"items":[{"sku":"embroidered-patches","quantity":10}],"filter":{"$ne":null},"__proto__":{"isAdmin":true}}'
    );
    const unsafe = findUnsafeQueryKeys(injectedJson);
    assert.ok(unsafe.some((k) => k.includes("$ne")));
    assert.ok(unsafe.some((k) => k.includes("__proto__")));

    const dotted = findUnsafeQueryKeys({ "user.role": "admin" });
    assert.equal(dotted.length, 1);

    const checkoutRes = calculateTrustedOrderTotals(injectedJson);
    assert.equal(checkoutRes.ok, false);
    if (!checkoutRes.ok) {
      assert.equal(checkoutRes.status, 400);
    }
  });
});

describe("Strict URL query parameter parsing & HPP protection", () => {
  it("rejects unknown params, duplicate params (HPP), and SQL/NoSQL syntax", async () => {
    const hpp = parseStrictQueryParams(
      "https://powerdigitizing.com/api/account/profile?userId=u1&userId=u2",
      { userId: z.string().optional() }
    );
    assert.equal(hpp.ok, false);

    const unknown = parseStrictQueryParams(
      "https://powerdigitizing.com/api/account/profile?debug=1",
      { userId: z.string().optional() }
    );
    assert.equal(unknown.ok, false);

    for (const bad of ["u1' OR '1'='1", "u1; DROP TABLE users--", "{$ne:null}"]) {
      const sqli = parseStrictQueryParams(
        `https://powerdigitizing.com/api/account/profile?userId=${encodeURIComponent(bad)}`,
        { userId: z.string().optional() }
      );
      assert.equal(sqli.ok, false);
    }
  });

  it("enforces strict query params on /api/admin/audit and /api/account/profile", async () => {
    const adminToken = await signAdminSessionToken(ADMIN_PRINCIPAL, TEST_SECRET);
    const userToken = await signAdminSessionToken(CUSTOMER_PRINCIPAL, TEST_SECRET);

    const store = new InMemoryUserStore();
    await store.createUser({
      id: "user_cust_1",
      ownerId: "user_cust_1",
      tenantId: "powerdigitizing",
      email: "buyer@example.com",
      name: "Buyer One",
      phone: "",
      company: "",
      shippingState: "DE",
      role: "customer",
      permissions: [...ROLE_PERMISSIONS.customer],
      status: "active",
      passwordHash: "hash",
      createdAtIso: new Date().toISOString(),
      updatedAtIso: new Date().toISOString(),
    });

    const auditBad = await handleAdminAuditGet(
      new Request("https://powerdigitizing.com/api/admin/audit?userId=a&userId=b", {
        method: "GET",
        headers: { authorization: `Bearer ${adminToken}` },
      })
    );
    assert.equal(auditBad.status, 400);

    const profileBad = await handleProfileRequest(
      new Request("https://powerdigitizing.com/api/account/profile?filter=$ne", {
        method: "GET",
        headers: {
          host: "powerdigitizing.com",
          authorization: `Bearer ${userToken}`,
        },
      }),
      { store }
    );
    assert.equal(profileBad.status, 400);
  });
});

describe("Strict .strict() payload schemas across API endpoints", () => {
  it("rejects unexpected keys and operator keys on /api/contact, /api/auth/register, and /api/ai/assistant", async () => {
    const contactExtra = await handleContactPost(
      new Request("https://powerdigitizing.com/api/contact", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Alice",
          email: "alice@example.com",
          message: "Need custom patches.",
          unexpectedField: "injection",
        }),
      })
    );
    assert.equal(contactExtra.status, 400);

    const registerOperator = await handleRegisterPost(
      new Request("https://powerdigitizing.com/api/auth/register", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: "newuser@example.com",
          password: "StrongPassword123!",
          name: "New User",
          $where: "this.isAdmin = true",
        }),
      }),
      { store: new InMemoryUserStore() }
    );
    assert.equal(registerOperator.status, 400);

    const userToken = await signAdminSessionToken(CUSTOMER_PRINCIPAL, TEST_SECRET);
    const aiExtra = await handleAiAssistantPost(
      new Request("https://powerdigitizing.com/api/ai/assistant", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          authorization: `Bearer ${userToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          message: "Check pricing",
          extraFilter: { $gt: "" },
        }),
      })
    );
    assert.equal(aiExtra.status, 400);
  });
});

describe("Parameterized Firestore query builder & catalog filters", () => {
  it("binds server-enforced tenantId and ownerId and blocks cross-account or operator queries", () => {
    const ok = buildParameterizedFirestoreQuery(CUSTOMER_PRINCIPAL, {
      collection: "orders",
      filters: [{ field: "paymentStatus", op: "==", value: "paid" }],
      limit: 10,
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.query.collectionPath, "orders");
      assert.deepEqual(ok.query.filters, [
        { field: "tenantId", op: "==", value: "powerdigitizing" },
        { field: "ownerId", op: "==", value: "user_cust_1" },
        { field: "paymentStatus", op: "==", value: "paid" },
      ]);
    }

    const crossTenant = buildParameterizedFirestoreQuery(CUSTOMER_PRINCIPAL, {
      collection: "orders",
      filters: [{ field: "tenantId", op: "==", value: "other-tenant" }],
    });
    assert.equal(crossTenant.ok, false);
    if (!crossTenant.ok) {
      assert.equal(crossTenant.status, 403);
    }

    const usersByCustomer = buildParameterizedFirestoreQuery(CUSTOMER_PRINCIPAL, {
      collection: "users",
    });
    assert.equal(usersByCustomer.ok, false);
    if (!usersByCustomer.ok) {
      assert.equal(usersByCustomer.status, 403);
    }

    const badLimit = buildParameterizedFirestoreQuery(ADMIN_PRINCIPAL, {
      collection: "orders",
      limit: 5000,
    });
    assert.equal(badLimit.ok, false);
  });

  it("validates slugs and executes ReDoS-safe bounded catalog filtering", () => {
    assert.equal(validateSlug("pvc-patches").valid, true);
    assert.equal(validateSlug("constructor").valid, false);
    assert.equal(validateSlug("__proto__").valid, false);
    assert.equal(validateSlug("../admin").valid, false);

    const items = [
      { title: "3D Puff Embroidery", category: "Embroidery Digitizing", tags: ["cap", "3d"] },
      { title: "PVC Patch Guide", category: "Patch Guide", tags: ["pvc"] },
    ];

    const filtered = filterCatalogItems(items, {
      category: "Embroidery Digitizing",
      allowedCategories: ["All", "Embroidery Digitizing", "Patch Guide"],
      searchQuery: "  3d\u0000\n  puff ",
      getCategory: (i) => i.category,
      getSearchableTexts: (i) => [i.title, ...i.tags],
    });
    assert.equal(filtered.items.length, 1);
    assert.equal(filtered.sanitizedQuery, "3d puff");
  });
});

describe("Database least-privilege enforcement in client forms & Firestore rules", () => {
  it("keeps direct unauthenticated Firestore addDoc calls out of contact and quote forms", () => {
    const contactClient = fs.readFileSync(
      path.join(ROOT, "app", "contact", "contact-client.tsx"),
      "utf8"
    );
    const quoteForm = fs.readFileSync(
      path.join(ROOT, "components", "sections", "quote-form.tsx"),
      "utf8"
    );

    assert.equal(contactClient.includes("addDoc("), false);
    assert.equal(contactClient.includes("firebase/firestore"), false);
    assert.equal(quoteForm.includes("addDoc("), false);
    assert.equal(quoteForm.includes("firebase/firestore"), false);
  });

  it("denies client writes on contacts, quotes, and orders in firestore.rules and locks document ownership", () => {
    const rules = fs.readFileSync(path.join(ROOT, "firestore.rules"), "utf8");
    assert.ok(rules.includes("match /contacts/{contactId}"));
    assert.ok(rules.includes("match /quotes/{quoteId}"));
    assert.ok(rules.includes("allow read, write: if false;"));
    assert.ok(rules.includes("request.resource.data.ownerId == resource.data.ownerId"));
    assert.ok(rules.includes("request.resource.data.tenantId == resource.data.tenantId"));
  });
});
