/**
 * Centralized server-side access control, authentication, authorization,
 * origin/CSRF verification, tenant host sanitization, and rate limiting.
 *
 * Uses Web Crypto (`globalThis.crypto.subtle`) so the exact same verification
 * logic runs in both Next.js Edge Middleware and Node.js Route Handlers.
 */

export const ADMIN_SESSION_COOKIE = "pd_admin_session";

const MIN_SECRET_LENGTH = 16;
const HOSTNAME_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** Explicit allowlist of public static/page routes. */
export const PUBLIC_EXACT_PATHS = new Set<string>([
  "/",
  "/about",
  "/blog",
  "/collections",
  "/company",
  "/contact",
  "/embroidery",
  "/privacy",
  "/privacy-policy",
  "/quote",
  "/refund",
  "/refund-policy",
  "/services",
  "/services/embroidery",
  "/services/vector",
  "/terms",
  "/vector",
  "/robots.txt",
  "/sitemap.xml",
  "/llms.txt",
  "/favicon.ico",
  "/favicon.png",
  "/favicon-16x16.png",
  "/favicon-32x32.png",
  "/apple-touch-icon.png",
]);

/** Explicit allowlist of public dynamic page prefixes. */
export const PUBLIC_PAGE_PREFIXES = ["/blog/", "/collections/"];

/** Explicit allowlist of public API endpoints and their allowed HTTP methods. */
export const PUBLIC_API_METHODS: Record<string, readonly string[]> = {
  "/api/contact": ["POST"],
  "/api/quote": ["POST"],
  "/api/checkout": ["POST"],
  "/api/payments/webhook": ["POST"],
  "/api/auth/register": ["POST"],
  "/api/auth/login": ["POST"],
  "/api/auth/2fa/verify": ["POST"],
  "/api/auth/otp/request": ["POST"],
  "/api/auth/otp/verify": ["POST"],
  "/api/auth/recovery/request": ["POST"],
  "/api/auth/recovery/confirm": ["POST"],
};

/** API endpoints requiring any authenticated session (object ownership checked in handler). */
export const AUTHENTICATED_API_METHODS: Record<string, readonly string[]> = {
  "/api/payments/verify": ["POST"],
  "/api/rewards/redeem": ["POST"],
  "/api/account/profile": ["GET", "PATCH"],
  "/api/auth/logout": ["POST"],
  "/api/ai/assistant": ["POST"],
  "/api/files/upload": ["POST"],
};

/** Protected route prefixes that always require server-verified admin auth. */
export const PROTECTED_PREFIXES = ["/admin", "/dashboard", "/internal", "/api"];

export type RouteAccessDecision =
  | { action: "allow_public" }
  | { action: "require_authenticated"; isApi: boolean }
  | { action: "require_admin"; isApi: boolean }
  | { action: "method_not_allowed"; allowedMethods: readonly string[] };

export interface AdminTokenPayload {
  sub: string;
  role: string;
  exp: number;
  iat?: number;
  tenantId?: string;
  jti?: string;
  amr?: readonly string[];
}

export type ResourceAction = "read" | "create" | "update" | "delete";

export interface OwnedResource {
  id: string;
  ownerId: string;
  tenantId: string;
  sharedWith?: readonly string[];
}

export type ObjectAuthDecision =
  | { allowed: true }
  | { allowed: false; status: 400 | 403 | 404; reason: string };

const RESOURCE_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const FORBIDDEN_INTAKE_FIELDS = new Set([
  "userid",
  "ownerid",
  "orderid",
  "quoteid",
  "documentid",
  "tenantid",
  "toemail",
  "role",
  "isadmin",
  "price",
  "unitprice",
  "unitpricecents",
  "subtotal",
  "subtotalcents",
  "tax",
  "taxcents",
  "taxrate",
  "discount",
  "discountcents",
  "discountamount",
  "total",
  "totalcents",
  "amount",
  "currency",
  "manualdiscountcents",
  "customunitpricecents",
]);

