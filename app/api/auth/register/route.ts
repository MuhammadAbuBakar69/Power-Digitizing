import { resolveBrandContext } from "@/lib/tenant";
import { defaultUserStore, handleRegisterPost } from "@/lib/users";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handleRegisterPost(request, {
    store: defaultUserStore,
    tenantId: brand.siteId,
    allowedDomains: brand.allowedDomains,
  });
}
