import { resolveBrandContext } from "@/lib/tenant";
import { defaultOrderStore, handlePaymentVerifyPost } from "@/lib/payments";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handlePaymentVerifyPost(request, defaultOrderStore, brand.allowedDomains);
}
