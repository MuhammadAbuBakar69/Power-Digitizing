import { z } from "zod";
import {
  applySecurityHeaders,
  authenticateSessionRequest,
  authorizeObjectAccess,
  extractClientIp,
  isTrustedRequestOrigin,
  validateResourceId,
} from "./access-control";
import {
  DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS,
  MAX_JSON_BODY_BYTES,
  checkDistributedRateLimit,
  readBoundedBodyBytes,
  readBoundedJsonBody,
} from "./request-guards";
import { verifyCsrfForCookieRequest } from "./csrf";
import {
  SsrfBlockedError,
  safeOutboundFetch,
  validateOutboundUrl,
} from "./ssrf-guard";

export type PaymentStatus = "unpaid" | "pending" | "paid" | "failed" | "refunded";
export type FulfillmentStatus = "unfulfilled" | "fulfilled";

export interface PaymentOrderRecord {
  id: string;
  ownerId: string;
  tenantId: string;
  currency: string;
  expectedTotalCents: number;
  paymentStatus: PaymentStatus;
  fulfillmentStatus: FulfillmentStatus;
  verifiedProviderTxId?: string;
  paidAmountCents?: number;
  paidCurrency?: string;
  fulfilledAtIso?: string;
}

export interface ProviderTransactionSnapshot {
  providerTxId: string;
  orderId: string;
  status: "paid" | "unpaid" | "pending" | "failed" | "refunded";
  amountCents: number;
  currency: string;
}

export interface OrderStore {
  getOrder(orderId: string): Promise<PaymentOrderRecord | null>;
  saveOrder(order: PaymentOrderRecord): Promise<void>;
  hasProcessedEvent(eventId: string): Promise<boolean>;
  markEventProcessed(eventId: string): Promise<void>;
  getOrderIdByProviderTx(providerTxId: string): Promise<string | null>;
  bindProviderTxToOrder(providerTxId: string, orderId: string): Promise<void>;
}

/** In-memory OrderStore for unit tests and stateless verification; replace with DB/Firestore in production. */
export class InMemoryOrderStore implements OrderStore {
  private orders = new Map<string, PaymentOrderRecord>();
  private processedEvents = new Set<string>();
  private txToOrder = new Map<string, string>();

  async getOrder(orderId: string): Promise<PaymentOrderRecord | null> {
    const found = this.orders.get(orderId);
    return found ? { ...found } : null;
  }

  async saveOrder(order: PaymentOrderRecord): Promise<void> {
    this.orders.set(order.id, { ...order });
  }

  async hasProcessedEvent(eventId: string): Promise<boolean> {
    return this.processedEvents.has(eventId);
  }

  async markEventProcessed(eventId: string): Promise<void> {
    this.processedEvents.add(eventId);
  }

  async getOrderIdByProviderTx(providerTxId: string): Promise<string | null> {
    return this.txToOrder.get(providerTxId) ?? null;
  }

  async bindProviderTxToOrder(
    providerTxId: string,
    orderId: string
  ): Promise<void> {
    this.txToOrder.set(providerTxId, orderId);
  }

  clear(): void {
    this.orders.clear();
    this.processedEvents.clear();
    this.txToOrder.clear();
  }
}

export const defaultOrderStore = new InMemoryOrderStore();

const DEFAULT_WEBHOOK_TOLERANCE_SEC = 300;
const MIN_SECRET_LEN = 16;

function getPaymentProviderSecret(): string {
  const key = (
    process.env.STRIPE_SECRET_KEY ||
    process.env.PAYMENT_PROVIDER_API_KEY ||
    ""
  ).trim();
  return key.length >= MIN_SECRET_LEN ? key : "";
}

function getWebhookSecret(): string {
  const secret = (
    process.env.STRIPE_WEBHOOK_SECRET ||
    process.env.PAYMENT_WEBHOOK_SECRET ||
    ""
  ).trim();
  return secret.length >= MIN_SECRET_LEN ? secret : "";
}

function constantTimeHexEqual(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length || aHex.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < aHex.length; i += 1) {
    diff |= aHex.charCodeAt(i) ^ bHex.charCodeAt(i);
  }
  return diff === 0;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Compute Stripe-compatible `t=<ts>,v1=<hmac_sha256>` webhook signature header.
 */
export async function signWebhookPayload(
  rawBody: string,
  secret: string,
  timestampSec = Math.floor(Date.now() / 1000)
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signedPayload = `${timestampSec}.${rawBody}`;
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(signedPayload)
  );
  return `t=${timestampSec},v1=${toHex(new Uint8Array(sigBuf))}`;
}

