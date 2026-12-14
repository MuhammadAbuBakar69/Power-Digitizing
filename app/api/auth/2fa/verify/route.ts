import { resolveBrandContext } from "@/lib/tenant";
import { handleTwoFactorVerifyPost } from "@/lib/auth-flows";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handleTwoFactorVerifyPost(request, {
    allowedDomains: brand.allowedDomains,
  });
}
