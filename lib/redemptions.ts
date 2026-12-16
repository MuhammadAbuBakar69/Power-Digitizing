import { z } from "zod";
import {
  applySecurityHeaders,
  authenticateSessionRequest,
  authorizeObjectAccess,
  extractClientIp,
  isTrustedRequestOrigin,
  validateResourceId,
  type AdminTokenPayload,
} from "./access-control";
import {
  MAX_JSON_BODY_BYTES,
  checkDistributedRateLimit,
  readBoundedJsonBody,
} from "./request-guards";
import { verifyCsrfForCookieRequest } from "./csrf";

export interface CouponRecord {
  code: string;
  tenantId: string;
  percentOff: number;
  minSubtotalCents: number;
  maxDiscountCents: number;
  expiresAtIso: string;
  active: boolean;
  maxTotalRedemptions: number;
  maxPerUserRedemptions: number;
  totalRedemptions: number;
}

export interface ReferralRecord {
  code: string;
  tenantId: string;
  referrerUserId: string;
  rewardDiscountCents: number;
  referrerBonusPoints: number;
  minSubtotalCents: number;
  expiresAtIso: string;
  active: boolean;
  maxUses: number;
  totalUses: number;
}

export interface LoyaltyAccountRecord {
  userId: string;
  tenantId: string;
  pointsBalance: number;
  expiresAtIso?: string;
}

export interface RewardVoucherRecord {
  id: string;
  ownerId: string;
  tenantId: string;
  discountCents: number;
  minSubtotalCents: number;
  expiresAtIso: string;
  status: "available" | "redeemed" | "expired";
  redeemedOrderId?: string;
  redeemedAtIso?: string;
}

export interface RedemptionOrderContext {
  id: string;
  ownerId: string;
  tenantId: string;
  subtotalCents: number;
}

export interface RedemptionReceipt {
  kind: "coupon" | "referral" | "loyalty" | "reward";
  orderId: string;
  userId: string;
  tenantId: string;
  discountCents: number;
  pointsDeducted: number;
  referenceId: string;
  redeemedAtIso: string;
}

export interface RedemptionTx {
  getCoupon(tenantId: string, code: string): Promise<CouponRecord | null>;
  saveCoupon(coupon: CouponRecord): Promise<void>;
  getUserCouponRedemptionCount(
    tenantId: string,
    code: string,
    userId: string
  ): Promise<number>;
  incrementUserCouponRedemptionCount(
    tenantId: string,
    code: string,
    userId: string
  ): Promise<void>;

  getReferral(tenantId: string, code: string): Promise<ReferralRecord | null>;
  saveReferral(referral: ReferralRecord): Promise<void>;

  getLoyaltyAccount(
    tenantId: string,
    userId: string
  ): Promise<LoyaltyAccountRecord | null>;
  saveLoyaltyAccount(account: LoyaltyAccountRecord): Promise<void>;

  getRewardVoucher(rewardId: string): Promise<RewardVoucherRecord | null>;
  saveRewardVoucher(voucher: RewardVoucherRecord): Promise<void>;

  hasUniqueKey(uniqueKey: string): Promise<boolean>;
  claimUniqueKey(uniqueKey: string): Promise<void>;
  saveReceipt(receipt: RedemptionReceipt): Promise<void>;
}

export interface RedemptionStore {
  runTransaction<T>(fn: (tx: RedemptionTx) => Promise<T>): Promise<T>;
}

interface StoreSnapshot {
  coupons: Map<string, CouponRecord>;
  couponUserCounts: Map<string, number>;
  referrals: Map<string, ReferralRecord>;
  loyaltyAccounts: Map<string, LoyaltyAccountRecord>;
  rewardVouchers: Map<string, RewardVoucherRecord>;
  uniqueKeys: Set<string>;
  receipts: RedemptionReceipt[];
}

/**
 * Atomic transactional store with async mutex serialization and rollback on error,
 * ensuring concurrent redemption requests execute strictly serially with uniqueness enforcement.
 */
