import {
  ADMIN_SESSION_COOKIE,
  REFRESH_TOKEN_COOKIE,
  applySecurityHeaders,
  extractCookieValue,
  isTrustedRequestOrigin,
} from "./access-control";
import { generateCsprngHex } from "./crypto-random";

export const CSRF_COOKIE_NAME = "pd_csrf_token";
export const CSRF_HEADER_NAME = "x-csrf-token";
const DEFAULT_CSRF_TTL_SEC = 7 * 24 * 3600;
const MIN_SECRET_LENGTH = 32;

function getCsrfSigningSecret(secretOverride?: string): string {
  const secret = (secretOverride ?? process.env.ADMIN_SESSION_SECRET ?? "").trim();
  return secret.length >= MIN_SECRET_LENGTH ? secret : "";
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function computeCsrfSignature(
  nonce: string,
  expSec: number,
  secret: string
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`pd-csrf:${nonce}:${expSec}`)
  );
  return toHex(new Uint8Array(sigBuf));
}

/** Issue a signed double-submit CSRF token (`nonce.expSec.hmacHex`). */
export async function generateSignedCsrfToken(
  ttlSeconds = DEFAULT_CSRF_TTL_SEC,
  secretOverride?: string
): Promise<string> {
  const secret = getCsrfSigningSecret(secretOverride);
  if (!secret) {
    throw new Error("ADMIN_SESSION_SECRET is not configured for CSRF signing.");
  }
  const nonce = generateCsprngHex(16);
  const expSec = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = await computeCsrfSignature(nonce, expSec, secret);
  return `${nonce}.${expSec}.${sig}`;
}

/** Verify a signed CSRF token's format, HMAC signature, and expiration. */
export async function verifySignedCsrfToken(
  token: string,
  options: { secretOverride?: string; nowSec?: number } = {}
): Promise<boolean> {
  const secret = getCsrfSigningSecret(options.secretOverride);
  if (!secret) return false;

  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [nonce, expRaw, sig] = parts;
  if (!/^[0-9a-f]{32}$/.test(nonce) || !/^\d+$/.test(expRaw) || !/^[0-9a-f]{64}$/.test(sig)) {
    return false;
  }

  const expSec = Number(expRaw);
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expSec) || expSec <= nowSec) {
    return false;
  }

  const expectedSig = await computeCsrfSignature(nonce, expSec, secret);
  return constantTimeEqual(sig, expectedSig);
}

export function buildCsrfCookieHeader(
  token: string,
  maxAgeSeconds = DEFAULT_CSRF_TTL_SEC,
  secure = process.env.NODE_ENV === "production"
): string {
  const parts = [
    `${CSRF_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    `Max-Age=${maxAgeSeconds}`,
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearCsrfCookieHeader(
  secure = process.env.NODE_ENV === "production"
): string {
  const parts = [
    `${CSRF_COOKIE_NAME}=`,
    "Path=/",
    "Max-Age=0",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * Enforce double-submit signed CSRF verification on state-changing requests
 * carrying browser authentication cookies (`pd_admin_session` or `pd_refresh_token`).
 */
export async function verifyCsrfForCookieRequest(
  request: Request,
  options: { requireExplicitToken?: boolean; secretOverride?: string; nowSec?: number } = {}
): Promise<{ ok: true } | { ok: false; status: 403; error: string }> {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return { ok: true };
  }

  const cookieHeader = request.headers.get("cookie");
  const hasAuthCookie = Boolean(
    extractCookieValue(cookieHeader, ADMIN_SESSION_COOKIE) ||
      extractCookieValue(cookieHeader, REFRESH_TOKEN_COOKIE)
  );
  const hasBearer = (request.headers.get("authorization") ?? "")
    .trim()
    .toLowerCase()
    .startsWith("bearer ");

  // Require double-submit CSRF whenever session/refresh cookies are present
  // (or explicitly requested), even if Authorization is absent or co-sent.
  if (!hasAuthCookie && !options.requireExplicitToken) {
    return { ok: true };
  }
  if (hasBearer && !hasAuthCookie && !options.requireExplicitToken) {
    return { ok: true };
  }

  const cookieToken = extractCookieValue(cookieHeader, CSRF_COOKIE_NAME).trim();
  const headerToken = (request.headers.get(CSRF_HEADER_NAME) ?? "").trim();

  if (!cookieToken || !headerToken) {
    return {
      ok: false,
      status: 403,
      error: "Missing CSRF token cookie or header.",
    };
  }

  if (!constantTimeEqual(cookieToken, headerToken)) {
    return {
      ok: false,
      status: 403,
      error: "CSRF token mismatch.",
    };
  }

  const validSig = await verifySignedCsrfToken(cookieToken, {
    secretOverride: options.secretOverride,
    nowSec: options.nowSec,
  });
  if (!validSig) {
    return {
      ok: false,
      status: 403,
      error: "Invalid or expired CSRF token.",
    };
  }

  return { ok: true };
}

/**
 * Read-only CSRF bootstrap endpoint (`GET /api/auth/csrf`).
 * Issues an HMAC-signed CSRF cookie + token with zero state mutations.
 */
export async function handleCsrfTokenGet(
  request: Request,
  allowedDomains: readonly string[] = [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ]
): Promise<Response> {
  if (request.method.toUpperCase() !== "GET") {
    const res = new Response(
      JSON.stringify({ success: false, error: "Method not allowed." }),
      {
        status: 405,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Allow: "GET",
        },
      }
    );
    return applySecurityHeaders(res, { isApi: true });
  }

  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    const res = new Response(
      JSON.stringify({ success: false, error: "Untrusted origin." }),
      { status: 403, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
    return applySecurityHeaders(res, { isApi: true });
  }

  try {
    const csrfToken = await generateSignedCsrfToken();
    const res = new Response(
      JSON.stringify({ success: true, csrfToken }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }
    );
    res.headers.append("Set-Cookie", buildCsrfCookieHeader(csrfToken));
    return applySecurityHeaders(res, { isApi: true });
  } catch {
    const res = new Response(
      JSON.stringify({ success: false, error: "CSRF signing is not configured." }),
      { status: 500, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
    return applySecurityHeaders(res, { isApi: true });
  }
}
