import { z } from "zod";
import {
  applySecurityHeaders,
  authenticateAdminRequest,
  authenticateSessionRequest,
  authorizeObjectAccess,
  checkRateLimit,
  extractClientIp,
  isTrustedRequestOrigin,
  validateResourceId,
  type AdminTokenPayload,
} from "./access-control";
import { findUnsafeQueryKeys, parseStrictQueryParams } from "./query-security";
import { generateCsprngPrefixedId } from "./crypto-random";
import { verifyCsrfForCookieRequest } from "./csrf";

export const VALID_ROLES = ["customer", "staff", "admin"] as const;
export type RoleName = (typeof VALID_ROLES)[number];

export type Permission =
  | "profile:read:own"
  | "profile:update:own"
  | "orders:read:own"
  | "quotes:create"
  | "orders:read:tenant"
  | "quotes:read:tenant"
  | "users:read:tenant"
  | "users:role:assign"
  | "admin:audit:read";

/** Authoritative server-side role-to-permissions matrix. Never derived from client input. */
export const ROLE_PERMISSIONS: Readonly<Record<RoleName, readonly Permission[]>> = {
  customer: [
    "profile:read:own",
    "profile:update:own",
    "orders:read:own",
    "quotes:create",
  ],
  staff: [
    "profile:read:own",
    "profile:update:own",
    "orders:read:own",
    "quotes:create",
    "orders:read:tenant",
    "quotes:read:tenant",
  ],
  admin: [
    "profile:read:own",
    "profile:update:own",
    "orders:read:own",
    "quotes:create",
    "orders:read:tenant",
    "quotes:read:tenant",
    "users:read:tenant",
    "users:role:assign",
    "admin:audit:read",
  ],
};

export function isRoleName(value: string): value is RoleName {
  return (VALID_ROLES as readonly string[]).includes(value);
}

export function getPermissionsForRole(role: string): readonly Permission[] {
  if (!isRoleName(role)) return [];
  return ROLE_PERMISSIONS[role];
}

export function hasPermission(
  principal: Pick<AdminTokenPayload, "role"> | null | undefined,
  permission: Permission
): boolean {
  if (!principal) return false;
  return getPermissionsForRole(principal.role).includes(permission);
}

export interface UserAccountRecord {
  id: string;
  ownerId: string;
  tenantId: string;
  email: string;
  name: string;
  phone: string;
  company: string;
  shippingState: string;
  role: RoleName;
  permissions: readonly Permission[];
  status: "active" | "suspended";
  emailVerified?: boolean;
  twoFactorEnabled?: boolean;
  passwordHash: string;
  createdAtIso: string;
  updatedAtIso: string;
}

export type PublicUserView = Omit<UserAccountRecord, "passwordHash">;

export interface UserStore {
  getUserById(userId: string): Promise<UserAccountRecord | null>;
  getUserByEmail(tenantId: string, email: string): Promise<UserAccountRecord | null>;
  createUser(user: UserAccountRecord): Promise<void>;
  saveUser(user: UserAccountRecord): Promise<void>;
}

export class InMemoryUserStore implements UserStore {
  private byId = new Map<string, UserAccountRecord>();
  private emailIndex = new Map<string, string>();
  private lock: Promise<unknown> = Promise.resolve();

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  async getUserById(userId: string): Promise<UserAccountRecord | null> {
    const found = this.byId.get(userId);
    return found ? { ...found, permissions: [...found.permissions] } : null;
  }

  async getUserByEmail(
    tenantId: string,
    email: string
  ): Promise<UserAccountRecord | null> {
    const id = this.emailIndex.get(`${tenantId}:${email.toLowerCase()}`);
    if (!id) return null;
    return this.getUserById(id);
  }

  async createUser(user: UserAccountRecord): Promise<void> {
    return this.withLock(async () => {
      const emailKey = `${user.tenantId}:${user.email.toLowerCase()}`;
      if (this.emailIndex.has(emailKey) || this.byId.has(user.id)) {
        throw new Error("DUPLICATE_USER");
      }
      this.emailIndex.set(emailKey, user.id);
      this.byId.set(user.id, { ...user, permissions: [...user.permissions] });
    });
  }

  async saveUser(user: UserAccountRecord): Promise<void> {
    return this.withLock(async () => {
      this.byId.set(user.id, { ...user, permissions: [...user.permissions] });
    });
  }