export type AdminAuthResult =
  | {
      authenticated: true;
      authorized: true;
      principal: AdminTokenPayload;
      method: "bearer" | "cookie" | "api_key";
    }
  | {
      authenticated: false;
      authorized: false;
      status: 401;
      reason: string;
    }
  | {
      authenticated: true;
      authorized: false;
      status: 403;
      reason: string;
    };

/**
 * Evaluate route access under a deny-by-default policy for all API and
 * privileged routes. Only explicitly allowlisted public pages and public
 * API methods pass without admin credentials.
 */
export function evaluateRouteAccess(
  pathname: string,
  method: string
): RouteAccessDecision {
  const normalizedPath = normalizePath(pathname);
  const upperMethod = method.toUpperCase();

  if (normalizedPath.startsWith("/api/") || normalizedPath === "/api") {
    const publicMethods = PUBLIC_API_METHODS[normalizedPath];
    if (publicMethods) {
      if (!publicMethods.includes(upperMethod)) {
        return { action: "method_not_allowed", allowedMethods: publicMethods };
      }
      return { action: "allow_public" };
    }

    const authMethods = AUTHENTICATED_API_METHODS[normalizedPath];
    if (authMethods) {
      if (!authMethods.includes(upperMethod)) {
        return { action: "method_not_allowed", allowedMethods: authMethods };
      }
      return { action: "require_authenticated", isApi: true };
    }

    if (/^\/api\/files\/[^/]+$/.test(normalizedPath)) {
      if (upperMethod !== "GET") {
        return { action: "method_not_allowed", allowedMethods: ["GET"] };
      }
      return { action: "require_authenticated", isApi: true };
    }

    return { action: "require_admin", isApi: true };
  }

  if (
    normalizedPath === "/admin" ||
    normalizedPath.startsWith("/admin/") ||
    normalizedPath === "/dashboard" ||
    normalizedPath.startsWith("/dashboard/") ||
    normalizedPath === "/internal" ||
    normalizedPath.startsWith("/internal/")
  ) {
    return { action: "require_admin", isApi: false };
  }

  if (
    PUBLIC_EXACT_PATHS.has(normalizedPath) ||
    PUBLIC_PAGE_PREFIXES.some((prefix) => normalizedPath.startsWith(prefix))
  ) {
    return { action: "allow_public" };
  }

  // Unknown non-privileged paths fall through to Next.js 404 page
  return { action: "allow_public" };
}

function normalizePath(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  return pathname.length > 1 && pathname.endsWith("/")
    ? pathname.slice(0, -1)
    : pathname;
}

/**
 * Sanitize and validate a raw Host / X-Forwarded-Host header value to prevent
 * header injection and arbitrary tenant spoofing.
 */
export function sanitizeTenantHost(raw: string | null | undefined): string {
  const firstHop = (raw ?? "").split(",")[0].trim().toLowerCase();
  const withoutPort = firstHop.split(":")[0].trim();
  if (!withoutPort || withoutPort.length > 253) return "";
  if (!HOSTNAME_REGEX.test(withoutPort)) return "";
  return withoutPort;
}

/**
 * Resolve the effective request hostname from trusted proxy/host headers,
 * never trusting client-injected `x-tenant-host`.
 */
export function resolveRequestHost(headers: Headers): string {
  const hostHeader = sanitizeTenantHost(headers.get("host"));
  const forwardedHost = sanitizeTenantHost(headers.get("x-forwarded-host"));

  // Prefer forwarded host on edge platforms when host is missing or internal
  if (forwardedHost && (!hostHeader || hostHeader === "localhost")) {
    return forwardedHost;
  }
  return hostHeader || forwardedHost || "";
}

