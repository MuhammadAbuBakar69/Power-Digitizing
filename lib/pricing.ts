import { z } from "zod";
import {
  applySecurityHeaders,
  authenticateAdminRequest,
  extractClientIp,
  isTrustedRequestOrigin,
} from "./access-control";
import { findUnsafeQueryKeys, safeRecordLookup } from "./query-security";
import {
  MAX_JSON_BODY_BYTES,
  checkDistributedRateLimit,
  readBoundedJsonBody,
} from "./request-guards";
import { verifyCsrfForCookieRequest } from "./csrf";

export interface CatalogProduct {
  sku: string;
  name: string;
  unitPriceCents: number;
  minQuantity: number;
  maxQuantity: number;
  taxable: boolean;
  supportsVolumeDiscount: boolean;
}

export interface PromoRule {
  code: string;
  percentOff: number;
  minSubtotalCents: number;
  maxDiscountCents: number;
  expiresAtIso: string;
}

/**
 * Authoritative server-side product catalog (all prices in integer USD cents).
 * Clients may submit only `sku` and `quantity`; prices are never accepted from client payloads.
 */
export const PRICING_CATALOG: Readonly<Record<string, CatalogProduct>> = {
  "embroidery-digitizing": {
    sku: "embroidery-digitizing",
    name: "Embroidery Digitizing",
    unitPriceCents: 1000, // $10.00
    minQuantity: 1,
    maxQuantity: 1000,
    taxable: false, // digital service
    supportsVolumeDiscount: false,
  },
  "vector-conversion": {
    sku: "vector-conversion",
    name: "Vector Art Conversion",
    unitPriceCents: 1500, // $15.00
    minQuantity: 1,
    maxQuantity: 1000,
    taxable: false,
    supportsVolumeDiscount: false,
  },
  "embroidered-patches": {
    sku: "embroidered-patches",
    name: "Custom Embroidered Patches",
    unitPriceCents: 250, // $2.50 base
    minQuantity: 10,
    maxQuantity: 100000,
    taxable: true,
    supportsVolumeDiscount: true,
  },
  "chenille-patches": {
    sku: "chenille-patches",
    name: "Custom Chenille Patches",
    unitPriceCents: 450, // $4.50 base
    minQuantity: 10,
    maxQuantity: 100000,
    taxable: true,
    supportsVolumeDiscount: true,
  },
  "pvc-patches": {
    sku: "pvc-patches",
    name: "Custom PVC Patches",
    unitPriceCents: 350, // $3.50 base
    minQuantity: 25,
    maxQuantity: 100000,
    taxable: true,
    supportsVolumeDiscount: true,
  },
  "leather-patches": {
    sku: "leather-patches",
    name: "Custom Leather Patches",
    unitPriceCents: 325, // $3.25 base
    minQuantity: 25,
    maxQuantity: 100000,
    taxable: true,
    supportsVolumeDiscount: true,
  },
  "woven-patches": {
    sku: "woven-patches",
    name: "Custom Woven Patches",
    unitPriceCents: 225, // $2.25 base
    minQuantity: 25,
    maxQuantity: 100000,
    taxable: true,
    supportsVolumeDiscount: true,
  },
  "sublimated-patches": {
    sku: "sublimated-patches",
    name: "Custom Sublimated Patches",
    unitPriceCents: 240, // $2.40 base
    minQuantity: 10,
    maxQuantity: 100000,
    taxable: true,
    supportsVolumeDiscount: true,
  },
};

/** Volume discount tiers (applied per physical patch SKU quantity). */
export const VOLUME_DISCOUNT_TIERS: readonly {
  minQty: number;
  percentOff: number;
}[] = [
  { minQty: 1000, percentOff: 32 },
  { minQty: 500, percentOff: 25 },
  { minQty: 250, percentOff: 18 },
  { minQty: 100, percentOff: 10 },
];