export class AtomicInMemoryRedemptionStore implements RedemptionStore {
  private state: StoreSnapshot = {
    coupons: new Map(),
    couponUserCounts: new Map(),
    referrals: new Map(),
    loyaltyAccounts: new Map(),
    rewardVouchers: new Map(),
    uniqueKeys: new Set(),
    receipts: [],
  };

  private txQueue: Promise<unknown> = Promise.resolve();

  private cloneState(): StoreSnapshot {
    return {
      coupons: new Map(
        Array.from(this.state.coupons.entries()).map(([k, v]) => [k, { ...v }])
      ),
      couponUserCounts: new Map(this.state.couponUserCounts),
      referrals: new Map(
        Array.from(this.state.referrals.entries()).map(([k, v]) => [k, { ...v }])
      ),
      loyaltyAccounts: new Map(
        Array.from(this.state.loyaltyAccounts.entries()).map(([k, v]) => [
          k,
          { ...v },
        ])
      ),
      rewardVouchers: new Map(
        Array.from(this.state.rewardVouchers.entries()).map(([k, v]) => [
          k,
          { ...v },
        ])
      ),
      uniqueKeys: new Set(this.state.uniqueKeys),
      receipts: this.state.receipts.map((r) => ({ ...r })),
    };
  }

  async seedCoupon(coupon: CouponRecord): Promise<void> {
    this.state.coupons.set(
      `${coupon.tenantId}:${coupon.code.toUpperCase()}`,
      { ...coupon, code: coupon.code.toUpperCase() }
    );
  }

  async seedReferral(referral: ReferralRecord): Promise<void> {
    this.state.referrals.set(
      `${referral.tenantId}:${referral.code.toUpperCase()}`,
      { ...referral, code: referral.code.toUpperCase() }
    );
  }

  async seedLoyaltyAccount(account: LoyaltyAccountRecord): Promise<void> {
    this.state.loyaltyAccounts.set(`${account.tenantId}:${account.userId}`, {
      ...account,
    });
  }

  async seedRewardVoucher(voucher: RewardVoucherRecord): Promise<void> {
    this.state.rewardVouchers.set(voucher.id, { ...voucher });
  }

  getReceipts(): RedemptionReceipt[] {
    return this.state.receipts.map((r) => ({ ...r }));
  }

  async readLoyaltyAccount(
    tenantId: string,
    userId: string
  ): Promise<LoyaltyAccountRecord | null> {
    const found = this.state.loyaltyAccounts.get(`${tenantId}:${userId}`);
    return found ? { ...found } : null;
  }

  async readCoupon(
    tenantId: string,
    code: string
  ): Promise<CouponRecord | null> {
    const found = this.state.coupons.get(`${tenantId}:${code.toUpperCase()}`);
    return found ? { ...found } : null;
  }

  async readRewardVoucher(
    rewardId: string
  ): Promise<RewardVoucherRecord | null> {
    const found = this.state.rewardVouchers.get(rewardId);
    return found ? { ...found } : null;
  }

