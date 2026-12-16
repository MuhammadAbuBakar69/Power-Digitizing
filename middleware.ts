import { NextResponse, type NextRequest } from "next/server";
import {
  applySecurityHeaders,
  authenticateAdminRequest,
  authenticateSessionRequest,
  evaluateRouteAccess,
  extractClientIp,
  resolveRequestHost,
} from "./lib/access-control";
import {
  MAX_URL_LENGTH,
  checkDistributedRateLimit,
} from "./lib/request-guards";

/**
 * Enforces deny-by-default access control on API and privileged routes,
 * trusted proxy IP/host sanitization, URI length caps, and edge rate limits.
 */
export async function middleware(req: NextRequest) {
  if (req.url.length > MAX_URL_LENGTH) {
    const res = NextResponse.json(
      { success: false, error: "Request URI exceeds maximum allowed length." },
      { status: 414 }
    );
    return applySecurityHeaders(res, { isApi: true });
  }

  const decision = evaluateRouteAccess(req.nextUrl.pathname, req.method);

  const isApiPath =
    req.nextUrl.pathname.startsWith("/api/") || req.nextUrl.pathname === "/api";

  if (isApiPath) {
    const clientIp = extractClientIp(req.headers);
    const edgeRate = await checkDistributedRateLimit(
      `edge-api:${clientIp}`,
      120,
      60_000
    );
    if (!edgeRate.allowed) {
      const res = NextResponse.json(
        { success: false, error: "Rate limit exceeded." },
        {
          status: 429,
          headers: { "Retry-After": String(edgeRate.retryAfterSeconds) },
        }
      );
      return applySecurityHeaders(res, { isApi: true });
    }
  }

  if (decision.action === "method_not_allowed") {
    const res = NextResponse.json(
      { success: false, error: "Method not allowed." },
      {
        status: 405,
        headers: { Allow: decision.allowedMethods.join(", ") },
      }
    );
    return applySecurityHeaders(res, { isApi: true });
  }

  if (decision.action === "require_authenticated") {
    const auth = await authenticateSessionRequest(req.headers);
    if (!auth.authenticated || !auth.authorized) {
      const res = NextResponse.json(
        { success: false, error: "Authentication required." },
        { status: 401 }
      );
      return applySecurityHeaders(res, { isApi: true });
    }
  }

  if (decision.action === "require_admin") {
    const auth = await authenticateAdminRequest(req.headers);
    if (!auth.authenticated || !auth.authorized) {
      const status = auth.status;
      const message = status === 403 ? "Forbidden." : "Authentication required.";
      const res = decision.isApi
        ? NextResponse.json({ success: false, error: message }, { status })
        : new NextResponse(message, {
            status,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          });
      return applySecurityHeaders(res, { isApi: decision.isApi });
    }
  }

  // Strip untrusted client/internal proxy override headers before forwarding
  const headers = new Headers(req.headers);
  headers.delete("x-tenant-host");
  headers.delete("x-middleware-subrequest");
  headers.delete("x-service-account");
  headers.delete("x-admin-tenant");
  const safeHost = resolveRequestHost(req.headers);
  if (safeHost) {
    headers.set("x-tenant-host", safeHost);
  }

  const response = NextResponse.next({ request: { headers } });
  return applySecurityHeaders(response, { isApi: isApiPath });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|images/).*)"],
};