/** Authoritative server-side promo codes. */
export const PROMO_CODES: Readonly<Record<string, PromoRule>> = {
  WELCOME10: {
    code: "WELCOME10",
    percentOff: 10,
    minSubtotalCents: 2500, // $25.00
    maxDiscountCents: 15000, // $150.00 cap
    expiresAtIso: "2028-01-01T00:00:00Z",
  },
  BULK15: {
    code: "BULK15",
    percentOff: 15,
    minSubtotalCents: 10000, // $100.00
    maxDiscountCents: 30000, // $300.00 cap
    expiresAtIso: "2028-01-01T00:00:00Z",
  },
};

/** US state tax rates in basis points (100 bps = 1.00%). Non-listed US states default to 0 until Nexus applies. */
export const STATE_TAX_BPS: Readonly<Record<string, number>> = {
  DE: 0, // Lewes, DE HQ - 0% sales tax
  CA: 725,
  NY: 800,
  TX: 625,
  FL: 600,
  WA: 650,
  IL: 625,
};

const FORBIDDEN_CLIENT_PRICING_KEYS = new Set([
  "price",
  "unitprice",
  "unitpricecents",
  "subtotal",
  "subtotalcents",
  "tax",
  "taxcents",
  "taxrate",
  "taxbps",
  "discount",
  "discountcents",
  "discountamount",
  "volumediscountcents",
  "promodiscountcents",
  "total",
  "totalcents",
  "amount",
  "amountcents",
  "currency",
]);

const ADMIN_ONLY_PRICING_KEYS = new Set([
  "manualdiscountcents",
  "customunitpricecents",
]);

const checkoutItemSchema = z
  .object({
    sku: z.string().trim().min(1).max(64),
    quantity: z.number().int().positive().max(100000),
  })
  .strict();

const checkoutRequestSchema = z
  .object({
    items: z.array(checkoutItemSchema).min(1, "At least one item is required.").max(25),
    shippingState: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{2}$/, "Use a 2-letter US state code.")
      .default("DE"),
    promoCode: z.string().trim().toUpperCase().max(32).optional(),
    manualDiscountCents: z.number().int().nonnegative().max(1000000).optional(),
  })
  .strict();

export interface ComputedLineItem {
  sku: string;
  name: string;
  quantity: number;
  unitPriceCents: number;
  lineSubtotalCents: number;
  volumeDiscountPercent: number;
  volumeDiscountCents: number;
  lineNetCents: number;
  taxable: boolean;
}

export interface TrustedOrderQuote {
  currency: "USD";
  shippingState: string;
  items: ComputedLineItem[];
  subtotalCents: number;
  volumeDiscountCents: number;
  promoCode: string | null;
  promoDiscountCents: number;
  manualDiscountCents: number;
  totalDiscountCents: number;
  taxableSubtotalCents: number;
  taxRateBps: number;
  taxCents: number;
  totalCents: number;
}

export type PricingComputationResult =
  | { ok: true; quote: TrustedOrderQuote }
  | { ok: false; status: 400 | 403; error: string };

function findTamperedPricingKeys(
  raw: unknown,
  allowAdminOverrides: boolean
): string[] {
  const flagged: string[] = [];
  const inspectObj = (obj: Record<string, unknown>) => {
    for (const key of Object.keys(obj)) {
      const lower = key.trim().toLowerCase();
      if (FORBIDDEN_CLIENT_PRICING_KEYS.has(lower)) {
        flagged.push(key);
      }
      if (!allowAdminOverrides && ADMIN_ONLY_PRICING_KEYS.has(lower)) {
        flagged.push(key);
      }
    }
  };

  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    inspectObj(record);
    if (Array.isArray(record.items)) {
      for (const item of record.items) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          inspectObj(item as Record<string, unknown>);
        }
      }
    }
  }
  return flagged;
}

function getVolumeDiscountPercent(sku: CatalogProduct, quantity: number): number {
  if (!sku.supportsVolumeDiscount) return 0;
  for (const tier of VOLUME_DISCOUNT_TIERS) {
    if (quantity >= tier.minQty) {
      return tier.percentOff;
    }
  }
  return 0;
}