  async runTransaction<T>(fn: (tx: RedemptionTx) => Promise<T>): Promise<T> {
    const run = this.txQueue.then(async () => {
      const working = this.cloneState();

      const tx: RedemptionTx = {
        async getCoupon(tenantId, code) {
          const found = working.coupons.get(`${tenantId}:${code.toUpperCase()}`);
          return found ? { ...found } : null;
        },
        async saveCoupon(coupon) {
          working.coupons.set(
            `${coupon.tenantId}:${coupon.code.toUpperCase()}`,
            { ...coupon }
          );
        },
        async getUserCouponRedemptionCount(tenantId, code, userId) {
          return (
            working.couponUserCounts.get(
              `${tenantId}:${code.toUpperCase()}:${userId}`
            ) ?? 0
          );
        },
        async incrementUserCouponRedemptionCount(tenantId, code, userId) {
          const key = `${tenantId}:${code.toUpperCase()}:${userId}`;
          working.couponUserCounts.set(key, (working.couponUserCounts.get(key) ?? 0) + 1);
        },
        async getReferral(tenantId, code) {
          const found = working.referrals.get(`${tenantId}:${code.toUpperCase()}`);
          return found ? { ...found } : null;
        },
        async saveReferral(referral) {
          working.referrals.set(
            `${referral.tenantId}:${referral.code.toUpperCase()}`,
            { ...referral }
          );
        },
        async getLoyaltyAccount(tenantId, userId) {
          const found = working.loyaltyAccounts.get(`${tenantId}:${userId}`);
          return found ? { ...found } : null;
        },
        async saveLoyaltyAccount(account) {
          working.loyaltyAccounts.set(`${account.tenantId}:${account.userId}`, {
            ...account,
          });
        },
        async getRewardVoucher(rewardId) {
          const found = working.rewardVouchers.get(rewardId);
          return found ? { ...found } : null;
        },
        async saveRewardVoucher(voucher) {
          working.rewardVouchers.set(voucher.id, { ...voucher });
        },
        async hasUniqueKey(uniqueKey) {
          return working.uniqueKeys.has(uniqueKey);
        },
        async claimUniqueKey(uniqueKey) {
          if (working.uniqueKeys.has(uniqueKey)) {
            throw new Error(`UNIQUE_CONSTRAINT_VIOLATION:${uniqueKey}`);
          }
          working.uniqueKeys.add(uniqueKey);
        },
        async saveReceipt(receipt) {
          working.receipts.push({ ...receipt });
        },
      };

      const result = await fn(tx);
      // Commit working snapshot atomically only if fn resolved without error
      this.state = working;
      return result;
    });

    // Keep queue alive even when an individual transaction rejects
    this.txQueue = run.catch(() => undefined);
    return run;
  }
}

export const defaultRedemptionStore = new AtomicInMemoryRedemptionStore();

export type RedemptionOutcome =
  | { ok: true; receipt: RedemptionReceipt }
  | { ok: false; status: 400 | 403 | 404 | 409; error: string };

const LOYALTY_POINTS_PER_DOLLAR = 100; // 1 point = 1 cent ($0.01)
const MIN_LOYALTY_REDEEM_POINTS = 100;
const MAX_LOYALTY_REDEEM_POINTS_PER_ORDER = 50000;

function isExpired(expiresAtIso: string | undefined, now: Date): boolean {
  if (!expiresAtIso) return false;
  const expMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expMs)) return true;
  return now.getTime() >= expMs;
}

/**
 * Atomically redeem a coupon code with expiration, global cap, per-user cap,
 * and per-order uniqueness enforcement.
 */
