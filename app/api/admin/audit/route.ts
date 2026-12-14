import { handleAdminAuditGet } from "@/lib/lead-handlers";

export const runtime = "nodejs";

export async function GET(request: Request) {
  return handleAdminAuditGet(request);
}
