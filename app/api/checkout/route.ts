import { resolveBrandContext } from "@/lib/tenant";
import { handleCheckoutPost } from "@/lib/pricing";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handleCheckoutPost(request, brand.allowedDomains);
}
