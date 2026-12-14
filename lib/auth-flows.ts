import { z } from "zod";
import {
  applySecurityHeaders,
  authenticateSessionRequest,
  buildLogoutCookieHeader,
  buildSessionCookieHeader,
  checkRateLimit,
  extractClientIp,
  isTrustedRequestOrigin,
  revokeAllUserSessions,
  revokeSessionById,
  signAdminSessionToken,
  verifySessionToken,
} from "./access-control";
import {
  defaultUserStore,
  hashPassword,
  type UserAccountRecord,
  type UserStore,
} from "./users";

export type ChallengePurpose = "email_otp" | "2fa_login" | "account_recovery";

export interface OtpChallengeRecord {
  id: string;
  userId: string;
  tenantId: string;
  email: string;
  purpose: ChallengePurpose;
  saltHex: string;
  codeHashHex: string;
  attempts: number;
  maxAttempts: number;
  expiresAtMs: number;
  consumed: boolean;
}

const MAX_LOGIN_FAILURES = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
const RECOVERY_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_OTP_ATTEMPTS = 5;

const DUMMY_PBKDF2_HASH =
  "pbkdf2_sha256$100000$00112233445566778899aabbccddeeff$00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function fromHex(hex: string): Uint8Array | null {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** Generate a cryptographically uniform 6-digit OTP using rejection sampling. */
export function generateSecureOtp(): string {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / 1_000_000) * 1_000_000;
  while (true) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) {
      return String(buf[0] % 1_000_000).padStart(6, "0");
    }
  }
}

async function hashOtpCode(saltHex: string, code: string): Promise<string> {
  const enc = new TextEncoder();
  const digest = await crypto.subtle.digest(
    "SHA-256",
    enc.encode(`${saltHex}:${code}`)
  );
  return toHex(new Uint8Array(digest));
}

export async function verifyPassword(
  password: string,
  storedHash: string
): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number(parts[1]);
  const saltBytes = fromHex(parts[2]);
  const expectedHex = parts[3].toLowerCase();
  if (!Number.isInteger(iterations) || iterations < 10_000 || !saltBytes) {
    return false;
  }

  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: saltBytes.buffer.slice(
        saltBytes.byteOffset,
        saltBytes.byteOffset + saltBytes.byteLength
      ) as ArrayBuffer,
      iterations,
    },
    baseKey,
    256
  );
  return constantTimeEqualHex(toHex(new Uint8Array(bits)), expectedHex);
}

/**
 * Atomic, serialized challenge & login-attempt store preventing concurrent
 * OTP/2FA/recovery replay race conditions and brute-force bypassing.
 */
