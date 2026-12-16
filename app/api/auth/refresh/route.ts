import { handleRefreshPost } from "@/lib/auth-flows";

export const runtime = "nodejs";
export const maxDuration = 15;

export async function POST(request: Request) {
  return handleRefreshPost(request);
}