export async function redeemCouponAtomic(
  params: {
    principal: AdminTokenPayload;
    order: RedemptionOrderContext;
    code: string;
    now?: Date;
  },
  store: RedemptionStore = defaultRedemptionStore
): Promise<RedemptionOutcome> {
  const { principal, order } = params;
  const objAuth = authorizeObjectAccess(principal, order, "update");
  if (!objAuth.allowed) {
    return {
      ok: false,
      status: objAuth.status === 404 ? 404 : 403,
      error: objAuth.reason,
    };
  }

  const codeCheck = validateResourceId(params.code, "couponCode");
  if (!codeCheck.valid) {
    return { ok: false, status: 400, error: codeCheck.reason };
  }
  const normalizedCode = codeCheck.value.toUpperCase();
  const now = params.now ?? new Date();

  return store.runTransaction(async (tx) => {
    const orderUniqueKey = `${order.tenantId}:coupon:order:${order.id}`;
    if (await tx.hasUniqueKey(orderUniqueKey)) {
      return {
        ok: false,
        status: 409,
        error: "A coupon has already been redeemed for this order.",
      };
    }

    const coupon = await tx.getCoupon(order.tenantId, normalizedCode);
    if (!coupon || !coupon.active) {
      return { ok: false, status: 404, error: "Coupon not found or inactive." };
    }

    if (isExpired(coupon.expiresAtIso, now)) {
      return { ok: false, status: 400, error: "Coupon has expired." };
    }

    if (order.subtotalCents < coupon.minSubtotalCents) {
      return {
        ok: false,
        status: 400,
        error: `Coupon requires a minimum subtotal of $${(
          coupon.minSubtotalCents / 100
        ).toFixed(2)}.`,
      };
    }

    if (coupon.totalRedemptions >= coupon.maxTotalRedemptions) {
      return {
        ok: false,
        status: 409,
        error: "Coupon global redemption limit reached.",
      };
    }

    const userCount = await tx.getUserCouponRedemptionCount(
      order.tenantId,
      normalizedCode,
      principal.sub
    );
    if (userCount >= coupon.maxPerUserRedemptions) {
      return {
        ok: false,
        status: 409,
        error: "User redemption limit reached for this coupon.",
      };
    }

    const discountCents = Math.min(
      Math.round((order.subtotalCents * coupon.percentOff) / 100),
      coupon.maxDiscountCents,
      order.subtotalCents
    );

    await tx.claimUniqueKey(orderUniqueKey);
    await tx.incrementUserCouponRedemptionCount(
      order.tenantId,
      normalizedCode,
      principal.sub
    );
    await tx.saveCoupon({
      ...coupon,
      totalRedemptions: coupon.totalRedemptions + 1,
    });

    const receipt: RedemptionReceipt = {
      kind: "coupon",
      orderId: order.id,
      userId: principal.sub,
      tenantId: order.tenantId,
      discountCents,
      pointsDeducted: 0,
      referenceId: normalizedCode,
      redeemedAtIso: now.toISOString(),
    };
    await tx.saveReceipt(receipt);
    return { ok: true, receipt };
  });
}

/**
 * Atomically redeem a referral code: blocks self-referral, enforces one-referral-per-user
 * uniqueness, checks expiration & global cap, and atomically credits referrer loyalty points.
 */
export async function redeemReferralAtomic(
  params: {
    principal: AdminTokenPayload;
    order: RedemptionOrderContext;
    referralCode: string;
    now?: Date;
  },
  store: RedemptionStore = defaultRedemptionStore
): Promise<RedemptionOutcome> {
  const { principal, order } = params;
  const objAuth = authorizeObjectAccess(principal, order, "update");
  if (!objAuth.allowed) {
    return {
      ok: false,
      status: objAuth.status === 404 ? 404 : 403,
      error: objAuth.reason,
    };
  }

  const codeCheck = validateResourceId(params.referralCode, "referralCode");
  if (!codeCheck.valid) {
    return { ok: false, status: 400, error: codeCheck.reason };
  }
  const normalizedCode = codeCheck.value.toUpperCase();
  const now = params.now ?? new Date();

  return store.runTransaction(async (tx) => {
    const userUniqueKey = `${order.tenantId}:referral:user:${principal.sub}`;
    const orderUniqueKey = `${order.tenantId}:referral:order:${order.id}`;
    if (
      (await tx.hasUniqueKey(userUniqueKey)) ||
      (await tx.hasUniqueKey(orderUniqueKey))
    ) {
      return {
        ok: false,
        status: 409,
        error: "Referral reward already redeemed for this account or order.",
      };
    }

    const referral = await tx.getReferral(order.tenantId, normalizedCode);
    if (!referral || !referral.active) {
      return {
        ok: false,
        status: 404,
        error: "Referral code not found or inactive.",
      };
    }

    if (referral.referrerUserId === principal.sub) {
      return {
        ok: false,
        status: 403,
        error: "Self-referral is not permitted.",
      };
    }

    if (isExpired(referral.expiresAtIso, now)) {
      return { ok: false, status: 400, error: "Referral code has expired." };
    }

    if (order.subtotalCents < referral.minSubtotalCents) {
      return {
        ok: false,
        status: 400,
        error: "Order subtotal does not meet referral minimum.",
      };
    }

    if (referral.totalUses >= referral.maxUses) {
      return {
        ok: false,
        status: 409,
        error: "Referral code maximum uses reached.",
      };
    }

    const discountCents = Math.min(
      referral.rewardDiscountCents,
      order.subtotalCents
    );

    await tx.claimUniqueKey(userUniqueKey);
    await tx.claimUniqueKey(orderUniqueKey);
    await tx.saveReferral({
      ...referral,
      totalUses: referral.totalUses + 1,
    });

    const referrerAccount = (await tx.getLoyaltyAccount(
      order.tenantId,
      referral.referrerUserId
    )) ?? {
      userId: referral.referrerUserId,
      tenantId: order.tenantId,
      pointsBalance: 0,
    };
    await tx.saveLoyaltyAccount({
      ...referrerAccount,
      pointsBalance:
        referrerAccount.pointsBalance + referral.referrerBonusPoints,
    });

    const receipt: RedemptionReceipt = {
      kind: "referral",
      orderId: order.id,
      userId: principal.sub,
      tenantId: order.tenantId,
      discountCents,
      pointsDeducted: 0,
      referenceId: normalizedCode,
      redeemedAtIso: now.toISOString(),
    };
    await tx.saveReceipt(receipt);
    return { ok: true, receipt };
  });
}