  clear(): void {
    this.byId.clear();
    this.emailIndex.clear();
  }
}

export const defaultUserStore = new InMemoryUserStore();

const PRIVILEGED_USER_FIELDS = new Set([
  "id",
  "userid",
  "ownerid",
  "tenantid",
  "role",
  "roles",
  "permissions",
  "isadmin",
  "admin",
  "status",
  "verified",
  "emailverified",
  "passwordhash",
  "loyaltypoints",
  "createdat",
  "createdatiso",
]);

function findPrivilegedFields(obj: Record<string, unknown>): string[] {
  const hits: string[] = [];
  for (const key of Object.keys(obj)) {
    if (PRIVILEGED_USER_FIELDS.has(key.trim().toLowerCase())) {
      hits.push(key);
    }
  }
  return hits;
}

function toPublicUserView(user: UserAccountRecord): PublicUserView {
  const { passwordHash: _omitted, ...safe } = user;
  void _omitted;
  return { ...safe, permissions: [...safe.permissions] };
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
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
      salt,
      iterations: 100_000,
    },
    baseKey,
    256
  );
  return `pbkdf2_sha256$100000$${toHex(salt)}$${toHex(new Uint8Array(bits))}`;
}

const registerSchema = z
  .object({
    email: z.string().trim().email("A valid email is required.").max(254),
    password: z
      .string()
      .min(10, "Password must be at least 10 characters.")
      .max(128),
    name: z.string().trim().min(1, "Name is required.").max(120),
    phone: z.string().trim().max(40).optional().default(""),
    company: z.string().trim().max(120).optional().default(""),
  })
  .strict();

const profilePatchSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    phone: z.string().trim().max(40).optional(),
    company: z.string().trim().max(120).optional(),
    shippingState: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{2}$/, "Use a 2-letter US state code.")
      .optional(),
  })
  .strict();

const roleAssignSchema = z
  .object({
    role: z.enum(VALID_ROLES),
  })
  .strict();

function userJsonResponse(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders?: Record<string, string>
): Response {
  const res = new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...(extraHeaders ?? {}),
    },
  });
  return applySecurityHeaders(res);
}

/**
 * Self-registration endpoint (`POST /api/auth/register`).
 * Always assigns `role: "customer"` and `ROLE_PERMISSIONS.customer` server-side;
 * strictly rejects any client-supplied role/permission/admin overrides (403).
 */
export async function handleRegisterPost(
  request: Request,
  options: {
    store?: UserStore;
    tenantId?: string;
    allowedDomains?: readonly string[];
  } = {}
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return userJsonResponse(
      { success: false, error: "Method not allowed." },
      405,
      { Allow: "POST" }
    );
  }

  const allowedDomains = options.allowedDomains ?? [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ];
  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return userJsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  const clientIp = extractClientIp(request.headers);
  const rate = checkRateLimit(`register:${clientIp}`, 10, 60_000);
  if (!rate.allowed) {
    return userJsonResponse(
      { success: false, error: "Too many registration attempts." },
      429,
      { "Retry-After": String(rate.retryAfterSeconds) }
    );
  }

  const rawBody = await request.json().catch(() => null);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return userJsonResponse(
      { success: false, error: "Invalid JSON payload." },
      400
    );
  }

  const privilegedHits = findPrivilegedFields(rawBody as Record<string, unknown>);
  if (privilegedHits.length > 0) {
    return userJsonResponse(
      {
        success: false,
        error: `Unauthorized privileged field(s): ${privilegedHits.join(", ")}.`,
      },
      403
    );
  }

  if (findUnsafeQueryKeys(rawBody).length > 0) {
    return userJsonResponse(
      { success: false, error: "Payload contains disallowed operator or prototype keys." },
      400
    );
  }

  const parsed = registerSchema.safeParse(rawBody);
  if (!parsed.success) {
    return userJsonResponse(
      {
        success: false,
        error: parsed.error.issues[0]?.message || "Invalid registration input.",
      },
      400
    );
  }

  const tenantId = options.tenantId || "powerdigitizing";
  const store = options.store ?? defaultUserStore;
  const normalizedEmail = parsed.data.email.toLowerCase();

  const existing = await store.getUserByEmail(tenantId, normalizedEmail);
  if (existing) {
    return userJsonResponse(
      { success: false, error: "An account with this email already exists." },
      409
    );
  }

  const nowIso = new Date().toISOString();
  const id = generateCsprngPrefixedId("usr", 16);
  const passwordHash = await hashPassword(parsed.data.password);

  // Role and permissions are ALWAYS assigned exclusively on the server
  const newUser: UserAccountRecord = {
    id,
    ownerId: id,
    tenantId,
    email: normalizedEmail,
    name: parsed.data.name,
    phone: parsed.data.phone,
    company: parsed.data.company,
    shippingState: "DE",
    role: "customer",
    permissions: [...ROLE_PERMISSIONS.customer],
    status: "active",
    passwordHash,
    createdAtIso: nowIso,
    updatedAtIso: nowIso,
  };

  try {
    await store.createUser(newUser);
  } catch {
    return userJsonResponse(
      { success: false, error: "An account with this email already exists." },
      409
    );
  }

  return userJsonResponse(
    {
      success: true,
      user: toPublicUserView(newUser),
    },
    201
  );
}