export class AtomicAuthChallengeStore {
  private challenges = new Map<string, OtpChallengeRecord>();
  private loginFailures = new Map<string, { count: number; lockUntilMs: number }>();
  private txQueue: Promise<unknown> = Promise.resolve();

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.txQueue.then(fn);
    this.txQueue = run.catch(() => undefined);
    return run;
  }

  async createChallenge(params: {
    userId: string;
    tenantId: string;
    email: string;
    purpose: ChallengePurpose;
    code?: string;
    ttlMs?: number;
    maxAttempts?: number;
    nowMs?: number;
  }): Promise<{ challengeId: string; code: string; expiresAtMs: number }> {
    return this.runSerialized(async () => {
      const nowMs = params.nowMs ?? Date.now();
      const ttlMs =
        params.ttlMs ??
        (params.purpose === "account_recovery" ? RECOVERY_TTL_MS : OTP_TTL_MS);
      const code = params.code ?? generateSecureOtp();
      const saltBytes = new Uint8Array(16);
      crypto.getRandomValues(saltBytes);
      const saltHex = toHex(saltBytes);
      const codeHashHex = await hashOtpCode(saltHex, code);
      const challengeId = `chl_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;

      // Invalidate any prior unconsumed challenge for the same user + purpose
      for (const existing of this.challenges.values()) {
        if (
          existing.userId === params.userId &&
          existing.purpose === params.purpose &&
          !existing.consumed
        ) {
          existing.consumed = true;
        }
      }

      const record: OtpChallengeRecord = {
        id: challengeId,
        userId: params.userId,
        tenantId: params.tenantId,
        email: params.email.toLowerCase(),
        purpose: params.purpose,
        saltHex,
        codeHashHex,
        attempts: 0,
        maxAttempts: params.maxAttempts ?? MAX_OTP_ATTEMPTS,
        expiresAtMs: nowMs + ttlMs,
        consumed: false,
      };
      this.challenges.set(challengeId, record);

      return { challengeId, code, expiresAtMs: record.expiresAtMs };
    });
  }

  /**
   * Atomically verify and consume an OTP challenge inside a serialized critical section.
   * Ensures single-use even under concurrent verification requests.
   */
  async verifyAndConsumeChallenge(params: {
    challengeId: string;
    purpose: ChallengePurpose;
    code: string;
    expectedUserId?: string;
    nowMs?: number;
  }): Promise<
    | { ok: true; challenge: OtpChallengeRecord }
    | { ok: false; status: 400 | 401 | 404 | 409 | 429; error: string }
  > {
    return this.runSerialized(async () => {
      const record = this.challenges.get(params.challengeId);
      if (!record || record.purpose !== params.purpose) {
        return { ok: false, status: 404, error: "Verification challenge not found." };
      }

      if (params.expectedUserId && record.userId !== params.expectedUserId) {
        return { ok: false, status: 401, error: "Challenge does not match principal." };
      }

      if (record.consumed) {
        return {
          ok: false,
          status: 409,
          error: "Verification code has already been used.",
        };
      }

      const nowMs = params.nowMs ?? Date.now();
      if (nowMs >= record.expiresAtMs) {
        record.consumed = true;
        return {
          ok: false,
          status: 400,
          error: "Verification code has expired.",
        };
      }

      if (record.attempts >= record.maxAttempts) {
        record.consumed = true;
        return {
          ok: false,
          status: 429,
          error: "Maximum verification attempts exceeded.",
        };
      }

      const providedHash = await hashOtpCode(record.saltHex, params.code.trim());
      if (!constantTimeEqualHex(providedHash, record.codeHashHex)) {
        record.attempts += 1;
        if (record.attempts >= record.maxAttempts) {
          record.consumed = true;
          return {
            ok: false,
            status: 429,
            error: "Maximum verification attempts exceeded.",
          };
        }
        return {
          ok: false,
          status: 401,
          error: "Invalid verification code.",
        };
      }

      // Single-use: mark consumed atomically before releasing lock
      record.consumed = true;
      return { ok: true, challenge: { ...record } };
    });
  }

  async isAccountLocked(accountKey: string, nowMs = Date.now()): Promise<boolean> {
    return this.runSerialized(async () => {
      const entry = this.loginFailures.get(accountKey);
      if (!entry) return false;
      if (entry.lockUntilMs > nowMs) return true;
      if (entry.lockUntilMs !== 0 && entry.lockUntilMs <= nowMs) {
        this.loginFailures.delete(accountKey);
      }
      return false;
    });
  }

  async recordLoginFailure(
    accountKey: string,
    nowMs = Date.now()
  ): Promise<{ locked: boolean; attempts: number }> {
    return this.runSerialized(async () => {
      const current = this.loginFailures.get(accountKey) ?? {
        count: 0,
        lockUntilMs: 0,
      };
      if (current.lockUntilMs > nowMs) {
        return { locked: true, attempts: current.count };
      }
      const nextCount = current.count + 1;
      const locked = nextCount >= MAX_LOGIN_FAILURES;
      this.loginFailures.set(accountKey, {
        count: nextCount,
        lockUntilMs: locked ? nowMs + LOGIN_LOCKOUT_MS : 0,
      });
      return { locked, attempts: nextCount };
    });
  }

  async clearLoginFailures(accountKey: string): Promise<void> {
    return this.runSerialized(async () => {
      this.loginFailures.delete(accountKey);
    });
  }

  clear(): void {
    this.challenges.clear();
    this.loginFailures.clear();
  }
}

export const defaultAuthChallengeStore = new AtomicAuthChallengeStore();

function authJsonResponse(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders?: Record<string, string>
): Response {
  const res = new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...(extraHeaders ?? {}),
    },
  });
  return applySecurityHeaders(res);
}

const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
});

const otpRequestSchema = z.object({
  email: z.string().trim().email().max(254),
});

const otpVerifySchema = z.object({
  challengeId: z.string().trim().min(1).max(128),
  code: z.string().trim().regex(/^\d{6}$/, "OTP code must be 6 digits."),
});

const twoFactorVerifySchema = z.object({
  challengeToken: z.string().trim().min(10).max(2048),
  challengeId: z.string().trim().min(1).max(128),
  code: z.string().trim().regex(/^\d{6}$/, "2FA code must be 6 digits."),
});

const recoveryConfirmSchema = z.object({
  challengeId: z.string().trim().min(1).max(128),
  code: z.string().trim().regex(/^\d{6}$/, "Recovery code must be 6 digits."),
  newPassword: z
    .string()
    .min(10, "New password must be at least 10 characters.")
    .max(128),
});

async function issueUserSession(
  user: UserAccountRecord,
  amr: readonly string[],
  ttlSeconds = 900
): Promise<{ token: string; cookieHeader: string }> {
  const nowSec = Math.floor(Date.now() / 1000);
  const token = await signAdminSessionToken({
    sub: user.id,
    role: user.role,
    tenantId: user.tenantId,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
    jti: crypto.randomUUID(),
    amr,
  });
  return {
    token,
    cookieHeader: buildSessionCookieHeader(token, ttlSeconds),
  };
}

/**
 * Login handler (`POST /api/auth/login`).
 * Enforces IP + account brute-force lockout, constant-time PBKDF2 password check,
 * generic error messages, 2FA challenge gating, and HttpOnly session cookies.
 */
export async function handleLoginPost(
  request: Request,
  options: {
    userStore?: UserStore;
    challengeStore?: AtomicAuthChallengeStore;
    tenantId?: string;
    allowedDomains?: readonly string[];
    nowMs?: number;
  } = {}
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return authJsonResponse({ success: false, error: "Method not allowed." }, 405, {
      Allow: "POST",
    });
  }

  const allowedDomains = options.allowedDomains ?? [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ];
  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return authJsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  const clientIp = extractClientIp(request.headers);
  const ipRate = checkRateLimit(`login:${clientIp}`, 15, 60_000);
  if (!ipRate.allowed) {
    return authJsonResponse(
      { success: false, error: "Too many login attempts. Please try again later." },
      429,
      { "Retry-After": String(ipRate.retryAfterSeconds) }
    );
  }

  const rawBody = await request.json().catch(() => null);
  const parsed = loginSchema.safeParse(rawBody);
  if (!parsed.success) {
    return authJsonResponse(
      { success: false, error: "Invalid email or password." },
      400
    );
  }

  const tenantId = options.tenantId || "powerdigitizing";
  const email = parsed.data.email.toLowerCase();
  const accountKey = `${tenantId}:${email}`;
  const nowMs = options.nowMs ?? Date.now();
  const userStore = options.userStore ?? defaultUserStore;
  const challengeStore = options.challengeStore ?? defaultAuthChallengeStore;

  if (await challengeStore.isAccountLocked(accountKey, nowMs)) {
    return authJsonResponse(
      {
        success: false,
        error: "Account temporarily locked due to repeated failed login attempts.",
      },
      429
    );
  }

  const user = await userStore.getUserByEmail(tenantId, email);
  // Always run PBKDF2 even when user does not exist to prevent timing enumeration
  const passwordValid = await verifyPassword(
    parsed.data.password,
    user ? user.passwordHash : DUMMY_PBKDF2_HASH
  );

  if (!user || !passwordValid) {
    const failState = await challengeStore.recordLoginFailure(accountKey, nowMs);
    if (failState.locked) {
      return authJsonResponse(
        {
          success: false,
          error: "Account temporarily locked due to repeated failed login attempts.",
        },
        429
      );
    }
    return authJsonResponse(
      { success: false, error: "Invalid email or password." },
      401
    );
  }

  if (user.status !== "active") {
    return authJsonResponse(
      { success: false, error: "Account is suspended." },
      403
    );
  }

  await challengeStore.clearLoginFailures(accountKey);

  // Enforce 2FA challenge before issuing any authenticated session
  if (user.twoFactorEnabled) {
    const challenge = await challengeStore.createChallenge({
      userId: user.id,
      tenantId: user.tenantId,
      email: user.email,
      purpose: "2fa_login",
      nowMs,
    });
    const nowSec = Math.floor(nowMs / 1000);
    const challengeToken = await signAdminSessionToken({
      sub: user.id,
      role: "mfa_pending",
      tenantId: user.tenantId,
      iat: nowSec,
      exp: nowSec + 300,
      jti: challenge.challengeId,
    });

    return authJsonResponse({
      success: true,
      requiresTwoFactor: true,
      challengeId: challenge.challengeId,
      challengeToken,
      // Never return plaintext OTP code in production HTTP responses
    });
  }

  const session = await issueUserSession(user, ["pwd"]);
  return authJsonResponse(
    {
      success: true,
      requiresTwoFactor: false,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        tenantId: user.tenantId,
      },
    },
    200,
    { "Set-Cookie": session.cookieHeader }
  );
}

/**
 * Logout handler (`POST /api/auth/logout`).
 * Revokes the current session `jti` on the server so replaying the token fails (401),
 * and clears the HttpOnly session cookie.
 */
export async function handleLogoutPost(
  request: Request,
  options: { allowedDomains?: readonly string[] } = {}
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return authJsonResponse({ success: false, error: "Method not allowed." }, 405, {
      Allow: "POST",
    });
  }

  const allowedDomains = options.allowedDomains ?? [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ];
  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return authJsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  const auth = await authenticateSessionRequest(request.headers);
  if (!auth.authenticated || !auth.authorized) {
    return authJsonResponse(
      { success: false, error: auth.reason },
      auth.status
    );
  }

  if (auth.principal.jti) {
    revokeSessionById(auth.principal.jti, auth.principal.exp);
  }

  return authJsonResponse(
    { success: true },
    200,
    { "Set-Cookie": buildLogoutCookieHeader() }
  );
}

/**
 * Request short-lived email verification OTP (`POST /api/auth/otp/request`).
 * Returns generic 200 regardless of account existence to prevent email enumeration.
 */
export async function handleOtpRequestPost(
  request: Request,
  options: {
    userStore?: UserStore;
    challengeStore?: AtomicAuthChallengeStore;
    tenantId?: string;
    allowedDomains?: readonly string[];
    onOtpGenerated?: (info: { email: string; challengeId: string; code: string }) => void;
    nowMs?: number;
  } = {}
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return authJsonResponse({ success: false, error: "Method not allowed." }, 405, {
      Allow: "POST",
    });
  }

  const allowedDomains = options.allowedDomains ?? [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ];
  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return authJsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  const clientIp = extractClientIp(request.headers);
  const rate = checkRateLimit(`otp-req:${clientIp}`, 5, 60_000);
  if (!rate.allowed) {
    return authJsonResponse(
      { success: false, error: "Too many OTP requests. Please wait." },
      429,
      { "Retry-After": String(rate.retryAfterSeconds) }
    );
  }

  const rawBody = await request.json().catch(() => null);
  const parsed = otpRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return authJsonResponse({ success: false, error: "Invalid email." }, 400);
  }

  const tenantId = options.tenantId || "powerdigitizing";
  const email = parsed.data.email.toLowerCase();
  const userStore = options.userStore ?? defaultUserStore;
  const challengeStore = options.challengeStore ?? defaultAuthChallengeStore;

  const user = await userStore.getUserByEmail(tenantId, email);
  if (user && user.status === "active") {
    const created = await challengeStore.createChallenge({
      userId: user.id,
      tenantId: user.tenantId,
      email: user.email,
      purpose: "email_otp",
      nowMs: options.nowMs,
    });
    options.onOtpGenerated?.({
      email: user.email,
      challengeId: created.challengeId,
      code: created.code,
    });
  }

  return authJsonResponse({
    success: true,
    message: "If an account exists, a verification code has been sent.",
  });
}

/**
 * Verify single-use email OTP (`POST /api/auth/otp/verify`).
 */
export async function handleOtpVerifyPost(
  request: Request,
  options: {
    userStore?: UserStore;
    challengeStore?: AtomicAuthChallengeStore;
    allowedDomains?: readonly string[];
    nowMs?: number;
  } = {}
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return authJsonResponse({ success: false, error: "Method not allowed." }, 405, {
      Allow: "POST",
    });
  }

  const allowedDomains = options.allowedDomains ?? [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ];
  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return authJsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  const rawBody = await request.json().catch(() => null);
  const parsed = otpVerifySchema.safeParse(rawBody);
  if (!parsed.success) {
    return authJsonResponse(
      { success: false, error: "Invalid verification code format." },
      400
    );
  }

  const userStore = options.userStore ?? defaultUserStore;
  const challengeStore = options.challengeStore ?? defaultAuthChallengeStore;
  const result = await challengeStore.verifyAndConsumeChallenge({
    challengeId: parsed.data.challengeId,
    purpose: "email_otp",
    code: parsed.data.code,
    nowMs: options.nowMs,
  });

  if (!result.ok) {
    return authJsonResponse({ success: false, error: result.error }, result.status);
  }

  const user = await userStore.getUserById(result.challenge.userId);
  if (user) {
    await userStore.saveUser({
      ...user,
      emailVerified: true,
      updatedAtIso: new Date().toISOString(),
    });
  }

  return authJsonResponse({ success: true, verified: true });
}

/**
 * Verify 2FA challenge and issue an authenticated MFA session (`POST /api/auth/2fa/verify`).
 */
export async function handleTwoFactorVerifyPost(
  request: Request,
  options: {
    userStore?: UserStore;
    challengeStore?: AtomicAuthChallengeStore;
    allowedDomains?: readonly string[];
    nowMs?: number;
  } = {}
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return authJsonResponse({ success: false, error: "Method not allowed." }, 405, {
      Allow: "POST",
    });
  }

  const allowedDomains = options.allowedDomains ?? [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ];
  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return authJsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  const rawBody = await request.json().catch(() => null);
  const parsed = twoFactorVerifySchema.safeParse(rawBody);
  if (!parsed.success) {
    return authJsonResponse(
      { success: false, error: "Invalid 2FA verification payload." },
      400
    );
  }

  const tokenCheck = await verifySessionToken(parsed.data.challengeToken);
  if (!tokenCheck.authenticated || !tokenCheck.authorized) {
    return authJsonResponse(
      { success: false, error: tokenCheck.reason },
      tokenCheck.status
    );
  }

  if (
    tokenCheck.principal.role !== "mfa_pending" ||
    tokenCheck.principal.jti !== parsed.data.challengeId
  ) {
    return authJsonResponse(
      { success: false, error: "Invalid 2FA challenge token binding." },
      401
    );
  }

  const challengeStore = options.challengeStore ?? defaultAuthChallengeStore;
  const userStore = options.userStore ?? defaultUserStore;

  const verified = await challengeStore.verifyAndConsumeChallenge({
    challengeId: parsed.data.challengeId,
    purpose: "2fa_login",
    code: parsed.data.code,
    expectedUserId: tokenCheck.principal.sub,
    nowMs: options.nowMs,
  });
  if (!verified.ok) {
    return authJsonResponse(
      { success: false, error: verified.error },
      verified.status
    );
  }

  const user = await userStore.getUserById(verified.challenge.userId);
  if (!user || user.status !== "active") {
    return authJsonResponse(
      { success: false, error: "Account unavailable." },
      403
    );
  }

  // Revoke the temporary challenge token ID against replay
  revokeSessionById(parsed.data.challengeId, tokenCheck.principal.exp);

  const session = await issueUserSession(user, ["pwd", "mfa"]);
  return authJsonResponse(
    {
      success: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        tenantId: user.tenantId,
      },
    },
    200,
    { "Set-Cookie": session.cookieHeader }
  );
}

/**
 * Request account recovery OTP (`POST /api/auth/recovery/request`).
 * Always returns generic 200 response to prevent account enumeration.
 */
export async function handleRecoveryRequestPost(
  request: Request,
  options: {
    userStore?: UserStore;
    challengeStore?: AtomicAuthChallengeStore;
    tenantId?: string;
    allowedDomains?: readonly string[];
    onRecoveryGenerated?: (info: {
      email: string;
      challengeId: string;
      code: string;
    }) => void;
    nowMs?: number;
  } = {}
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return authJsonResponse({ success: false, error: "Method not allowed." }, 405, {
      Allow: "POST",
    });
  }

  const allowedDomains = options.allowedDomains ?? [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ];
  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return authJsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  const clientIp = extractClientIp(request.headers);
  const rate = checkRateLimit(`rec-req:${clientIp}`, 5, 60_000);
  if (!rate.allowed) {
    return authJsonResponse(
      { success: false, error: "Too many recovery requests." },
      429,
      { "Retry-After": String(rate.retryAfterSeconds) }
    );
  }

  const rawBody = await request.json().catch(() => null);
  const parsed = otpRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return authJsonResponse({ success: false, error: "Invalid email." }, 400);
  }

  const tenantId = options.tenantId || "powerdigitizing";
  const email = parsed.data.email.toLowerCase();
  const userStore = options.userStore ?? defaultUserStore;
  const challengeStore = options.challengeStore ?? defaultAuthChallengeStore;

  const user = await userStore.getUserByEmail(tenantId, email);
  if (user && user.status === "active") {
    const created = await challengeStore.createChallenge({
      userId: user.id,
      tenantId: user.tenantId,
      email: user.email,
      purpose: "account_recovery",
      nowMs: options.nowMs,
    });
    options.onRecoveryGenerated?.({
      email: user.email,
      challengeId: created.challengeId,
      code: created.code,
    });
  }

  return authJsonResponse({
    success: true,
    message: "If an account exists, recovery instructions have been sent.",
  });
}

/**
 * Confirm account recovery (`POST /api/auth/recovery/confirm`).
 * Atomically consumes recovery challenge, resets password with fresh PBKDF2 salt,
 * clears login lockout, and revokes all prior active sessions for the user.
 */
export async function handleRecoveryConfirmPost(
  request: Request,
  options: {
    userStore?: UserStore;
    challengeStore?: AtomicAuthChallengeStore;
    allowedDomains?: readonly string[];
    nowMs?: number;
  } = {}
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return authJsonResponse({ success: false, error: "Method not allowed." }, 405, {
      Allow: "POST",
    });
  }

  const allowedDomains = options.allowedDomains ?? [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ];
  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return authJsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  const rawBody = await request.json().catch(() => null);
  const parsed = recoveryConfirmSchema.safeParse(rawBody);
  if (!parsed.success) {
    return authJsonResponse(
      {
        success: false,
        error: parsed.error.issues[0]?.message || "Invalid recovery payload.",
      },
      400
    );
  }

  const userStore = options.userStore ?? defaultUserStore;
  const challengeStore = options.challengeStore ?? defaultAuthChallengeStore;
  const nowMs = options.nowMs ?? Date.now();

  const verified = await challengeStore.verifyAndConsumeChallenge({
    challengeId: parsed.data.challengeId,
    purpose: "account_recovery",
    code: parsed.data.code,
    nowMs,
  });

  if (!verified.ok) {
    return authJsonResponse(
      { success: false, error: verified.error },
      verified.status
    );
  }

  const user = await userStore.getUserById(verified.challenge.userId);
  if (!user || user.status !== "active") {
    return authJsonResponse(
      { success: false, error: "Account unavailable." },
      403
    );
  }

  const newPasswordHash = await hashPassword(parsed.data.newPassword);
  await userStore.saveUser({
    ...user,
    passwordHash: newPasswordHash,
    updatedAtIso: new Date(nowMs).toISOString(),
  });

  await challengeStore.clearLoginFailures(`${user.tenantId}:${user.email}`);

  // Revoke all previously issued sessions so stolen pre-recovery tokens cannot be replayed
  revokeAllUserSessions(user.id, Math.floor(nowMs / 1000));

  return authJsonResponse(
    { success: true, passwordReset: true },
    200,
    { "Set-Cookie": buildLogoutCookieHeader() }
  );
}