/**
 * Atomically redeem loyalty points: enforces expiration, non-negative balance,
 * per-order uniqueness, and integer point-to-cent conversion.
 */
export async function redeemLoyaltyPointsAtomic(
  params: {
    principal: AdminTokenPayload;
    order: RedemptionOrderContext;
    points: number;
    now?: Date;
  },
  store: RedemptionStore = defaultRedemptionStore
): Promise<RedemptionOutcome> {
  const { principal, order, points } = params;
  const objAuth = authorizeObjectAccess(principal, order, "update");
  if (!objAuth.allowed) {
    return {
      ok: false,
      status: objAuth.status === 404 ? 404 : 403,
      error: objAuth.reason,
    };
  }

  if (
    !Number.isInteger(points) ||
    points < MIN_LOYALTY_REDEEM_POINTS ||
    points > MAX_LOYALTY_REDEEM_POINTS_PER_ORDER
  ) {
    return {
      ok: false,
      status: 400,
      error: `Points must be a whole number between ${MIN_LOYALTY_REDEEM_POINTS} and ${MAX_LOYALTY_REDEEM_POINTS_PER_ORDER}.`,
    };
  }

  const now = params.now ?? new Date();

  return store.runTransaction(async (tx) => {
    const orderUniqueKey = `${order.tenantId}:loyalty:order:${order.id}`;
    if (await tx.hasUniqueKey(orderUniqueKey)) {
      return {
        ok: false,
        status: 409,
        error: "Loyalty points have already been redeemed on this order.",
      };
    }

    const account = await tx.getLoyaltyAccount(order.tenantId, principal.sub);
    if (!account) {
      return { ok: false, status: 404, error: "Loyalty account not found." };
    }

    if (isExpired(account.expiresAtIso, now)) {
      return { ok: false, status: 400, error: "Loyalty points have expired." };
    }

    if (account.pointsBalance < points) {
      return {
        ok: false,
        status: 409,
        error: "Insufficient loyalty points balance.",
      };
    }

    const rawDiscountCents = Math.floor(
      (points * 100) / LOYALTY_POINTS_PER_DOLLAR
    );
    const discountCents = Math.min(rawDiscountCents, order.subtotalCents);
    const actualPointsDeducted = Math.min(points, discountCents);

    await tx.claimUniqueKey(orderUniqueKey);
    await tx.saveLoyaltyAccount({
      ...account,
      pointsBalance: account.pointsBalance - actualPointsDeducted,
    });

    const receipt: RedemptionReceipt = {
      kind: "loyalty",
      orderId: order.id,
      userId: principal.sub,
      tenantId: order.tenantId,
      discountCents,
      pointsDeducted: actualPointsDeducted,
      referenceId: `loyalty:${principal.sub}`,
      redeemedAtIso: now.toISOString(),
    };
    await tx.saveReceipt(receipt);
    return { ok: true, receipt };
  });
}

