import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateRouteAccess,
  resetRateLimitStore,
  signAdminSessionToken,
} from "../lib/access-control";
import {
  InMemoryOrderStore,
  confirmVerifiedPayment,
  fulfillOrderIfPaid,
  handlePaymentVerifyPost,
  handlePaymentWebhookPost,
  signWebhookPayload,
  verifyWebhookSignature,
  type PaymentOrderRecord,
} from "../lib/payments";

const SESSION_SECRET = "test-admin-session-secret-0123456789abcdef";
const PROVIDER_SECRET = "sk_test_backend_provider_secret_123456";
const WEBHOOK_SECRET = "whsec_test_webhook_signing_secret_123456";

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_FETCH = globalThis.fetch;

function makeOrder(overrides: Partial<PaymentOrderRecord> = {}): PaymentOrderRecord {
  return {
    id: "ord_1001",
    ownerId: "user-a1",
    tenantId: "powerdigitizing",
    currency: "USD",
    expectedTotalCents: 2500,
    paymentStatus: "unpaid",
    fulfillmentStatus: "unfulfilled",
    ...overrides,
  };
}

let store: InMemoryOrderStore;

beforeEach(() => {
  resetRateLimitStore();
  store = new InMemoryOrderStore();
  process.env.ADMIN_SESSION_SECRET = SESSION_SECRET;
  process.env.STRIPE_SECRET_KEY = PROVIDER_SECRET;
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  globalThis.fetch = ORIGINAL_FETCH;
});

describe("Payment route access policy", () => {
  it("routes webhook as POST-only public (signature-checked) and verify as authenticated POST-only", () => {
    assert.equal(evaluateRouteAccess("/api/payments/webhook", "POST").action, "allow_public");
    assert.equal(evaluateRouteAccess("/api/payments/webhook", "GET").action, "method_not_allowed");
    assert.equal(evaluateRouteAccess("/api/payments/verify", "POST").action, "require_authenticated");
    assert.equal(evaluateRouteAccess("/api/payments/verify", "GET").action, "method_not_allowed");
  });
});

describe("Webhook signature & replay window validation", () => {
  it("fails closed when STRIPE_WEBHOOK_SECRET is unset", async () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.PAYMENT_WEBHOOK_SECRET;
    const res = await verifyWebhookSignature("{}", "t=1700000000,v1=deadbeef");
    assert.equal(res.valid, false);
  });

  it("rejects missing, tampered, and expired webhook signatures", async () => {
    const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", data: { object: { id: "cs_1" } } });
    const nowSec = 1_700_000_000;

    const missing = await verifyWebhookSignature(body, null, { nowSec });
    assert.equal(missing.valid, false);

    const expiredSig = await signWebhookPayload(body, WEBHOOK_SECRET, nowSec - 600);
    const expired = await verifyWebhookSignature(body, expiredSig, { nowSec });
    assert.equal(expired.valid, false);

    const validSig = await signWebhookPayload(body, WEBHOOK_SECRET, nowSec);
    const tampered = await verifyWebhookSignature(`${body} `, validSig, { nowSec });
    assert.equal(tampered.valid, false);

    const valid = await verifyWebhookSignature(body, validSig, { nowSec });
    assert.equal(valid.valid, true);
  });
});

