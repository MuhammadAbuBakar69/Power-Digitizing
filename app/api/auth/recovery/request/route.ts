import { resolveBrandContext } from "@/lib/tenant";
import { handleRecoveryRequestPost } from "@/lib/auth-flows";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handleRecoveryRequestPost(request, {
    tenantId: brand.siteId,
    allowedDomains: brand.allowedDomains,
  });
}