function getConfiguredSecret(envValue: string | undefined): string {
  const trimmed = (envValue ?? "").trim();
  return trimmed.length >= MIN_SECRET_LENGTH ? trimmed : "";
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(input: string): Uint8Array | null {
  try {
    const padded = input.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - (input.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

/**
 * Issue a signed HMAC-SHA256 session token (useful for server login handlers and tests).
 */
export async function signAdminSessionToken(
  payload: AdminTokenPayload,
  secretOverride?: string
): Promise<string> {
  const secret = getConfiguredSecret(
    secretOverride ?? process.env.ADMIN_SESSION_SECRET
  );
  if (!secret) {
    throw new Error("ADMIN_SESSION_SECRET is not configured (min 16 chars).");
  }

  const enc = new TextEncoder();
  const bodyB64 = toBase64Url(enc.encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(bodyB64));
  const sigB64 = toBase64Url(new Uint8Array(sigBuf));
  return `${bodyB64}.${sigB64}`;
}

export async function verifySessionToken(
  token: string,
  secretOverride?: string
): Promise<AdminAuthResult> {
  const secret = getConfiguredSecret(
    secretOverride ?? process.env.ADMIN_SESSION_SECRET
  );
  if (!secret) {
    return {
      authenticated: false,
      authorized: false,
      status: 401,
      reason: "Server authentication secret is not configured.",
    };
  }

  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return {
      authenticated: false,
      authorized: false,
      status: 401,
      reason: "Malformed session token.",
    };
  }

  const [bodyB64, sigB64] = parts;
  const sigBytes = fromBase64Url(sigB64);
  const bodyBytes = fromBase64Url(bodyB64);
  if (!sigBytes || !bodyBytes) {
    return {
      authenticated: false,
      authorized: false,
      status: 401,
      reason: "Invalid token encoding.",
    };
  }

  try {
    const key = await importHmacKey(secret);
    const enc = new TextEncoder();
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes.buffer.slice(
        sigBytes.byteOffset,
        sigBytes.byteOffset + sigBytes.byteLength
      ) as ArrayBuffer,
      enc.encode(bodyB64)
    );
    if (!valid) {
      return {
        authenticated: false,
        authorized: false,
        status: 401,
        reason: "Invalid token signature.",
      };
    }

    const decoded = JSON.parse(new TextDecoder().decode(bodyBytes)) as Partial<
      AdminTokenPayload
    >;
    if (
      typeof decoded.sub !== "string" ||
      !decoded.sub.trim() ||
      typeof decoded.exp !== "number" ||
      !Number.isFinite(decoded.exp) ||
      typeof decoded.role !== "string" ||
      (decoded.tenantId !== undefined && typeof decoded.tenantId !== "string")
    ) {
      return {
        authenticated: false,
        authorized: false,
        status: 401,
        reason: "Invalid token claims.",
      };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (decoded.exp <= nowSec) {
      return {
        authenticated: false,
        authorized: false,
        status: 401,
        reason: "Session token has expired.",
      };
    }

    if (isSessionRevoked(decoded.sub, decoded.jti, decoded.iat)) {
      return {
        authenticated: false,
        authorized: false,
        status: 401,
        reason: "Session has been revoked.",
      };
    }

    return {
      authenticated: true,
      authorized: true,
      principal: {
        sub: decoded.sub,
        role: decoded.role,
        exp: decoded.exp,
        iat: decoded.iat,
        tenantId: decoded.tenantId,
        jti: decoded.jti,
        amr: decoded.amr,
      },
      method: "bearer",
    };
  } catch {
    return {
      authenticated: false,
      authorized: false,
      status: 401,
      reason: "Token verification failed.",
    };
  }
}

/**
 * Verify an HMAC-SHA256 admin session token and check expiration + admin role.
 * Fails closed whenever the server secret is unconfigured.
 */
export async function verifyAdminSessionToken(
  token: string,
  secretOverride?: string
): Promise<AdminAuthResult> {
  const result = await verifySessionToken(token, secretOverride);
  if (!result.authenticated || !result.authorized) {
    return result;
  }

  if (result.principal.role !== "admin") {
    return {
      authenticated: true,
      authorized: false,
      status: 403,
      reason: "Insufficient role permissions.",
    };
  }

  return result;
}

/**
 * Validate a user/order/quote/document/tenant identifier to block path
 * traversal, empty IDs, or injection characters before any data lookup.
 */
export function validateResourceId(
  id: string | null | undefined,
  label = "resourceId"
): { valid: true; value: string } | { valid: false; reason: string } {
  const trimmed = (id ?? "").trim();
  if (!trimmed || trimmed.includes("..") || !RESOURCE_ID_REGEX.test(trimmed)) {
    return { valid: false, reason: `Invalid ${label} format.` };
  }
  return { valid: true, value: trimmed };
}

/**
 * Enforce account-level user and tenant scope for endpoints accepting a
 * `userId` or `tenantId` parameter.
 */
export function authorizeUserScope(
  principal: AdminTokenPayload,
  requestedUserId: string,
  requestedTenantId?: string
): ObjectAuthDecision {
  const userCheck = validateResourceId(requestedUserId, "userId");
  if (!userCheck.valid) {
    return { allowed: false, status: 400, reason: userCheck.reason };
  }

  if (requestedTenantId !== undefined) {
    const tenantCheck = validateResourceId(requestedTenantId, "tenantId");
    if (!tenantCheck.valid) {
      return { allowed: false, status: 400, reason: tenantCheck.reason };
    }
    if (principal.tenantId && principal.tenantId !== tenantCheck.value) {
      return {
        allowed: false,
        status: 403,
        reason: "Cross-tenant access is denied.",
      };
    }
  }

  if (principal.role !== "admin" && principal.sub !== userCheck.value) {
    return {
      allowed: false,
      status: 403,
      reason: "Cross-account user access is denied.",
    };
  }

  return { allowed: true };
}

/**
 * Enforce object-level authorization (BOLA/IDOR protection) for any resource
 * identified by orderId, quoteId, documentId, or userId.
 * Always fails closed when ownerId or tenantId is missing or mismatched.
 */
export function authorizeObjectAccess(
  principal: AdminTokenPayload | null | undefined,
  resource: Partial<OwnedResource> | null | undefined,
  action: ResourceAction,
  options: { maskUnauthorizedAsNotFound?: boolean } = {}
): ObjectAuthDecision {
  const denyStatus = options.maskUnauthorizedAsNotFound ? 404 : 403;

  if (!principal || !principal.sub) {
    return { allowed: false, status: denyStatus, reason: "Missing principal." };
  }

  if (!resource || !resource.id || !resource.ownerId || !resource.tenantId) {
    return {
      allowed: false,
      status: denyStatus,
      reason: "Resource ownership metadata is missing.",
    };
  }

  const idCheck = validateResourceId(resource.id, "resourceId");
  if (!idCheck.valid) {
    return { allowed: false, status: 400, reason: idCheck.reason };
  }

  // Cross-tenant isolation applies to ALL roles with a bound tenantId (including tenant admins)
  if (principal.tenantId && principal.tenantId !== resource.tenantId) {
    return {
      allowed: false,
      status: denyStatus,
      reason: "Cross-tenant resource access is denied.",
    };
  }

  if (principal.role === "admin") {
    return { allowed: true };
  }

  if (resource.ownerId === principal.sub) {
    return { allowed: true };
  }

  if (
    action === "read" &&
    Array.isArray(resource.sharedWith) &&
    resource.sharedWith.includes(principal.sub)
  ) {
    return { allowed: true };
  }

  return {
    allowed: false,
    status: denyStatus,
    reason: "Caller does not own this resource.",
  };
}

/**
 * Detect disallowed ownership, routing, or privilege override keys in
 * public intake payloads (e.g. `userId`, `ownerId`, `tenantId`, `role`).
 */
export function findForbiddenResourceFields(keys: Iterable<string>): string[] {
  const matches: string[] = [];
  for (const key of keys) {
    if (FORBIDDEN_INTAKE_FIELDS.has(key.trim().toLowerCase())) {
      matches.push(key);
    }
  }
  return matches;
}

async function verifyConstantTimeApiKey(
  provided: string,
  expected: string
): Promise<boolean> {
  const enc = new TextEncoder();
  const [aHash, bHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const a = new Uint8Array(aHash);
  const b = new Uint8Array(bHash);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function extractCookieValue(cookieHeader: string | null, name: string): string {
  if (!cookieHeader) return "";
  const cookies = cookieHeader.split(";");
  for (const part of cookies) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return "";
}

/**
 * Authenticate any signed user session (customer, staff, or admin) from
 * `Authorization: Bearer` or the `pd_admin_session` cookie.
 */
export async function authenticateSessionRequest(
  headers: Headers
): Promise<AdminAuthResult> {
  const authHeader = (headers.get("authorization") ?? "").trim();
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    const res = await verifySessionToken(token);
    if (res.authenticated && res.authorized) {
      return { ...res, method: "bearer" };
    }
    return res;
  }

  const cookieToken = extractCookieValue(
    headers.get("cookie"),
    ADMIN_SESSION_COOKIE
  );
  if (cookieToken) {
    const res = await verifySessionToken(cookieToken);
    if (res.authenticated && res.authorized) {
      return { ...res, method: "cookie" };
    }
    return res;
  }

  return {
    authenticated: false,
    authorized: false,
    status: 401,
    reason: "Authentication required.",
  };
}

/**
 * Authenticate and authorize an incoming request for protected/admin access.
 * Enforces server-side verification of either:
 * 1) `Authorization: Bearer <signed-session-token>`
 * 2) `HttpOnly` cookie `pd_admin_session`
 * 3) `x-admin-api-key` matching `ADMIN_API_KEY` (when explicitly configured)
 */
export async function authenticateAdminRequest(
  headers: Headers
): Promise<AdminAuthResult> {
  const providedApiKey = (headers.get("x-admin-api-key") ?? "").trim();
  const configuredApiKey = getConfiguredSecret(process.env.ADMIN_API_KEY);
  const authHeader = (headers.get("authorization") ?? "").trim();
  const cookieToken = extractCookieValue(
    headers.get("cookie"),
    ADMIN_SESSION_COOKIE
  );

  if (authHeader || cookieToken) {
    const session = await authenticateSessionRequest(headers);
    if (!session.authenticated || !session.authorized) {
      return session;
    }
    if (session.principal.role !== "admin") {
      return {
        authenticated: true,
        authorized: false,
        status: 403,
        reason: "Insufficient role permissions.",
      };
    }
    return session;
  }

  if (providedApiKey && configuredApiKey) {
    const match = await verifyConstantTimeApiKey(
      providedApiKey,
      configuredApiKey
    );
    if (match) {
      return {
        authenticated: true,
        authorized: true,
        principal: {
          sub: "admin-api-key",
          role: "admin",
          exp: Math.floor(Date.now() / 1000) + 60,
        },
        method: "api_key",
      };
    }
    return {
      authenticated: false,
      authorized: false,
      status: 401,
      reason: "Invalid API key.",
    };
  }

  return {
    authenticated: false,
    authorized: false,
    status: 401,
    reason: "Authentication required.",
  };
}

/**
 * Verify that browser-originated POST requests come from a trusted same-origin
 * host (or explicit ALLOWED_ORIGINS), blocking cross-site forged submissions.
 */
export function isTrustedRequestOrigin(
  headers: Headers,
  allowedDomains: readonly string[] = []
): boolean {
  const originHeader = (headers.get("origin") ?? "").trim();
  const secFetchSite = (headers.get("sec-fetch-site") ?? "").trim().toLowerCase();

  if (secFetchSite === "cross-site") {
    return false;
  }

  if (!originHeader) {
    // Allow non-browser / same-origin requests without Origin unless explicitly cross-site
    return true;
  }

  let originHost = "";
  try {
    originHost = sanitizeTenantHost(new URL(originHeader).hostname);
  } catch {
    return false;
  }
  if (!originHost) return false;

  const requestHost = resolveRequestHost(headers);
  if (requestHost && originHost === requestHost) {
    return true;
  }

  const extraOrigins = (process.env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => sanitizeTenantHost(o.replace(/^https?:\/\//i, "")))
    .filter(Boolean);

  const allowlist = [...allowedDomains, ...extraOrigins];
  return allowlist.some((pattern) => {
    const clean = pattern.toLowerCase().trim();
    if (clean.startsWith("*.")) {
      return originHost.endsWith(clean.slice(1));
    }
    return originHost === clean;
  });
}

/** Simple in-memory sliding-window rate limiter per client IP + scope. */
const rateLimitStore = new Map<string, number[]>();

export function checkRateLimit(
  key: string,
  limit = 10,
  windowMs = 60_000
): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
  const now = Date.now();
  const windowStart = now - windowMs;
  const existing = (rateLimitStore.get(key) ?? []).filter(
    (ts) => ts > windowStart
  );

  if (existing.length >= limit) {
    const oldest = existing[0] ?? now;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + windowMs - now) / 1000)
    );
    rateLimitStore.set(key, existing);
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }

  existing.push(now);
  rateLimitStore.set(key, existing);
  return {
    allowed: true,
    remaining: Math.max(0, limit - existing.length),
    retryAfterSeconds: 0,
  };
}

export function resetRateLimitStore(): void {
  rateLimitStore.clear();
}

export function extractClientIp(headers: Headers): string {
  const forwarded = (headers.get("x-forwarded-for") ?? "")
    .split(",")[0]
    .trim();
  const realIp = (headers.get("x-real-ip") ?? "").trim();
  return forwarded || realIp || "unknown";
}

export const PAGE_CSP_DIRECTIVES = [
  "default-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "script-src 'self' 'unsafe-inline' https://www.googletagmanager.com https://embed.tawk.to https://va.vercel-scripts.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://embed.tawk.to",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data: https://fonts.gstatic.com https://embed.tawk.to",
  "connect-src 'self' https://www.google-analytics.com https://region1.google-analytics.com https://firestore.googleapis.com https://*.firebaseio.com https://*.tawk.to wss://*.tawk.to https://vitals.vercel-insights.com",
  "frame-src 'self' https://*.tawk.to",
  "media-src 'self'",
  "upgrade-insecure-requests",
].join("; ");

export const API_CSP_DIRECTIVES = [
  "default-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

export function applySecurityHeaders(
  response: Response,
  options?: { isApi?: boolean }
): Response {
  const isApi =
    options?.isApi ??
    Boolean(response.headers.get("content-type")?.includes("application/json"));

  response.headers.set(
    "Content-Security-Policy",
    isApi ? API_CSP_DIRECTIVES : PAGE_CSP_DIRECTIVES
  );
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  response.headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()"
  );
  response.headers.set(
    "Strict-Transport-Security",
    "max-age=31536000; includeSubDomains"
  );
  return response;
}

const revokedTokenIds = new Map<string, number>();
const userRevokedBeforeSec = new Map<string, number>();

export function revokeSessionById(jti: string, expSec: number): void {
  if (!jti) return;
  revokedTokenIds.set(jti, expSec);
}

export function revokeAllUserSessions(
  userId: string,
  cutoffSec = Math.floor(Date.now() / 1000)
): void {
  if (!userId) return;
  userRevokedBeforeSec.set(userId, cutoffSec);
}

export function isSessionRevoked(
  userId: string,
  jti?: string,
  iatSec?: number
): boolean {
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [id, exp] of revokedTokenIds.entries()) {
    if (exp <= nowSec) revokedTokenIds.delete(id);
  }
  if (jti && revokedTokenIds.has(jti)) {
    return true;
  }
  const cutoff = userRevokedBeforeSec.get(userId);
  if (cutoff !== undefined) {
    // Tokens without iat or issued at/before password reset / revocation cutoff are invalid
    if (typeof iatSec !== "number" || iatSec <= cutoff) {
      return true;
    }
  }
  return false;
}

export function resetRevokedSessions(): void {
  revokedTokenIds.clear();
  userRevokedBeforeSec.clear();
}

export function buildSessionCookieHeader(
  token: string,
  maxAgeSeconds = 900,
  secure = process.env.NODE_ENV === "production"
): string {
  const parts = [
    `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    `Max-Age=${maxAgeSeconds}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildLogoutCookieHeader(
  secure = process.env.NODE_ENV === "production"
): string {
  const parts = [
    `${ADMIN_SESSION_COOKIE}=`,
    "Path=/",
    "Max-Age=0",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}