describe("Backend payment verification, amount/currency/order checks & fulfillment gate", () => {
  it("blocks fulfillment before payment is confirmed (402)", async () => {
    await store.saveOrder(makeOrder({ paymentStatus: "unpaid" }));
    const res = await fulfillOrderIfPaid("ord_1001", store);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 402);
    }
    const after = await store.getOrder("ord_1001");
    assert.equal(after?.fulfillmentStatus, "unfulfilled");
  });

  it("rejects underpaid amount, wrong currency, and mismatched orderId (409)", async () => {
    await store.saveOrder(makeOrder());

    const badAmount = await confirmVerifiedPayment(
      "ord_1001",
      {
        providerTxId: "cs_test_1",
        orderId: "ord_1001",
        status: "paid",
        amountCents: 100, // expected 2500
        currency: "USD",
      },
      store
    );
    assert.equal(badAmount.ok, false);
    if (!badAmount.ok) assert.equal(badAmount.status, 409);

    const badCurrency = await confirmVerifiedPayment(
      "ord_1001",
      {
        providerTxId: "cs_test_2",
        orderId: "ord_1001",
        status: "paid",
        amountCents: 2500,
        currency: "EUR", // expected USD
      },
      store
    );
    assert.equal(badCurrency.ok, false);
    if (!badCurrency.ok) assert.equal(badCurrency.status, 409);

    const badOrder = await confirmVerifiedPayment(
      "ord_1001",
      {
        providerTxId: "cs_test_3",
        orderId: "ord_9999", // mismatch
        status: "paid",
        amountCents: 2500,
        currency: "USD",
      },
      store
    );
    assert.equal(badOrder.ok, false);
    if (!badOrder.ok) assert.equal(badOrder.status, 409);

    const order = await store.getOrder("ord_1001");
    assert.equal(order?.paymentStatus, "unpaid");
    assert.equal(order?.fulfillmentStatus, "unfulfilled");
  });

  it("prevents replaying one providerTxId across two different orders (409)", async () => {
    await store.saveOrder(makeOrder({ id: "ord_1001" }));
    await store.saveOrder(makeOrder({ id: "ord_1002", ownerId: "user-a2" }));

    const first = await confirmVerifiedPayment(
      "ord_1001",
      {
        providerTxId: "cs_shared_tx",
        orderId: "ord_1001",
        status: "paid",
        amountCents: 2500,
        currency: "USD",
      },
      store
    );
    assert.equal(first.ok, true);

    const replay = await confirmVerifiedPayment(
      "ord_1002",
      {
        providerTxId: "cs_shared_tx",
        orderId: "ord_1002",
        status: "paid",
        amountCents: 2500,
        currency: "USD",
      },
      store
    );
    assert.equal(replay.ok, false);
    if (!replay.ok) assert.equal(replay.status, 409);
  });

  it("verifies webhook directly with provider backend, fulfills paid order, and enforces idempotency", async () => {
    await store.saveOrder(makeOrder());
    let providerCalls = 0;

    globalThis.fetch = (async () => {
      providerCalls += 1;
      return new Response(
        JSON.stringify({
          id: "cs_live_verified_1",
          client_reference_id: "ord_1001",
          payment_status: "paid",
          amount_total: 2500,
          currency: "usd",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const eventBody = JSON.stringify({
      id: "evt_unique_1",
      type: "checkout.session.completed",
      data: { object: { id: "cs_live_verified_1" } },
    });
    const sig = await signWebhookPayload(eventBody, WEBHOOK_SECRET);

    // First delivery confirms payment via backend provider lookup and fulfills
    const res1 = await handlePaymentWebhookPost(
      new Request("https://powerdigitizing.com/api/payments/webhook", {
        method: "POST",
        headers: { "stripe-signature": sig, "content-type": "application/json" },
        body: eventBody,
      }),
      store
    );
    assert.equal(res1.status, 200);
    const json1 = (await res1.json()) as {
      success: boolean;
      idempotentReplay: boolean;
      paymentStatus: string;
      fulfillmentStatus: string;
    };
    assert.equal(json1.success, true);
    assert.equal(json1.idempotentReplay, false);
    assert.equal(json1.paymentStatus, "paid");
    assert.equal(json1.fulfillmentStatus, "fulfilled");
    assert.equal(providerCalls, 1);

    // Duplicate webhook event is idempotent and does not re-call provider or re-fulfill
    const res2 = await handlePaymentWebhookPost(
      new Request("https://powerdigitizing.com/api/payments/webhook", {
        method: "POST",
        headers: { "stripe-signature": sig, "content-type": "application/json" },
        body: eventBody,
      }),
      store
    );
    assert.equal(res2.status, 200);
    const json2 = (await res2.json()) as { success: boolean; idempotentReplay: boolean };
    assert.equal(json2.success, true);
    assert.equal(json2.idempotentReplay, true);
    assert.equal(providerCalls, 1);
  });

  it("rejects invalid webhook signatures (401) and unpaid provider responses (402)", async () => {
    await store.saveOrder(makeOrder());
    const eventBody = JSON.stringify({
      id: "evt_unpaid_1",
      type: "checkout.session.completed",
      data: { object: { id: "cs_unpaid_1" } },
    });

    const badSigRes = await handlePaymentWebhookPost(
      new Request("https://powerdigitizing.com/api/payments/webhook", {
        method: "POST",
        headers: { "stripe-signature": "t=1,v1=bad", "content-type": "application/json" },
        body: eventBody,
      }),
      store
    );
    assert.equal(badSigRes.status, 401);

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: "cs_unpaid_1",
          client_reference_id: "ord_1001",
          payment_status: "unpaid",
          amount_total: 2500,
          currency: "usd",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as typeof fetch;

    const goodSig = await signWebhookPayload(eventBody, WEBHOOK_SECRET);
    const unpaidRes = await handlePaymentWebhookPost(
      new Request("https://powerdigitizing.com/api/payments/webhook", {
        method: "POST",
        headers: { "stripe-signature": goodSig, "content-type": "application/json" },
        body: eventBody,
      }),
      store
    );
    assert.equal(unpaidRes.status, 402);

    const order = await store.getOrder("ord_1001");
    assert.equal(order?.paymentStatus, "unpaid");
    assert.equal(order?.fulfillmentStatus, "unfulfilled");
  });
});

describe("Authenticated /api/payments/verify ownership & provider check", () => {
  it("enforces authentication (401), cross-account denial (403), and owner verification (200)", async () => {
    await store.saveOrder(makeOrder());

    const unauthReq = new Request("https://powerdigitizing.com/api/payments/verify", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        "content-type": "application/json",
      },
      body: JSON.stringify({ orderId: "ord_1001", providerTxId: "pi_123" }),
    });
    assert.equal((await handlePaymentVerifyPost(unauthReq, store)).status, 401);

    const otherCustomerToken = await signAdminSessionToken({
      sub: "user-a2",
      role: "customer",
      tenantId: "powerdigitizing",
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const crossReq = new Request("https://powerdigitizing.com/api/payments/verify", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        authorization: `Bearer ${otherCustomerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ orderId: "ord_1001", providerTxId: "pi_123" }),
    });
    assert.equal((await handlePaymentVerifyPost(crossReq, store)).status, 403);

    const ownerToken = await signAdminSessionToken({
      sub: "user-a1",
      role: "customer",
      tenantId: "powerdigitizing",
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: "pi_123",
          metadata: { orderId: "ord_1001" },
          status: "succeeded",
          amount_received: 2500,
          currency: "usd",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as typeof fetch;

    const ownerReq = new Request("https://powerdigitizing.com/api/payments/verify", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        authorization: `Bearer ${ownerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        orderId: "ord_1001",
        providerTxId: "pi_123",
        fulfill: true,
      }),
    });
    const ownerRes = await handlePaymentVerifyPost(ownerReq, store);
    assert.equal(ownerRes.status, 200);
    const json = (await ownerRes.json()) as {
      success: boolean;
      paymentStatus: string;
      fulfillmentStatus: string;
    };
    assert.equal(json.success, true);
    assert.equal(json.paymentStatus, "paid");
    assert.equal(json.fulfillmentStatus, "fulfilled");
  });
});
