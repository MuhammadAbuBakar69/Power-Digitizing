import { resolveBrandContext } from "@/lib/tenant";
import { handleOtpVerifyPost } from "@/lib/auth-flows";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handleOtpVerifyPost(request, {
    allowedDomains: brand.allowedDomains,
  });
}