/**
 * Atomically redeem a user-owned reward voucher: verifies ownership & tenant isolation,
 * expiration, minimum subtotal, and enforces single-use uniqueness.
 */
export async function redeemRewardVoucherAtomic(
  params: {
    principal: AdminTokenPayload;
    order: RedemptionOrderContext;
    rewardId: string;
    now?: Date;
  },
  store: RedemptionStore = defaultRedemptionStore
): Promise<RedemptionOutcome> {
  const { principal, order } = params;
  const orderAuth = authorizeObjectAccess(principal, order, "update");
  if (!orderAuth.allowed) {
    return {
      ok: false,
      status: orderAuth.status === 404 ? 404 : 403,
      error: orderAuth.reason,
    };
  }

  const rewardCheck = validateResourceId(params.rewardId, "rewardId");
  if (!rewardCheck.valid) {
    return { ok: false, status: 400, error: rewardCheck.reason };
  }
  const now = params.now ?? new Date();

  return store.runTransaction(async (tx) => {
    const voucher = await tx.getRewardVoucher(rewardCheck.value);
    if (!voucher) {
      return { ok: false, status: 404, error: "Reward voucher not found." };
    }

    const voucherAuth = authorizeObjectAccess(principal, voucher, "update");
    if (!voucherAuth.allowed) {
      return {
        ok: false,
        status: voucherAuth.status === 404 ? 404 : 403,
        error: voucherAuth.reason,
      };
    }

    const voucherUniqueKey = `${order.tenantId}:reward:${voucher.id}`;
    if (voucher.status !== "available" || (await tx.hasUniqueKey(voucherUniqueKey))) {
      return {
        ok: false,
        status: 409,
        error: "Reward voucher has already been redeemed or is unavailable.",
      };
    }

    if (isExpired(voucher.expiresAtIso, now)) {
      return { ok: false, status: 400, error: "Reward voucher has expired." };
    }

    if (order.subtotalCents < voucher.minSubtotalCents) {
      return {
        ok: false,
        status: 400,
        error: "Order subtotal does not meet reward minimum.",
      };
    }

    const discountCents = Math.min(voucher.discountCents, order.subtotalCents);

    await tx.claimUniqueKey(voucherUniqueKey);
    await tx.saveRewardVoucher({
      ...voucher,
      status: "redeemed",
      redeemedOrderId: order.id,
      redeemedAtIso: now.toISOString(),
    });

    const receipt: RedemptionReceipt = {
      kind: "reward",
      orderId: order.id,
      userId: principal.sub,
      tenantId: order.tenantId,
      discountCents,
      pointsDeducted: 0,
      referenceId: voucher.id,
      redeemedAtIso: now.toISOString(),
    };
    await tx.saveReceipt(receipt);
    return { ok: true, receipt };
  });
}

const redeemPayloadSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("coupon"),
    orderId: z.string().trim().min(1).max(128),
    code: z.string().trim().min(1).max(64),
  }),
  z.object({
    kind: z.literal("referral"),
    orderId: z.string().trim().min(1).max(128),
    referralCode: z.string().trim().min(1).max(64),
  }),
  z.object({
    kind: z.literal("loyalty"),
    orderId: z.string().trim().min(1).max(128),
    points: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal("reward"),
    orderId: z.string().trim().min(1).max(128),
    rewardId: z.string().trim().min(1).max(128),
  }),
]);

