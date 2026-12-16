import { resolveBrandContext } from "@/lib/tenant";
import { handleCsrfTokenGet } from "@/lib/csrf";

export const runtime = "nodejs";
export const maxDuration = 15;

export async function GET(request: Request) {
  const brand = await resolveBrandContext();
  return handleCsrfTokenGet(request, brand.allowedDomains);
}
