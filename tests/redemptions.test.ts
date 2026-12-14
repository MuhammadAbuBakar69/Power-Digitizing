import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateRouteAccess,
  resetRateLimitStore,
  signAdminSessionToken,
  type AdminTokenPayload,
} from "../lib/access-control";
import {
  AtomicInMemoryRedemptionStore,
  handleRedeemPost,
  redeemCouponAtomic,
  redeemLoyaltyPointsAtomic,
  redeemReferralAtomic,
  redeemRewardVoucherAtomic,
  type RedemptionOrderContext,
} from "../lib/redemptions";

const TEST_SECRET = "test-admin-session-secret-0123456789abcdef";
const ORIGINAL_ENV = { ...process.env };

const USER_1: AdminTokenPayload = {
  sub: "user-1",
  role: "customer",
  tenantId: "powerdigitizing",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const USER_2: AdminTokenPayload = {
  sub: "user-2",
  role: "customer",
  tenantId: "powerdigitizing",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const REFERRER: AdminTokenPayload = {
  sub: "referrer-1",
  role: "customer",
  tenantId: "powerdigitizing",
  exp: Math.floor(Date.now() / 1000) + 600,
};

function orderFor(
  id: string,
  ownerId: string,
  subtotalCents = 10000
): RedemptionOrderContext {
  return {
    id,
    ownerId,
    tenantId: "powerdigitizing",
    subtotalCents,
  };
}

let store: AtomicInMemoryRedemptionStore;

beforeEach(async () => {
  resetRateLimitStore();
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
  store = new AtomicInMemoryRedemptionStore();

  await store.seedCoupon({
    code: "WELCOME10",
    tenantId: "powerdigitizing",
    percentOff: 10,
    minSubtotalCents: 2500,
    maxDiscountCents: 5000,
    expiresAtIso: "2028-01-01T00:00:00Z",
    active: true,
    maxTotalRedemptions: 3,
    maxPerUserRedemptions: 1,
    totalRedemptions: 0,
  });

  await store.seedReferral({
    code: "REF-ALICE",
    tenantId: "powerdigitizing",
    referrerUserId: REFERRER.sub,
    rewardDiscountCents: 1500,
    referrerBonusPoints: 500,
    minSubtotalCents: 3000,
    expiresAtIso: "2028-01-01T00:00:00Z",
    active: true,
    maxUses: 2,
    totalUses: 0,
  });

  await store.seedLoyaltyAccount({
    userId: USER_1.sub,
    tenantId: "powerdigitizing",
    pointsBalance: 1000, // $10.00 worth
    expiresAtIso: "2028-01-01T00:00:00Z",
  });

  await store.seedRewardVoucher({
    id: "rew_1",
    ownerId: USER_1.sub,
    tenantId: "powerdigitizing",
    discountCents: 2000,
    minSubtotalCents: 3000,
    expiresAtIso: "2028-01-01T00:00:00Z",
    status: "available",
  });
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("Atomic coupon redemption limits, expiration & concurrency", () => {
  it("prevents concurrent duplicate coupon redemptions by the same user (per-user uniqueness)", async () => {
    const attempts = Array.from({ length: 8 }, (_, idx) =>
      redeemCouponAtomic(
        {
          principal: USER_1,
          order: orderFor(`ord_c_${idx}`, USER_1.sub),
          code: "WELCOME10",
        },
        store
      )
    );

    const results = await Promise.all(attempts);
    const successes = results.filter((r) => r.ok);
    const conflicts = results.filter((r) => !r.ok && r.status === 409);

    assert.equal(successes.length, 1);
    assert.equal(conflicts.length, 7);

    const coupon = await store.readCoupon("powerdigitizing", "WELCOME10");
    assert.equal(coupon?.totalRedemptions, 1);
  });

  it("enforces global maxTotalRedemptions across distinct users under concurrency", async () => {
    const users: AdminTokenPayload[] = Array.from({ length: 6 }, (_, i) => ({
      sub: `bulk-user-${i}`,
      role: "customer",
      tenantId: "powerdigitizing",
      exp: Math.floor(Date.now() / 1000) + 600,
    }));

    const results = await Promise.all(
      users.map((u, idx) =>
        redeemCouponAtomic(
          {
            principal: u,
            order: orderFor(`ord_global_${idx}`, u.sub),
            code: "WELCOME10",
          },
          store
        )
      )
    );

    // maxTotalRedemptions = 3
    assert.equal(results.filter((r) => r.ok).length, 3);
    assert.equal(results.filter((r) => !r.ok && r.status === 409).length, 3);
  });

  it("rejects expired coupons (400)", async () => {
    const res = await redeemCouponAtomic(
      {
        principal: USER_1,
        order: orderFor("ord_exp", USER_1.sub),
        code: "WELCOME10",
        now: new Date("2029-01-01T00:00:00Z"),
      },
      store
    );
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 400);
  });
});

describe("Atomic referral redemption, self-referral & concurrency", () => {
  it("blocks self-referral (403)", async () => {
    const res = await redeemReferralAtomic(
      {
        principal: REFERRER,
        order: orderFor("ord_self", REFERRER.sub),
        referralCode: "REF-ALICE",
      },
      store
    );
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 403);
  });

  it("prevents concurrent duplicate referral redemptions for the same account", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        redeemReferralAtomic(
          {
            principal: USER_1,
            order: orderFor(`ord_ref_${i}`, USER_1.sub),
            referralCode: "REF-ALICE",
          },
          store
        )
      )
    );

    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.equal(results.filter((r) => !r.ok && r.status === 409).length, 5);

    const referrerAcct = await store.readLoyaltyAccount(
      "powerdigitizing",
      REFERRER.sub
    );
    assert.equal(referrerAcct?.pointsBalance, 500);
  });
});

