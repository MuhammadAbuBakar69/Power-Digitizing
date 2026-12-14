import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  resetRateLimitStore,
  signAdminSessionToken,
} from "../lib/access-control";
import { handleContactPost, handleQuotePost } from "../lib/lead-handlers";
import {
  calculateTrustedOrderTotals,
  handleCheckoutPost,
} from "../lib/pricing";

const TEST_SECRET = "test-admin-session-secret-0123456789abcdef";
const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  resetRateLimitStore();
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("Server-side pricing & transaction integrity", () => {
  it("computes exact integer-cents totals with volume tiers, promo codes, and state tax", () => {
    // 100x embroidered-patches ($2.50 = 250 cents) = 25000
    // 10% volume tier (>=100) = -2500 -> 22500
    // WELCOME10 (10% off 22500) = -2250 -> 20250
    // NY 8.00% (800 bps) tax on 20250 = 1620 -> total = 21870
    const res = calculateTrustedOrderTotals({
      items: [{ sku: "embroidered-patches", quantity: 100 }],
      shippingState: "NY",
      promoCode: "WELCOME10",
    });

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.quote.currency, "USD");
      assert.equal(res.quote.subtotalCents, 25000);
      assert.equal(res.quote.volumeDiscountCents, 2500);
      assert.equal(res.quote.promoDiscountCents, 2250);
      assert.equal(res.quote.totalDiscountCents, 4750);
      assert.equal(res.quote.taxableSubtotalCents, 20250);
      assert.equal(res.quote.taxRateBps, 800);
      assert.equal(res.quote.taxCents, 1620);
      assert.equal(res.quote.totalCents, 21870);
    }
  });

  it("applies state tax only to taxable physical items and not tax-exempt digital digitizing", () => {
    // 1x embroidery-digitizing (1000 cents, taxable: false)
    // 10x embroidered-patches (250 * 10 = 2500 cents, taxable: true)
    // CA 7.25% (725 bps) on 2500 = Math.round(2500 * 725 / 10000) = 181 cents
    const res = calculateTrustedOrderTotals({
      items: [
        { sku: "embroidery-digitizing", quantity: 1 },
        { sku: "embroidered-patches", quantity: 10 },
      ],
      shippingState: "CA",
    });

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.quote.subtotalCents, 3500);
      assert.equal(res.quote.taxableSubtotalCents, 2500);
      assert.equal(res.quote.taxCents, 181);
      assert.equal(res.quote.totalCents, 3681);
    }
  });

  it("rejects unauthorized client-supplied price, tax, discount, and total overrides (403)", async () => {
    const tamperedPayloads = [
      { items: [{ sku: "embroidered-patches", quantity: 10, unitPrice: 1 }] },
      { items: [{ sku: "embroidered-patches", quantity: 10 }], price: 1 },
      { items: [{ sku: "embroidered-patches", quantity: 10 }], subtotal: 100 },
      { items: [{ sku: "embroidered-patches", quantity: 10 }], tax: 0 },
      { items: [{ sku: "embroidered-patches", quantity: 10 }], discount: 9999 },
      { items: [{ sku: "embroidered-patches", quantity: 10 }], total: 1 },
      { items: [{ sku: "embroidered-patches", quantity: 10 }], manualDiscountCents: 500 },
    ];

    for (const payload of tamperedPayloads) {
      const req = new Request("https://powerdigitizing.com/api/checkout", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      const res = await handleCheckoutPost(req);
      assert.equal(res.status, 403);
    }
  });

  it("blocks non-admin manualDiscountCents (403) and allows verified admin bounded discount (200)", async () => {
    const customerToken = await signAdminSessionToken({
      sub: "cust-1",
      role: "customer",
      tenantId: "powerdigitizing",
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const adminToken = await signAdminSessionToken({
      sub: "admin-1",
      role: "admin",
      tenantId: "powerdigitizing",
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    const customerReq = new Request("https://powerdigitizing.com/api/checkout", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        "content-type": "application/json",
        authorization: `Bearer ${customerToken}`,
      },
      body: JSON.stringify({
        items: [{ sku: "embroidered-patches", quantity: 10 }],
        manualDiscountCents: 500,
      }),
    });
    assert.equal((await handleCheckoutPost(customerReq)).status, 403);

    const adminReq = new Request("https://powerdigitizing.com/api/checkout", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        "content-type": "application/json",
        authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        items: [{ sku: "embroidered-patches", quantity: 10 }],
        shippingState: "DE",
        manualDiscountCents: 99999, // capped at subtotal 2500, never negative total
      }),
    });
    const adminRes = await handleCheckoutPost(adminReq);
    assert.equal(adminRes.status, 200);
    const json = (await adminRes.json()) as {
      success: boolean;
      quote: { manualDiscountCents: number; totalCents: number };
    };
    assert.equal(json.success, true);
    assert.equal(json.quote.manualDiscountCents, 2500);
    assert.equal(json.quote.totalCents, 0);
  });

  it("rejects negative, zero, fractional, below-MOQ, and unknown-SKU quantities (400)", () => {
    for (const badPayload of [
      { items: [{ sku: "embroidered-patches", quantity: 0 }] },
      { items: [{ sku: "embroidered-patches", quantity: -10 }] },
      { items: [{ sku: "embroidered-patches", quantity: 10.5 }] },
      { items: [{ sku: "embroidered-patches", quantity: 9 }] }, // below MOQ 10
      {
        items: [
          { sku: "embroidered-patches", quantity: 5 },
          { sku: "embroidered-patches", quantity: 4 },
        ],
      }, // split MOQ bypass attempt (merged = 9 < 10)
      { items: [{ sku: "nonexistent-sku", quantity: 10 }] },
      { items: [{ sku: "embroidered-patches", quantity: 10 }], promoCode: "FAKE99" },
      { items: [{ sku: "embroidered-patches", quantity: 10 }], promoCode: "BULK15" }, // below $100 min subtotal
    ]) {
      const res = calculateTrustedOrderTotals(badPayload);
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.status, 400);
      }
    }
  });

  it("rejects expired promo codes (400)", () => {
    const res = calculateTrustedOrderTotals(
      {
        items: [{ sku: "embroidered-patches", quantity: 10 }],
        promoCode: "WELCOME10",
      },
      { now: new Date("2029-01-01T00:00:00Z") }
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 400);
    }
  });

  it("rejects tampered pricing overrides on /api/quote and /api/contact (403) and invalid quote quantities (400)", async () => {
    const quoteFdTampered = new FormData();
    quoteFdTampered.set("name", "Mallory");
    quoteFdTampered.set("email", "mallory@example.com");
    quoteFdTampered.set("total", "0.01");
    const tamperedQuoteReq = new Request("https://powerdigitizing.com/api/quote", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
      },
      body: quoteFdTampered,
    });
    assert.equal((await handleQuotePost(tamperedQuoteReq)).status, 403);

    const tamperedContactReq = new Request("https://powerdigitizing.com/api/contact", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Mallory",
        email: "mallory@example.com",
        message: "Hello",
        discount: 100,
      }),
    });
    assert.equal((await handleContactPost(tamperedContactReq)).status, 403);

    for (const badQty of ["-5", "0", "1.5", "NaN"]) {
      const fd = new FormData();
      fd.set("name", "Bob");
      fd.set("email", "bob@example.com");
      fd.set("quantity", badQty);
      const req = new Request("https://powerdigitizing.com/api/quote", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
        },
        body: fd,
      });
      assert.equal((await handleQuotePost(req)).status, 400);
    }
  });

  it("blocks cross-origin POST /api/checkout (403) and GET /api/checkout (405)", async () => {
    const crossReq = new Request("https://powerdigitizing.com/api/checkout", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ items: [{ sku: "embroidered-patches", quantity: 10 }] }),
    });
    assert.equal((await handleCheckoutPost(crossReq)).status, 403);

    const getReq = new Request("https://powerdigitizing.com/api/checkout", {
      method: "GET",
    });
    assert.equal((await handleCheckoutPost(getReq)).status, 405);
  });
});