/**
 * Verify HMAC-SHA256 webhook signature and timestamp tolerance window.
 * Fails closed when the webhook secret is missing.
 */
export async function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  options: {
    secretOverride?: string;
    nowSec?: number;
    toleranceSec?: number;
  } = {}
): Promise<{ valid: true } | { valid: false; reason: string }> {
  const secret = (options.secretOverride ?? getWebhookSecret()).trim();
  if (secret.length < MIN_SECRET_LEN) {
    return { valid: false, reason: "Webhook secret is not configured." };
  }

  if (!signatureHeader) {
    return { valid: false, reason: "Missing webhook signature header." };
  }

  let timestampStr = "";
  const v1Signatures: string[] = [];
  for (const part of signatureHeader.split(",")) {
    const [k, v] = part.split("=");
    if (!k || !v) continue;
    const key = k.trim();
    const val = v.trim();
    if (key === "t") timestampStr = val;
    if (key === "v1") v1Signatures.push(val.toLowerCase());
  }

  const timestampSec = Number(timestampStr);
  if (
    !timestampStr ||
    !Number.isFinite(timestampSec) ||
    v1Signatures.length === 0
  ) {
    return { valid: false, reason: "Malformed webhook signature header." };
  }

  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const toleranceSec = options.toleranceSec ?? DEFAULT_WEBHOOK_TOLERANCE_SEC;
  if (Math.abs(nowSec - timestampSec) > toleranceSec) {
    return { valid: false, reason: "Webhook signature timestamp expired." };
  }

  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const expectedBuf = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    enc.encode(`${timestampSec}.${rawBody}`)
  );
  const expectedHex = toHex(new Uint8Array(expectedBuf));

  const matched = v1Signatures.some((sig) =>
    constantTimeHexEqual(sig, expectedHex)
  );
  if (!matched) {
    return { valid: false, reason: "Invalid webhook signature." };
  }

  return { valid: true };
}

/**
 * Verify transaction status directly against the payment provider's backend API.
 * Supports Stripe Checkout Sessions (`cs_*`) and PaymentIntents (`pi_*`).
 */
export async function fetchProviderTransaction(
  providerTxId: string
): Promise<
  | { ok: true; snapshot: ProviderTransactionSnapshot }
  | { ok: false; status: 400 | 401 | 502; error: string }
> {
  const idCheck = validateResourceId(providerTxId, "providerTxId");
  if (!idCheck.valid) {
    return { ok: false, status: 400, error: idCheck.reason };
  }

  const apiKey = getPaymentProviderSecret();
  if (!apiKey) {
    return {
      ok: false,
      status: 401,
      error: "Payment provider secret key is not configured.",
    };
  }

  const rawApiBase = (
    process.env.PAYMENT_PROVIDER_API_BASE || "https://api.stripe.com"
  ).replace(/\/+$/, "");

  const allowedPaymentHosts = (process.env.ALLOWED_PAYMENT_HOSTS ?? "api.stripe.com")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);

  const baseCheck = validateOutboundUrl(rawApiBase, {
    allowedHosts: allowedPaymentHosts,
  });
  if (!baseCheck.ok) {
    return {
      ok: false,
      status: 502,
      error: "Payment provider destination failed outbound security validation.",
    };
  }
  const apiBase = baseCheck.url.origin;

  const isSession = idCheck.value.startsWith("cs_");
  const isIntent = idCheck.value.startsWith("pi_");
  if (!isSession && !isIntent) {
    return {
      ok: false,
      status: 400,
      error: "Unsupported provider transaction identifier.",
    };
  }

  const endpoint = isSession
    ? `${apiBase}/v1/checkout/sessions/${encodeURIComponent(idCheck.value)}`
    : `${apiBase}/v1/payment_intents/${encodeURIComponent(idCheck.value)}`;

  try {
    const res = await safeOutboundFetch(
      endpoint,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      },
      {
        allowedHosts: allowedPaymentHosts,
        timeoutMs: DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS,
        allowSameHostRedirects: false,
      }
    );

    if (!res.ok) {
      return {
        ok: false,
        status: 502,
        error: `Payment provider verification failed (${res.status}).`,
      };
    }

    const data = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!data) {
      return {
        ok: false,
        status: 502,
        error: "Invalid response from payment provider.",
      };
    }

    const metadata =
      data.metadata && typeof data.metadata === "object"
        ? (data.metadata as Record<string, unknown>)
        : {};
    const orderId = String(
      data.client_reference_id || metadata.orderId || ""
    ).trim();

    const currency = String(data.currency || "").trim().toUpperCase();

    let status: ProviderTransactionSnapshot["status"] = "unpaid";
    let amountCents = -1;

    if (isSession) {
      const paymentStatus = String(data.payment_status || "").toLowerCase();
      if (paymentStatus === "paid") status = "paid";
      else if (paymentStatus === "unpaid") status = "unpaid";
      else status = "pending";
      amountCents =
        typeof data.amount_total === "number" ? data.amount_total : -1;
    } else {
      const intentStatus = String(data.status || "").toLowerCase();
      if (intentStatus === "succeeded") status = "paid";
      else if (intentStatus === "canceled") status = "failed";
      else if (intentStatus === "processing") status = "pending";
      else status = "unpaid";
      amountCents =
        typeof data.amount_received === "number" && data.amount_received > 0
          ? data.amount_received
          : typeof data.amount === "number"
          ? data.amount
          : -1;
    }

    return {
      ok: true,
      snapshot: {
        providerTxId: idCheck.value,
        orderId,
        status,
        amountCents,
        currency,
      },
    };
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      return {
        ok: false,
        status: 502,
        error: "Blocked unsafe payment provider redirect or destination.",
      };
    }
    return {
      ok: false,
      status: 502,
      error: "Unable to reach payment provider.",
    };
  }
}

