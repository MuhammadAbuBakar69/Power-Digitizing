import { resolveBrandContext } from "@/lib/tenant";
import { handleRecoveryConfirmPost } from "@/lib/auth-flows";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handleRecoveryConfirmPost(request, {
    allowedDomains: brand.allowedDomains,
  });
}
