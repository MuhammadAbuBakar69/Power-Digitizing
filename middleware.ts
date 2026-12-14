import { NextResponse, type NextRequest } from "next/server";
import {
  applySecurityHeaders,
  authenticateAdminRequest,
  authenticateSessionRequest,
  evaluateRouteAccess,
  resolveRequestHost,
} from "./lib/access-control";

/**
 * Enforces deny-by-default access control on API and privileged routes,
 * sanitizes tenant host headers to prevent spoofing, and attaches security headers.
 */
export async function middleware(req: NextRequest) {
  const decision = evaluateRouteAccess(req.nextUrl.pathname, req.method);

  const isApiPath =
    req.nextUrl.pathname.startsWith("/api/") || req.nextUrl.pathname === "/api";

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

  // Strip any client-supplied x-tenant-host before setting the verified host
  const headers = new Headers(req.headers);
  headers.delete("x-tenant-host");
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