/**
 * Authenticated user profile endpoint (`GET` / `PATCH /api/account/profile`).
 * Enforces object ownership and strictly blocks modification of privileged fields.
 */
export async function handleProfileRequest(
  request: Request,
  options: {
    store?: UserStore;
    allowedDomains?: readonly string[];
  } = {}
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "PATCH") {
    return userJsonResponse(
      { success: false, error: "Method not allowed." },
      405,
      { Allow: "GET, PATCH" }
    );
  }

  const allowedDomains = options.allowedDomains ?? [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ];
  if (method === "PATCH" && !isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return userJsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  if (method === "PATCH") {
    const csrfCheck = await verifyCsrfForCookieRequest(request);
    if (!csrfCheck.ok) {
      return userJsonResponse(
        { success: false, error: csrfCheck.error },
        csrfCheck.status
      );
    }
  }

  const auth = await authenticateSessionRequest(request.headers);
  if (!auth.authenticated || !auth.authorized) {
    return userJsonResponse(
      { success: false, error: auth.reason },
      auth.status
    );
  }

  const requiredPerm: Permission =
    method === "GET" ? "profile:read:own" : "profile:update:own";
  if (!hasPermission(auth.principal, requiredPerm)) {
    return userJsonResponse(
      { success: false, error: "Insufficient role permissions." },
      403
    );
  }

  const store = options.store ?? defaultUserStore;
  const parsedQuery = parseStrictQueryParams(request.url, {
    userId: z.string().trim().min(1).max(64).optional(),
  });
  if (!parsedQuery.ok) {
    return userJsonResponse({ success: false, error: parsedQuery.error }, parsedQuery.status);
  }
  const requestedUserId = parsedQuery.data.userId ?? auth.principal.sub;
  const userIdCheck = validateResourceId(requestedUserId, "userId");
  if (!userIdCheck.valid) {
    return userJsonResponse(
      { success: false, error: userIdCheck.reason },
      400
    );
  }

  const targetUser = await store.getUserById(userIdCheck.value);
  if (!targetUser) {
    return userJsonResponse(
      { success: false, error: "User profile not found." },
      404
    );
  }

  const objAuth = authorizeObjectAccess(
    auth.principal,
    targetUser,
    method === "GET" ? "read" : "update"
  );
  if (!objAuth.allowed) {
    return userJsonResponse(
      { success: false, error: objAuth.reason },
      objAuth.status
    );
  }

  if (method === "GET") {
    return userJsonResponse({
      success: true,
      user: toPublicUserView(targetUser),
    });
  }

  const rawBody = await request.json().catch(() => null);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return userJsonResponse(
      { success: false, error: "Invalid JSON payload." },
      400
    );
  }

  const privilegedHits = findPrivilegedFields(rawBody as Record<string, unknown>);
  if ("email" in rawBody) {
    privilegedHits.push("email");
  }
  if (privilegedHits.length > 0) {
    return userJsonResponse(
      {
        success: false,
        error: `Forbidden modification of privileged field(s): ${privilegedHits.join(", ")}.`,
      },
      403
    );
  }

  if (findUnsafeQueryKeys(rawBody).length > 0) {
    return userJsonResponse(
      { success: false, error: "Payload contains disallowed operator or prototype keys." },
      400
    );
  }

  const parsed = profilePatchSchema.safeParse(rawBody);
  if (!parsed.success) {
    return userJsonResponse(
      {
        success: false,
        error: parsed.error.issues[0]?.message || "Invalid profile update.",
      },
      400
    );
  }

  const updated: UserAccountRecord = {
    ...targetUser,
    name: parsed.data.name ?? targetUser.name,
    phone: parsed.data.phone ?? targetUser.phone,
    company: parsed.data.company ?? targetUser.company,
    shippingState: parsed.data.shippingState ?? targetUser.shippingState,
    updatedAtIso: new Date().toISOString(),
  };

  await store.saveUser(updated);
  return userJsonResponse({
    success: true,
    user: toPublicUserView(updated),
  });
}