export type ConfirmPaymentResult =
  | { ok: true; order: PaymentOrderRecord; idempotentReplay: boolean }
  | { ok: false; status: 400 | 402 | 404 | 409; error: string };

/**
 * Validate provider-confirmed status, orderId, exact integer-cents amount,
 * and currency before marking an order paid (idempotent by providerTxId).
 */
export async function confirmVerifiedPayment(
  orderId: string,
  snapshot: ProviderTransactionSnapshot,
  store: OrderStore = defaultOrderStore
): Promise<ConfirmPaymentResult> {
  const orderIdCheck = validateResourceId(orderId, "orderId");
  if (!orderIdCheck.valid) {
    return { ok: false, status: 400, error: orderIdCheck.reason };
  }

  const order = await store.getOrder(orderIdCheck.value);
  if (!order) {
    return { ok: false, status: 404, error: "Order not found." };
  }

  // Prevent a single provider transaction ID from paying for multiple orders
  const boundOrderId = await store.getOrderIdByProviderTx(snapshot.providerTxId);
  if (boundOrderId && boundOrderId !== order.id) {
    return {
      ok: false,
      status: 409,
      error: "Transaction ID is already bound to a different order.",
    };
  }

  if (snapshot.orderId !== order.id) {
    return {
      ok: false,
      status: 409,
      error: "Provider transaction orderId mismatch.",
    };
  }

  if (snapshot.status !== "paid") {
    return {
      ok: false,
      status: 402,
      error: `Payment is not confirmed (provider status: ${snapshot.status}).`,
    };
  }

  if (snapshot.currency.toUpperCase() !== order.currency.toUpperCase()) {
    return {
      ok: false,
      status: 409,
      error: `Currency mismatch: expected ${order.currency}, got ${snapshot.currency}.`,
    };
  }

  if (snapshot.amountCents !== order.expectedTotalCents) {
    return {
      ok: false,
      status: 409,
      error: `Amount mismatch: expected ${order.expectedTotalCents} cents, got ${snapshot.amountCents} cents.`,
    };
  }

  if (
    order.paymentStatus === "paid" &&
    order.verifiedProviderTxId === snapshot.providerTxId
  ) {
    return { ok: true, order, idempotentReplay: true };
  }

  if (order.paymentStatus === "paid" && order.verifiedProviderTxId) {
    return {
      ok: false,
      status: 409,
      error: "Order is already paid with a different transaction.",
    };
  }

  const updated: PaymentOrderRecord = {
    ...order,
    paymentStatus: "paid",
    verifiedProviderTxId: snapshot.providerTxId,
    paidAmountCents: snapshot.amountCents,
    paidCurrency: snapshot.currency.toUpperCase(),
  };

  await store.bindProviderTxToOrder(snapshot.providerTxId, order.id);
  await store.saveOrder(updated);

  return { ok: true, order: updated, idempotentReplay: false };
}

/**
 * Fulfillment gate: strictly blocks order fulfillment until payment is confirmed
 * with matching verified amount, currency, and provider transaction ID.
 */