describe("Atomic loyalty points balance & race-condition protection", () => {
  it("prevents loyalty balance overdraft across concurrent orders", async () => {
    // USER_1 has 1000 points; each request tries to redeem 600 points.
    // Only 1 request can succeed (leaving 400 points); all others must fail with 409.
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        redeemLoyaltyPointsAtomic(
          {
            principal: USER_1,
            order: orderFor(`ord_loy_${i}`, USER_1.sub),
            points: 600,
          },
          store
        )
      )
    );

    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.equal(results.filter((r) => !r.ok && r.status === 409).length, 4);

    const acct = await store.readLoyaltyAccount("powerdigitizing", USER_1.sub);
    assert.equal(acct?.pointsBalance, 400);
  });

  it("blocks redeeming loyalty points twice on the same orderId", async () => {
    const first = await redeemLoyaltyPointsAtomic(
      {
        principal: USER_1,
        order: orderFor("ord_same", USER_1.sub),
        points: 200,
      },
      store
    );
    assert.equal(first.ok, true);

    const second = await redeemLoyaltyPointsAtomic(
      {
        principal: USER_1,
        order: orderFor("ord_same", USER_1.sub),
        points: 200,
      },
      store
    );
    assert.equal(second.ok, false);
    if (!second.ok) assert.equal(second.status, 409);
  });

  it("rejects expired loyalty points (400)", async () => {
    const res = await redeemLoyaltyPointsAtomic(
      {
        principal: USER_1,
        order: orderFor("ord_loy_exp", USER_1.sub),
        points: 200,
        now: new Date("2029-01-01T00:00:00Z"),
      },
      store
    );
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 400);
  });
});

describe("Atomic reward voucher single-use, ownership & HTTP endpoint guards", () => {
  it("allows only one concurrent redemption of a reward voucher and blocks cross-account theft (403)", async () => {
    const crossAccount = await redeemRewardVoucherAtomic(
      {
        principal: USER_2,
        order: orderFor("ord_u2", USER_2.sub),
        rewardId: "rew_1",
      },
      store
    );
    assert.equal(crossAccount.ok, false);
    if (!crossAccount.ok) assert.equal(crossAccount.status, 403);

    const concurrent = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        redeemRewardVoucherAtomic(
          {
            principal: USER_1,
            order: orderFor(`ord_rew_${i}`, USER_1.sub),
            rewardId: "rew_1",
          },
          store
        )
      )
    );
    assert.equal(concurrent.filter((r) => r.ok).length, 1);
    assert.equal(concurrent.filter((r) => !r.ok && r.status === 409).length, 5);

    const voucher = await store.readRewardVoucher("rew_1");
    assert.equal(voucher?.status, "redeemed");
  });

  it("enforces authentication (401), anti-tampering (403), and atomic POST /api/rewards/redeem", async () => {
    assert.equal(evaluateRouteAccess("/api/rewards/redeem", "POST").action, "require_authenticated");
    assert.equal(evaluateRouteAccess("/api/rewards/redeem", "GET").action, "method_not_allowed");

    const orderResolver = async (orderId: string) =>
      orderId === "ord_http_1" ? orderFor("ord_http_1", USER_1.sub) : null;

    const unauthReq = new Request("https://powerdigitizing.com/api/rewards/redeem", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "coupon", orderId: "ord_http_1", code: "WELCOME10" }),
    });
    assert.equal(
      (await handleRedeemPost(unauthReq, { store, resolveOrder: orderResolver })).status,
      401
    );

    const userToken = await signAdminSessionToken(USER_1);

    const tamperedReq = new Request("https://powerdigitizing.com/api/rewards/redeem", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        authorization: `Bearer ${userToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        kind: "coupon",
        orderId: "ord_http_1",
        code: "WELCOME10",
        discountCents: 99999,
      }),
    });
    assert.equal(
      (await handleRedeemPost(tamperedReq, { store, resolveOrder: orderResolver })).status,
      403
    );

    const validReq = new Request("https://powerdigitizing.com/api/rewards/redeem", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
        authorization: `Bearer ${userToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        kind: "coupon",
        orderId: "ord_http_1",
        code: "WELCOME10",
      }),
    });
    const okRes = await handleRedeemPost(validReq, {
      store,
      resolveOrder: orderResolver,
    });
    assert.equal(okRes.status, 200);
    const json = (await okRes.json()) as {
      success: boolean;
      receipt: { discountCents: number };
    };
    assert.equal(json.success, true);
    assert.equal(json.receipt.discountCents, 1000);
  });

  it("rolls back transaction atomically if an error occurs mid-transaction", async () => {
    await assert.rejects(
      store.runTransaction(async (tx) => {
        const acct = await tx.getLoyaltyAccount("powerdigitizing", USER_1.sub);
        assert.ok(acct);
        await tx.saveLoyaltyAccount({ ...acct, pointsBalance: 0 });
        throw new Error("SIMULATED_DB_FAILURE");
      }),
      /SIMULATED_DB_FAILURE/
    );

    const after = await store.readLoyaltyAccount("powerdigitizing", USER_1.sub);
    assert.equal(after?.pointsBalance, 1000);
  });
});
