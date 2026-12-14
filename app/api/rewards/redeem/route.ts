import { resolveBrandContext } from "@/lib/tenant";
import { defaultRedemptionStore, handleRedeemPost } from "@/lib/redemptions";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handleRedeemPost(request, {
    store: defaultRedemptionStore,
    allowedDomains: brand.allowedDomains,
  });
}
