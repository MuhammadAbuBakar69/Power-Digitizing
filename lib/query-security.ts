import { z } from "zod";
import {
  authorizeObjectAccess,
  validateResourceId,
  type AdminTokenPayload,
  type OwnedResource,
} from "./access-control";

/** Object prototype keys that must never resolve through user-controlled property access. */
export const FORBIDDEN_OBJECT_KEYS = new Set<string>([
  "__proto__",
  "constructor",
  "prototype",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "toString",
  "valueOf",
]);

export const SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/;
export const MAX_QUERY_LIMIT = 50;
export const MAX_QUERY_OFFSET = 1000;
export const MAX_SEARCH_QUERY_LENGTH = 80;

const SQL_NOSQL_INJECTION_PATTERNS: readonly RegExp[] = [
  /\0/,
  /--/,
  /\/\*/,
  /\*\//,
  /;/,
  /['"]\s*(?:OR|AND)\s+['"]?\w+['"]?\s*=/i,
  /\b(?:UNION\s+ALL\s+SELECT|UNION\s+SELECT|DROP\s+TABLE|ALTER\s+TABLE|INSERT\s+INTO|DELETE\s+FROM)\b/i,
  /\$\b(?:where|ne|gt|gte|lt|lte|in|nin|regex|expr|or|and|nor|not|exists)\b/i,
];

/**
 * Own-property dictionary lookup immune to prototype-chain pollution/indexing
 * (e.g., `constructor`, `toString`, `__proto__`).
 */
export function safeRecordLookup<T>(
  record: Readonly<Record<string, T>>,
  key: string | null | undefined
): T | undefined {
  if (typeof key !== "string" || !key || FORBIDDEN_OBJECT_KEYS.has(key)) {
    return undefined;
  }
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Validate route/catalog slug values against strict lowercase kebab-case syntax. */
export function validateSlug(
  raw: string | null | undefined
): { valid: true; value: string } | { valid: false; reason: string } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || FORBIDDEN_OBJECT_KEYS.has(trimmed) || !SLUG_REGEX.test(trimmed)) {
    return { valid: false, reason: "Invalid slug parameter." };
  }
  return { valid: true, value: trimmed };
}

/**
 * Recursively inspect a parsed JSON payload for NoSQL operator keys (`$...`),
 * dotted field-path injections, null bytes, and prototype-pollution keys.
 */
export function findUnsafeQueryKeys(
  value: unknown,
  maxDepth = 10
): string[] {
  const unsafe: string[] = [];

  function visit(node: unknown, depth: number, pathPrefix: string): void {
    if (depth > maxDepth) {
      unsafe.push(pathPrefix || "payload");
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        visit(node[i], depth + 1, `${pathPrefix}[${i}]`);
      }
      return;
    }
    if (node && typeof node === "object") {
      const obj = node as Record<string, unknown>;
      for (const key of Object.getOwnPropertyNames(obj)) {
        if (
          FORBIDDEN_OBJECT_KEYS.has(key) ||
          key.startsWith("$") ||
          key.includes(".") ||
          key.includes("\0")
        ) {
          unsafe.push(pathPrefix ? `${pathPrefix}.${key}` : key);
        }
        visit(obj[key], depth + 1, pathPrefix ? `${pathPrefix}.${key}` : key);
      }
    }
  }

  visit(value, 0, "");
  return unsafe;
}

/** Detect common SQL/NoSQL injection operators or statement delimiters in structured inputs. */
export function hasSqlOrNoSqlInjectionSyntax(value: string): boolean {
  return SQL_NOSQL_INJECTION_PATTERNS.some((re) => re.test(value));
}

/** Strict Zod string refinement blocking SQL/NoSQL operator characters in query filters. */
export const safeFilterTokenSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_SEARCH_QUERY_LENGTH)
  .refine((val) => !hasSqlOrNoSqlInjectionSyntax(val), {
    message: "Query parameter contains disallowed filter syntax.",
  });

export type StrictQueryParseResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: 400; error: string };

/**
 * Strictly parse URL query parameters with:
 * 1) Explicit parameter key allowlist (rejects unknown params)
 * 2) Duplicate parameter rejection (blocks HTTP Parameter Pollution)
 * 3) Injection syntax and `.strict()` Zod schema validation
 */