function redemptionJsonResponse(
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
 * Authenticated redemption endpoint (`POST /api/rewards/redeem`).
 * Looks up trusted server-side order context and runs atomic transactional redemption.
 */
export async function handleRedeemPost(
  request: Request,
  options: {
    store?: RedemptionStore;
    resolveOrder?: (orderId: string) => Promise<RedemptionOrderContext | null>;
    allowedDomains?: readonly string[];
  } = {}
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return redemptionJsonResponse(
      { success: false, error: "Method not allowed." },
      405,
      { Allow: "POST" }
    );
  }

  const allowedDomains = options.allowedDomains ?? [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ];
  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return redemptionJsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  const csrfCheck = await verifyCsrfForCookieRequest(request);
  if (!csrfCheck.ok) {
    return redemptionJsonResponse({ success: false, error: csrfCheck.error }, csrfCheck.status);
  }

  const clientIp = extractClientIp(request.headers);
  const rate = await checkDistributedRateLimit(`redeem:${clientIp}`, 20, 60_000);
  if (!rate.allowed) {
    return redemptionJsonResponse(
      { success: false, error: "Too many redemption requests." },
      429,
      { "Retry-After": String(rate.retryAfterSeconds) }
    );
  }

  const auth = await authenticateSessionRequest(request.headers);
  if (!auth.authenticated || !auth.authorized) {
    return redemptionJsonResponse(
      { success: false, error: auth.reason },
      auth.status
    );
  }

  const bodyRead = await readBoundedJsonBody(request, MAX_JSON_BODY_BYTES);
  if (!bodyRead.ok) {
    return redemptionJsonResponse(
      { success: false, error: bodyRead.error },
      bodyRead.status
    );
  }
  const rawBody = bodyRead.data;

  // Reject client-supplied discount/balance/ownership overrides
  for (const forbidden of [
    "discountCents",
    "discount",
    "pointsBalance",
    "userId",
    "ownerId",
    "tenantId",
    "subtotalCents",
  ]) {
    if (forbidden in rawBody) {
      return redemptionJsonResponse(
        { success: false, error: `Unauthorized field: ${forbidden}.` },
        403
      );
    }
  }

  const parsed = redeemPayloadSchema.safeParse(rawBody);
  if (!parsed.success) {
    return redemptionJsonResponse(
      {
        success: false,
        error: parsed.error.issues[0]?.message || "Invalid redemption payload.",
      },
      400
    );
  }

  const orderIdCheck = validateResourceId(parsed.data.orderId, "orderId");
  if (!orderIdCheck.valid) {
    return redemptionJsonResponse(
      { success: false, error: orderIdCheck.reason },
      400
    );
  }

  const order = options.resolveOrder
    ? await options.resolveOrder(orderIdCheck.value)
    : null;
  if (!order) {
    return redemptionJsonResponse(
      { success: false, error: "Order not found." },
      404
    );
  }

  const store = options.store ?? defaultRedemptionStore;
  let outcome: RedemptionOutcome;

  switch (parsed.data.kind) {
    case "coupon":
      outcome = await redeemCouponAtomic(
        {
          principal: auth.principal,
          order,
          code: parsed.data.code,
        },
        store
      );
      break;
    case "referral":
      outcome = await redeemReferralAtomic(
        {
          principal: auth.principal,
          order,
          referralCode: parsed.data.referralCode,
        },
        store
      );
      break;
    case "loyalty":
      outcome = await redeemLoyaltyPointsAtomic(
        {
          principal: auth.principal,
          order,
          points: parsed.data.points,
        },
        store
      );
      break;
    case "reward":
      outcome = await redeemRewardVoucherAtomic(
        {
          principal: auth.principal,
          order,
          rewardId: parsed.data.rewardId,
        },
        store
      );
      break;
  }

  if (!outcome.ok) {
    return redemptionJsonResponse(
      { success: false, error: outcome.error },
      outcome.status
    );
  }

  return redemptionJsonResponse({
    success: true,
    receipt: outcome.receipt,
  });
}
