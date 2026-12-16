import { resolveBrandContext } from "@/lib/tenant";
import { handleAiAssistantPost } from "@/lib/ai-guard";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handleAiAssistantPost(request, {
    allowedDomains: brand.allowedDomains,
  });
}