export function parseStrictQueryParams<T extends z.ZodRawShape>(
  urlInput: string | URL,
  shape: T
): StrictQueryParseResult<z.infer<z.ZodObject<T, "strict">>> {
  let url: URL;
  try {
    url = typeof urlInput === "string" ? new URL(urlInput) : urlInput;
  } catch {
    return { ok: false, status: 400, error: "Invalid request URL." };
  }

  const allowedKeys = new Set(Object.keys(shape));
  const seenKeys = new Set<string>();
  const collected: Record<string, string> = {};

  for (const key of url.searchParams.keys()) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || key.startsWith("$") || !allowedKeys.has(key)) {
      return {
        ok: false,
        status: 400,
        error: `Unsupported query parameter: ${key}.`,
      };
    }
    if (seenKeys.has(key) || url.searchParams.getAll(key).length > 1) {
      return {
        ok: false,
        status: 400,
        error: `Duplicate query parameter is not allowed: ${key}.`,
      };
    }
    seenKeys.add(key);
    const val = url.searchParams.get(key) ?? "";
    if (hasSqlOrNoSqlInjectionSyntax(val)) {
      return {
        ok: false,
        status: 400,
        error: `Disallowed syntax in query parameter: ${key}.`,
      };
    }
    collected[key] = val;
  }

  const schema = z.object(shape).strict();
  const parsed = schema.safeParse(collected);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      error: parsed.error.issues[0]?.message || "Invalid query parameters.",
    };
  }

  return { ok: true, data: parsed.data };
}

/**
 * Normalize a free-text catalog search input safely without ever constructing
 * a `RegExp` from user data (ReDoS-proof).
 */
export function normalizeSearchQuery(
  raw: string | null | undefined,
  maxLength = MAX_SEARCH_QUERY_LENGTH
): string {
  return (raw ?? "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

/**
 * Parameterized, bounded in-memory search & category filter over catalog/blog collections.
 */
export function filterCatalogItems<T>(
  items: readonly T[],
  options: {
    category?: string;
    allowedCategories?: readonly string[];
    searchQuery?: string;
    limit?: number;
    offset?: number;
    getCategory: (item: T) => string;
    getSearchableTexts: (item: T) => readonly string[];
  }
): { items: T[]; totalCount: number; sanitizedQuery: string; appliedCategory: string } {
  const sanitizedQuery = normalizeSearchQuery(options.searchQuery);
  const lowerQuery = sanitizedQuery.toLowerCase();

  let appliedCategory = "All";
  if (options.category && options.category !== "All") {
    if (
      !options.allowedCategories ||
      options.allowedCategories.includes(options.category)
    ) {
      appliedCategory = options.category;
    }
  }

  const matched = items.filter((item) => {
    if (appliedCategory !== "All" && options.getCategory(item) !== appliedCategory) {
      return false;
    }
    if (!lowerQuery) return true;
    return options
      .getSearchableTexts(item)
      .some((text) => text.toLowerCase().includes(lowerQuery));
  });

  const safeOffset = Math.max(
    0,
    Math.min(MAX_QUERY_OFFSET, Math.trunc(options.offset ?? 0))
  );
  const safeLimit =
    options.limit === undefined
      ? matched.length
      : Math.max(1, Math.min(MAX_QUERY_LIMIT, Math.trunc(options.limit)));

  return {
    items: matched.slice(safeOffset, safeOffset + safeLimit),
    totalCount: matched.length,
    sanitizedQuery,
    appliedCategory,
  };
}

export type QueryCollectionName =
  | "orders"
  | "documents"
  | "users"
  | "rewards"
  | "redemptions";

const ALLOWED_QUERY_FIELDS: Readonly<Record<QueryCollectionName, readonly string[]>> = {
  orders: ["tenantId", "ownerId", "paymentStatus", "fulfillmentStatus", "createdAtIso"],
  documents: ["tenantId", "ownerId", "sharedWith", "updatedAtIso"],
  users: ["tenantId", "id", "status", "createdAtIso"],
  rewards: ["tenantId", "ownerId", "redeemed", "createdAtIso"],
  redemptions: ["tenantId", "ownerId", "kind", "createdAtIso"],
};

const ALLOWED_ORDER_BY_FIELDS: Readonly<Record<QueryCollectionName, readonly string[]>> = {
  orders: ["createdAtIso", "expectedTotalCents"],
  documents: ["updatedAtIso", "name"],
  users: ["createdAtIso"],
  rewards: ["createdAtIso"],
  redemptions: ["createdAtIso"],
};

export interface ParameterizedWhereClause {
  field: string;
  op: "==" | "array-contains";
  value: string | boolean;
}

export interface ParameterizedFirestoreQuerySpec {
  collectionPath: QueryCollectionName;
  filters: ParameterizedWhereClause[];
  orderBy: { field: string; direction: "asc" | "desc" };
  limit: number;
}

const firestoreFilterInputSchema = z
  .object({
    collection: z.enum(["orders", "documents", "users", "rewards", "redemptions"]),
    filters: z
      .array(
        z
          .object({
            field: z
              .string()
              .trim()
              .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/, "Invalid filter field name."),
            op: z.enum(["==", "array-contains"]),
            value: z.union([safeFilterTokenSchema, z.boolean()]),
          })
          .strict()
      )
      .max(4)
      .optional()
      .default([]),
    orderByField: z
      .string()
      .trim()
      .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/)
      .optional(),
    orderDirection: z.enum(["asc", "desc"]).optional().default("desc"),
    limit: z.number().int().min(1).max(MAX_QUERY_LIMIT).optional().default(20),
  })
  .strict();

