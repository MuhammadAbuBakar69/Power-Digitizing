import {
  defaultIsolatedFileStore,
  handleFileDownloadGet,
} from "@/lib/file-security";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ fileId: string }> }
) {
  const { fileId } = await context.params;
  return handleFileDownloadGet(request, fileId, {
    store: defaultIsolatedFileStore,
  });
}