/**
 * Compute authoritative product prices, volume discounts, promo discounts,
 * taxes, and final order totals strictly from server-side catalog rules.
 */
export function calculateTrustedOrderTotals(
  rawPayload: unknown,
  options: { isAdmin?: boolean; now?: Date } = {}
): PricingComputationResult {
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
    return { ok: false, status: 400, error: "Invalid checkout payload." };
  }

  const isAdmin = Boolean(options.isAdmin);
  const tampered = findTamperedPricingKeys(rawPayload, isAdmin);
  if (tampered.length > 0) {
    return {
      ok: false,
      status: 403,
      error: `Unauthorized pricing parameter(s): ${tampered.join(", ")}.`,
    };
  }

  const unsafeKeys = findUnsafeQueryKeys(rawPayload);
  if (unsafeKeys.length > 0) {
    return {
      ok: false,
      status: 400,
      error: "Checkout payload contains disallowed operator or prototype keys.",
    };
  }

  const parsed = checkoutRequestSchema.safeParse(rawPayload);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      error: parsed.error.issues[0]?.message || "Invalid checkout request.",
    };
  }

  const { items, shippingState, promoCode, manualDiscountCents = 0 } = parsed.data;
  if (manualDiscountCents > 0 && !isAdmin) {
    return {
      ok: false,
      status: 403,
      error: "Manual discounts require admin authorization.",
    };
  }

  // Merge duplicate SKUs before MOQ/tier calculation so clients cannot split quantities to game rules
  const mergedQtyBySku = new Map<string, number>();
  for (const item of items) {
    const product = safeRecordLookup(PRICING_CATALOG, item.sku);
    if (!product) {
      return {
        ok: false,
        status: 400,
        error: `Unknown product SKU: ${item.sku}.`,
      };
    }
    const nextQty = (mergedQtyBySku.get(item.sku) ?? 0) + item.quantity;
    if (nextQty > product.maxQuantity) {
      return {
        ok: false,
        status: 400,
        error: `Quantity for ${product.sku} exceeds maximum allowed (${product.maxQuantity}).`,
      };
    }
    mergedQtyBySku.set(item.sku, nextQty);
  }

  const computedItems: ComputedLineItem[] = [];
  let subtotalCents = 0;
  let volumeDiscountCents = 0;

  for (const [sku, quantity] of mergedQtyBySku.entries()) {
    const product = safeRecordLookup(PRICING_CATALOG, sku);
    if (!product) {
      return { ok: false, status: 400, error: `Unknown product SKU: ${sku}.` };
    }
    if (quantity < product.minQuantity) {
      return {
        ok: false,
        status: 400,
        error: `Minimum order quantity for ${product.name} is ${product.minQuantity}.`,
      };
    }

    const lineSubtotalCents = product.unitPriceCents * quantity;
    const volumeDiscountPercent = getVolumeDiscountPercent(product, quantity);
    const lineVolumeDiscount = Math.round(
      (lineSubtotalCents * volumeDiscountPercent) / 100
    );
    const lineNetCents = lineSubtotalCents - lineVolumeDiscount;

    subtotalCents += lineSubtotalCents;
    volumeDiscountCents += lineVolumeDiscount;

    computedItems.push({
      sku: product.sku,
      name: product.name,
      quantity,
      unitPriceCents: product.unitPriceCents,
      lineSubtotalCents,
      volumeDiscountPercent,
      volumeDiscountCents: lineVolumeDiscount,
      lineNetCents,
      taxable: product.taxable,
    });
  }

  const afterVolumeCents = subtotalCents - volumeDiscountCents;

  let appliedPromoCode: string | null = null;
  let promoDiscountCents = 0;
  if (promoCode) {
    const promo = safeRecordLookup(PROMO_CODES, promoCode);
    if (!promo) {
      return { ok: false, status: 400, error: "Invalid promo code." };
    }
    const now = options.now ?? new Date();
    if (now.getTime() >= Date.parse(promo.expiresAtIso)) {
      return { ok: false, status: 400, error: "Promo code has expired." };
    }
    if (afterVolumeCents < promo.minSubtotalCents) {
      return {
        ok: false,
        status: 400,
        error: `Promo code ${promo.code} requires a minimum subtotal of $${(
          promo.minSubtotalCents / 100
        ).toFixed(2)}.`,
      };
    }
    appliedPromoCode = promo.code;
    promoDiscountCents = Math.min(
      Math.round((afterVolumeCents * promo.percentOff) / 100),
      promo.maxDiscountCents,
      afterVolumeCents
    );
  }

  const afterPromoCents = afterVolumeCents - promoDiscountCents;
  const boundedManualDiscount = Math.min(manualDiscountCents, afterPromoCents);
  const totalDiscountCents =
    volumeDiscountCents + promoDiscountCents + boundedManualDiscount;

  // Allocate order-level promo/manual discount proportionally across taxable items
  const netOrderCents = subtotalCents - totalDiscountCents;
  const taxableLineNetSum = computedItems
    .filter((i) => i.taxable)
    .reduce((sum, i) => sum + i.lineNetCents, 0);

  let taxableSubtotalCents = 0;
  if (afterVolumeCents > 0 && taxableLineNetSum > 0) {
    taxableSubtotalCents = Math.round(
      (taxableLineNetSum * netOrderCents) / afterVolumeCents
    );
  }

  const taxRateBps = safeRecordLookup(STATE_TAX_BPS, shippingState) ?? 0;
  const taxCents = Math.round((taxableSubtotalCents * taxRateBps) / 10000);
  const totalCents = netOrderCents + taxCents;

  return {
    ok: true,
    quote: {
      currency: "USD",
      shippingState,
      items: computedItems,
      subtotalCents,
      volumeDiscountCents,
      promoCode: appliedPromoCode,
      promoDiscountCents,
      manualDiscountCents: boundedManualDiscount,
      totalDiscountCents,
      taxableSubtotalCents,
      taxRateBps,
      taxCents,
      totalCents,
    },
  };
}

