import { resolveBrandContext } from "@/lib/tenant";
import { handleQuotePost } from "@/lib/lead-handlers";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handleQuotePost(request, brand);
}
