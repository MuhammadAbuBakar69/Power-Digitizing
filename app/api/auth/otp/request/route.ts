import { resolveBrandContext } from "@/lib/tenant";
import { handleOtpRequestPost } from "@/lib/auth-flows";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handleOtpRequestPost(request, {
    tenantId: brand.siteId,
    allowedDomains: brand.allowedDomains,
  });
}
