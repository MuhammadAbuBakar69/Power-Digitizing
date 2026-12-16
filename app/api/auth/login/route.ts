import { resolveBrandContext } from "@/lib/tenant";
import { handleLoginPost } from "@/lib/auth-flows";

export const runtime = "nodejs";
export const maxDuration = 15;

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handleLoginPost(request, {
    tenantId: brand.siteId,
    allowedDomains: brand.allowedDomains,
  });
}
