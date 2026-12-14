import { resolveBrandContext } from "@/lib/tenant";
import { defaultUserStore, handleProfileRequest } from "@/lib/users";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const brand = await resolveBrandContext();
  return handleProfileRequest(request, {
    store: defaultUserStore,
    allowedDomains: brand.allowedDomains,
  });
}

export async function PATCH(request: Request) {
  const brand = await resolveBrandContext();
  return handleProfileRequest(request, {
    store: defaultUserStore,
    allowedDomains: brand.allowedDomains,
  });
}
