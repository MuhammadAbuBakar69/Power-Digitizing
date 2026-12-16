import { resolveBrandContext } from "@/lib/tenant";
import {
  defaultIsolatedFileStore,
  handleFileUploadPost,
} from "@/lib/file-security";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(request: Request) {
  const brand = await resolveBrandContext();
  return handleFileUploadPost(request, {
    store: defaultIsolatedFileStore,
    allowedDomains: brand.allowedDomains,
  });
}