/**
 * Administrative role management endpoint (`PATCH /api/admin/users/[userId]/role`).
 * Requires verified admin auth + `users:role:assign` permission + tenant isolation,
 * derives permissions exclusively from ROLE_PERMISSIONS, and prevents self-demotion.
 */
export async function handleAdminRoleAssignPatch(
  request: Request,
  targetUserId: string,
  options: {
    store?: UserStore;
    allowedDomains?: readonly string[];
  } = {}
): Promise<Response> {
  if (request.method.toUpperCase() !== "PATCH") {
    return userJsonResponse(
      { success: false, error: "Method not allowed." },
      405,
      { Allow: "PATCH" }
    );
  }

  const allowedDomains = options.allowedDomains ?? [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ];
  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return userJsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  const csrfCheck = await verifyCsrfForCookieRequest(request);
  if (!csrfCheck.ok) {
    return userJsonResponse(
      { success: false, error: csrfCheck.error },
      csrfCheck.status
    );
  }

  const auth = await authenticateAdminRequest(request.headers);
  if (!auth.authenticated || !auth.authorized) {
    return userJsonResponse(
      { success: false, error: auth.reason },
      auth.status
    );
  }

  if (!hasPermission(auth.principal, "users:role:assign")) {
    return userJsonResponse(
      { success: false, error: "Missing users:role:assign permission." },
      403
    );
  }

  const idCheck = validateResourceId(targetUserId, "userId");
  if (!idCheck.valid) {
    return userJsonResponse(
      { success: false, error: idCheck.reason },
      400
    );
  }

  const rawBody = await request.json().catch(() => null);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return userJsonResponse(
      { success: false, error: "Invalid JSON payload." },
      400
    );
  }

  if ("permissions" in rawBody || "tenantId" in rawBody || "isAdmin" in rawBody) {
    return userJsonResponse(
      {
        success: false,
        error: "Permissions and tenantId cannot be set directly by callers.",
      },
      403
    );
  }

  if (findUnsafeQueryKeys(rawBody).length > 0) {
    return userJsonResponse(
      { success: false, error: "Payload contains disallowed operator or prototype keys." },
      400
    );
  }

  const parsed = roleAssignSchema.safeParse(rawBody);
  if (!parsed.success) {
    return userJsonResponse(
      {
        success: false,
        error: parsed.error.issues[0]?.message || "Invalid role value.",
      },
      400
    );
  }

  const store = options.store ?? defaultUserStore;
  const targetUser = await store.getUserById(idCheck.value);
  if (!targetUser) {
    return userJsonResponse(
      { success: false, error: "Target user not found." },
      404
    );
  }

  // Enforce cross-tenant isolation even for tenant-scoped admins
  const objAuth = authorizeObjectAccess(auth.principal, targetUser, "update");
  if (!objAuth.allowed) {
    return userJsonResponse(
      { success: false, error: objAuth.reason },
      objAuth.status
    );
  }

  if (targetUser.id === auth.principal.sub && parsed.data.role !== "admin") {
    return userJsonResponse(
      { success: false, error: "Admins cannot demote their own active role." },
      409
    );
  }

  const updated: UserAccountRecord = {
    ...targetUser,
    role: parsed.data.role,
    permissions: [...ROLE_PERMISSIONS[parsed.data.role]],
    updatedAtIso: new Date().toISOString(),
  };

  await store.saveUser(updated);
  return userJsonResponse({
    success: true,
    user: toPublicUserView(updated),
  });
}
