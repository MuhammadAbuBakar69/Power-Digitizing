import { resolveBrandContext } from "@/lib/tenant";
import { handleLogoutPost } from "@/lib/auth-flows";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handleLogoutPost(request, {
    allowedDomains: brand.allowedDomains,
  });
}