export async function fulfillOrderIfPaid(
  orderId: string,
  store: OrderStore = defaultOrderStore
): Promise<
  | { ok: true; order: PaymentOrderRecord; idempotentReplay: boolean }
  | { ok: false; status: 400 | 402 | 404 | 409; error: string }
> {
  const idCheck = validateResourceId(orderId, "orderId");
  if (!idCheck.valid) {
    return { ok: false, status: 400, error: idCheck.reason };
  }

  const order = await store.getOrder(idCheck.value);
  if (!order) {
    return { ok: false, status: 404, error: "Order not found." };
  }

  if (order.paymentStatus !== "paid" || !order.verifiedProviderTxId) {
    return {
      ok: false,
      status: 402,
      error: "Cannot fulfill order before payment is confirmed.",
    };
  }

  if (
    order.paidAmountCents !== order.expectedTotalCents ||
    (order.paidCurrency ?? "").toUpperCase() !== order.currency.toUpperCase()
  ) {
    return {
      ok: false,
      status: 409,
      error: "Cannot fulfill order with unverified payment amount or currency.",
    };
  }

  if (order.fulfillmentStatus === "fulfilled") {
    return { ok: true, order, idempotentReplay: true };
  }

  const fulfilled: PaymentOrderRecord = {
    ...order,
    fulfillmentStatus: "fulfilled",
    fulfilledAtIso: new Date().toISOString(),
  };
  await store.saveOrder(fulfilled);
  return { ok: true, order: fulfilled, idempotentReplay: false };
}

const webhookEventSchema = z.object({
  id: z.string().trim().min(1).max(128),
  type: z.string().trim().min(1).max(128),
  data: z.object({
    object: z.object({
      id: z.string().trim().min(1).max(128),
    }),
  }),
});

const verifyRequestSchema = z.object({
  orderId: z.string().trim().min(1).max(128),
  providerTxId: z.string().trim().min(1).max(128),
  fulfill: z.boolean().optional().default(false),
});

function paymentJsonResponse(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders?: Record<string, string>
): Response {
  const res = new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...(extraHeaders ?? {}),
    },
  });
  return applySecurityHeaders(res);
}

/**
 * Signed payment webhook handler (`POST /api/payments/webhook`).
 * Validates cryptographic signature + replay window, deduplicates by event ID,
 * re-verifies transaction state directly with the provider backend, confirms
 * amount/currency/orderId, and marks fulfillment only after payment confirmation.
 */
export async function handlePaymentWebhookPost(
  request: Request,
  store: OrderStore = defaultOrderStore
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return paymentJsonResponse(
      { success: false, error: "Method not allowed." },
      405,
      { Allow: "POST" }
    );
  }

  const boundedRaw = await readBoundedBodyBytes(request, MAX_JSON_BODY_BYTES);
  if (!boundedRaw.ok) {
    return paymentJsonResponse(
      { success: false, error: boundedRaw.error },
      boundedRaw.status
    );
  }
  const rawBody = new TextDecoder().decode(boundedRaw.bytes);
  const sigHeader =
    request.headers.get("stripe-signature") ??
    request.headers.get("x-webhook-signature");

  const sigCheck = await verifyWebhookSignature(rawBody, sigHeader);
  if (!sigCheck.valid) {
    return paymentJsonResponse(
      { success: false, error: sigCheck.reason },
      401
    );
  }

  const rawJson = (() => {
    try {
      return JSON.parse(rawBody) as unknown;
    } catch {
      return null;
    }
  })();

  const parsed = webhookEventSchema.safeParse(rawJson);
  if (!parsed.success) {
    return paymentJsonResponse(
      { success: false, error: "Malformed webhook event payload." },
      400
    );
  }

  const event = parsed.data;
  if (await store.hasProcessedEvent(event.id)) {
    return paymentJsonResponse({
      success: true,
      idempotentReplay: true,
      eventId: event.id,
    });
  }

  const supportedSuccessEvents = new Set([
    "checkout.session.completed",
    "checkout.session.async_payment_succeeded",
    "payment_intent.succeeded",
  ]);

  if (!supportedSuccessEvents.has(event.type)) {
    await store.markEventProcessed(event.id);
    return paymentJsonResponse({
      success: true,
      ignored: true,
      eventType: event.type,
    });
  }

  // Always re-verify transaction state directly with the provider backend
  const providerCheck = await fetchProviderTransaction(event.data.object.id);
  if (!providerCheck.ok) {
    return paymentJsonResponse(
      { success: false, error: providerCheck.error },
      providerCheck.status
    );
  }

  const confirmed = await confirmVerifiedPayment(
    providerCheck.snapshot.orderId,
    providerCheck.snapshot,
    store
  );
  if (!confirmed.ok) {
    return paymentJsonResponse(
      { success: false, error: confirmed.error },
      confirmed.status
    );
  }

  const fulfilled = await fulfillOrderIfPaid(confirmed.order.id, store);
  if (!fulfilled.ok) {
    return paymentJsonResponse(
      { success: false, error: fulfilled.error },
      fulfilled.status
    );
  }

  await store.markEventProcessed(event.id);
  return paymentJsonResponse({
    success: true,
    idempotentReplay: confirmed.idempotentReplay,
    orderId: fulfilled.order.id,
    paymentStatus: fulfilled.order.paymentStatus,
    fulfillmentStatus: fulfilled.order.fulfillmentStatus,
  });
}

