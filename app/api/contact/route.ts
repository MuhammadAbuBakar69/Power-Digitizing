import { resolveBrandContext } from "@/lib/tenant";
import { handleContactPost } from "@/lib/lead-handlers";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handleContactPost(request, brand);
}