export type ParameterizedQueryBuildResult =
  | { ok: true; query: ParameterizedFirestoreQuerySpec }
  | { ok: false; status: 400 | 403; error: string };

/**
 * Construct a strictly parameterized, least-privilege Firestore query specification.
 * Always binds server-verified `tenantId` (and `ownerId` for non-admin callers)
 * so user input can never alter collection paths, operator syntax, or tenant isolation.
 */
export function buildParameterizedFirestoreQuery(
  principal: AdminTokenPayload,
  rawInput: unknown
): ParameterizedQueryBuildResult {
  if (!principal || !principal.sub) {
    return { ok: false, status: 403, error: "Authenticated principal is required." };
  }

  const unsafeKeys = findUnsafeQueryKeys(rawInput);
  if (unsafeKeys.length > 0) {
    return {
      ok: false,
      status: 400,
      error: "Query payload contains disallowed operator or prototype keys.",
    };
  }

  const parsed = firestoreFilterInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      error: parsed.error.issues[0]?.message || "Invalid query parameters.",
    };
  }

  const { collection, filters, orderByField, orderDirection, limit } = parsed.data;
  const tenantId = principal.tenantId ?? "powerdigitizing";
  const tenantCheck = validateResourceId(tenantId, "tenantId");
  const subCheck = validateResourceId(principal.sub, "userId");
  if (!tenantCheck.valid || !subCheck.valid) {
    return { ok: false, status: 403, error: "Invalid session scope metadata." };
  }

  if (collection === "users" && principal.role !== "admin") {
    return { ok: false, status: 403, error: "Only tenant admins may query users." };
  }

  const allowedFields = ALLOWED_QUERY_FIELDS[collection];
  const allowedOrderFields = ALLOWED_ORDER_BY_FIELDS[collection];

  const resolvedOrderField = orderByField ?? allowedOrderFields[0];
  if (!allowedOrderFields.includes(resolvedOrderField)) {
    return {
      ok: false,
      status: 400,
      error: `Disallowed sort field for ${collection}: ${resolvedOrderField}.`,
    };
  }

  const boundFilters: ParameterizedWhereClause[] = [
    { field: "tenantId", op: "==", value: tenantCheck.value },
  ];

  if (principal.role !== "admin") {
    boundFilters.push({ field: "ownerId", op: "==", value: subCheck.value });
  }

  for (const clause of filters) {
    if (!allowedFields.includes(clause.field)) {
      return {
        ok: false,
        status: 400,
        error: `Disallowed filter field for ${collection}: ${clause.field}.`,
      };
    }
    if (
      clause.field === "tenantId" &&
      String(clause.value) !== tenantCheck.value
    ) {
      return {
        ok: false,
        status: 403,
        error: "Cross-tenant query filter is denied.",
      };
    }
    if (
      (clause.field === "ownerId" || clause.field === "id") &&
      principal.role !== "admin" &&
      String(clause.value) !== subCheck.value
    ) {
      return {
        ok: false,
        status: 403,
        error: "Cross-account query filter is denied.",
      };
    }
    if (clause.field === "tenantId" || (clause.field === "ownerId" && principal.role !== "admin")) {
      continue; // Already bound server-side
    }
    boundFilters.push({
      field: clause.field,
      op: clause.op,
      value: clause.value,
    });
  }

  return {
    ok: true,
    query: {
      collectionPath: collection,
      filters: boundFilters,
      orderBy: { field: resolvedOrderField, direction: orderDirection },
      limit,
    },
  };
}

