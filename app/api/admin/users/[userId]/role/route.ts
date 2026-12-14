import { resolveBrandContext } from "@/lib/tenant";
import { defaultUserStore, handleAdminRoleAssignPatch } from "@/lib/users";

export const runtime = "nodejs";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ userId: string }> }
) {
  const { userId } = await context.params;
  const brand = await resolveBrandContext();
  return handleAdminRoleAssignPatch(request, userId, {
    store: defaultUserStore,
    allowedDomains: brand.allowedDomains,
  });
}