function pricingJsonResponse(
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
 * Trusted server-side checkout calculation endpoint (`POST /api/checkout`).
 * Rejects unauthorized pricing overrides and computes totals from PRICING_CATALOG.
 */
export async function handleCheckoutPost(
  request: Request,
  allowedDomains: readonly string[] = [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ]
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return pricingJsonResponse(
      { success: false, error: "Method not allowed." },
      405,
      { Allow: "POST" }
    );
  }

  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return pricingJsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  const csrfCheck = await verifyCsrfForCookieRequest(request);
  if (!csrfCheck.ok) {
    return pricingJsonResponse({ success: false, error: csrfCheck.error }, csrfCheck.status);
  }

  const clientIp = extractClientIp(request.headers);
  const rate = await checkDistributedRateLimit(`checkout:${clientIp}`, 20, 60_000);
  if (!rate.allowed) {
    return pricingJsonResponse(
      { success: false, error: "Too many checkout requests." },
      429,
      { "Retry-After": String(rate.retryAfterSeconds) }
    );
  }

  const bodyRead = await readBoundedJsonBody(request, MAX_JSON_BODY_BYTES);
  if (!bodyRead.ok) {
    return pricingJsonResponse(
      { success: false, error: bodyRead.error },
      bodyRead.status
    );
  }
  const rawBody = bodyRead.data;

  // Only verified admins may pass manualDiscountCents
  const auth = await authenticateAdminRequest(request.headers);
  const isAdmin = Boolean(auth.authenticated && auth.authorized);

  const result = calculateTrustedOrderTotals(rawBody, { isAdmin });
  if (!result.ok) {
    return pricingJsonResponse(
      { success: false, error: result.error },
      result.status
    );
  }

  return pricingJsonResponse({
    success: true,
    quote: result.quote,
  });
}