export interface OrderRecordLike extends OwnedResource {
  currency: string;
  expectedTotalCents: number;
  paymentStatus: string;
  fulfillmentStatus: string;
  verifiedProviderTxId?: string;
  paidAmountCents?: number;
  paidCurrency?: string;
  fulfilledAtIso?: string;
}

export interface SafeOrderView {
  id: string;
  ownerId: string;
  tenantId: string;
  currency: string;
  expectedTotalCents: number;
  paymentStatus: string;
  fulfillmentStatus: string;
  fulfilledAtIso?: string;
}

/**
 * Restricted order projection view preserving owner + tenant isolation and omitting
 * internal provider transaction/audit metadata from general views.
 */
export function projectOrderView(
  principal: AdminTokenPayload,
  order: OrderRecordLike
): SafeOrderView | null {
  const decision = authorizeObjectAccess(principal, order, "read", {
    maskUnauthorizedAsNotFound: true,
  });
  if (!decision.allowed) return null;

  return {
    id: order.id,
    ownerId: order.ownerId,
    tenantId: order.tenantId,
    currency: order.currency,
    expectedTotalCents: order.expectedTotalCents,
    paymentStatus: order.paymentStatus,
    fulfillmentStatus: order.fulfillmentStatus,
    fulfilledAtIso: order.fulfilledAtIso,
  };
}

/**
 * Scoped order query view function returning only records authorized for `principal`
 * with bounded result count (`<= MAX_QUERY_LIMIT`).
 */
export function queryAuthorizedOrdersView(
  principal: AdminTokenPayload,
  orders: readonly OrderRecordLike[],
  options: { paymentStatus?: string; limit?: number } = {}
): SafeOrderView[] {
  const cap = Math.max(
    1,
    Math.min(MAX_QUERY_LIMIT, Math.trunc(options.limit ?? 20))
  );
  const out: SafeOrderView[] = [];
  for (const order of orders) {
    if (options.paymentStatus && order.paymentStatus !== options.paymentStatus) {
      continue;
    }
    const projected = projectOrderView(principal, order);
    if (projected) {
      out.push(projected);
      if (out.length >= cap) break;
    }
  }
  return out;
}

export interface FileRecordLike extends OwnedResource {
  storageKey: string;
  safeFilename: string;
  mimeType: string;
  sizeBytes: number;
  scanStatus: string;
  uploadedAtIso: string;
}

export interface SafeFileMetadataView {
  id: string;
  ownerId: string;
  tenantId: string;
  safeFilename: string;
  mimeType: string;
  sizeBytes: number;
  scanStatus: string;
  uploadedAtIso: string;
}

/**
 * Restricted file view omitting internal `storageKey` paths and enforcing
 * owner + tenant isolation.
 */
export function projectFileMetadataView(
  principal: AdminTokenPayload,
  file: FileRecordLike
): SafeFileMetadataView | null {
  const decision = authorizeObjectAccess(principal, file, "read", {
    maskUnauthorizedAsNotFound: true,
  });
  if (!decision.allowed) return null;

  return {
    id: file.id,
    ownerId: file.ownerId,
    tenantId: file.tenantId,
    safeFilename: file.safeFilename,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
    scanStatus: file.scanStatus,
    uploadedAtIso: file.uploadedAtIso,
  };
}

export function queryAuthorizedFilesView(
  principal: AdminTokenPayload,
  files: readonly FileRecordLike[],
  limit = 20
): SafeFileMetadataView[] {
  const cap = Math.max(1, Math.min(MAX_QUERY_LIMIT, Math.trunc(limit)));
  const out: SafeFileMetadataView[] = [];
  for (const file of files) {
    const projected = projectFileMetadataView(principal, file);
    if (projected) {
      out.push(projected);
      if (out.length >= cap) break;
    }
  }
  return out;
}