/**
 * Authenticated backend payment verification endpoint (`POST /api/payments/verify`).
 * Rejects unauthenticated/cross-account callers and verifies payment directly with the provider.
 */
export async function handlePaymentVerifyPost(
  request: Request,
  store: OrderStore = defaultOrderStore,
  allowedDomains: readonly string[] = [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ]
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return paymentJsonResponse(
      { success: false, error: "Method not allowed." },
      405,
      { Allow: "POST" }
    );
  }

  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return paymentJsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  const csrfCheck = await verifyCsrfForCookieRequest(request);
  if (!csrfCheck.ok) {
    return paymentJsonResponse({ success: false, error: csrfCheck.error }, csrfCheck.status);
  }

  const clientIp = extractClientIp(request.headers);
  const rate = await checkDistributedRateLimit(`payverify:${clientIp}`, 20, 60_000);
  if (!rate.allowed) {
    return paymentJsonResponse(
      { success: false, error: "Too many verification requests." },
      429,
      { "Retry-After": String(rate.retryAfterSeconds) }
    );
  }

  const auth = await authenticateSessionRequest(request.headers);
  if (!auth.authenticated || !auth.authorized) {
    return paymentJsonResponse(
      { success: false, error: auth.reason },
      auth.status
    );
  }

  const bodyRead = await readBoundedJsonBody(request, MAX_JSON_BODY_BYTES);
  if (!bodyRead.ok) {
    return paymentJsonResponse(
      { success: false, error: bodyRead.error },
      bodyRead.status
    );
  }
  const parsed = verifyRequestSchema.safeParse(bodyRead.data);
  if (!parsed.success) {
    return paymentJsonResponse(
      {
        success: false,
        error: parsed.error.issues[0]?.message || "Invalid verification request.",
      },
      400
    );
  }

  const { orderId, providerTxId, fulfill } = parsed.data;
  const order = await store.getOrder(orderId);
  if (!order) {
    return paymentJsonResponse(
      { success: false, error: "Order not found." },
      404
    );
  }

  const objAuth = authorizeObjectAccess(auth.principal, order, "update");
  if (!objAuth.allowed) {
    return paymentJsonResponse(
      { success: false, error: objAuth.reason },
      objAuth.status
    );
  }

  const providerCheck = await fetchProviderTransaction(providerTxId);
  if (!providerCheck.ok) {
    return paymentJsonResponse(
      { success: false, error: providerCheck.error },
      providerCheck.status
    );
  }

  const confirmed = await confirmVerifiedPayment(
    order.id,
    providerCheck.snapshot,
    store
  );
  if (!confirmed.ok) {
    return paymentJsonResponse(
      { success: false, error: confirmed.error },
      confirmed.status
    );
  }

  if (fulfill) {
    const fulfilled = await fulfillOrderIfPaid(confirmed.order.id, store);
    if (!fulfilled.ok) {
      return paymentJsonResponse(
        { success: false, error: fulfilled.error },
        fulfilled.status
      );
    }
    return paymentJsonResponse({
      success: true,
      idempotentReplay: confirmed.idempotentReplay,
      orderId: fulfilled.order.id,
      paymentStatus: fulfilled.order.paymentStatus,
      fulfillmentStatus: fulfilled.order.fulfillmentStatus,
    });
  }

  return paymentJsonResponse({
    success: true,
    idempotentReplay: confirmed.idempotentReplay,
    orderId: confirmed.order.id,
    paymentStatus: confirmed.order.paymentStatus,
    fulfillmentStatus: confirmed.order.fulfillmentStatus,
  });
}
