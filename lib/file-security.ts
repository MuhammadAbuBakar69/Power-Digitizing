import {
  applySecurityHeaders,
  authenticateSessionRequest,
  authorizeObjectAccess,
  extractClientIp,
  isTrustedRequestOrigin,
  validateResourceId,
} from "./access-control";
import {
  MAX_UPLOAD_BODY_BYTES,
  checkDistributedRateLimit,
  readBoundedFormData,
  uploadConcurrencyLimiter,
} from "./request-guards";
import { generateCsprngPrefixedId } from "./crypto-random";
import { verifyCsrfForCookieRequest } from "./csrf";

export const MAX_ARTWORK_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
export const ALLOWED_ARTWORK_EXTENSIONS = new Set([
  "pdf",
  "ai",
  "eps",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "webp",
]);

const DANGEROUS_INTERMEDIATE_EXTENSIONS = new Set([
  "exe",
  "dll",
  "bat",
  "cmd",
  "com",
  "msi",
  "ps1",
  "sh",
  "bash",
  "php",
  "phtml",
  "jsp",
  "asp",
  "aspx",
  "cgi",
  "pl",
  "py",
  "rb",
  "js",
  "mjs",
  "cjs",
  "vbs",
  "hta",
  "html",
  "htm",
  "xhtml",
  "jar",
  "scr",
]);

export const CANONICAL_MIME_BY_EXT: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  ai: "application/postscript",
  eps: "application/postscript",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

const EICAR_SIGNATURE =
  "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

export type MalwareScannerFn = (params: {
  bytes: Uint8Array;
  extension: string;
  safeFilename: string;
}) => Promise<{ clean: true } | { clean: false; threat: string }>;

export interface ValidatedUpload {
  safeFilename: string;
  extension: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  bytes: Uint8Array;
}

export interface StoredFileRecord {
  id: string;
  ownerId: string;
  tenantId: string;
  storageKey: string;
  safeFilename: string;
  extension: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  bytes: Uint8Array;
  scanStatus: "clean";
  uploadedAtIso: string;
}

export interface IsolatedFileStore {
  saveFile(record: StoredFileRecord): Promise<void>;
  getFile(fileId: string): Promise<StoredFileRecord | null>;
}

/**
 * Isolated non-executable upload store keyed by opaque UUIDs (never stored in public/ webroot).
 * Replace with a private GCS/S3/Firebase Storage bucket adapter in multi-instance production.
 */
export class InMemoryIsolatedFileStore implements IsolatedFileStore {
  private files = new Map<string, StoredFileRecord>();

  async saveFile(record: StoredFileRecord): Promise<void> {
    this.files.set(record.id, {
      ...record,
      bytes: new Uint8Array(record.bytes),
    });
  }

  async getFile(fileId: string): Promise<StoredFileRecord | null> {
    const found = this.files.get(fileId);
    return found
      ? { ...found, bytes: new Uint8Array(found.bytes) }
      : null;
  }

  clear(): void {
    this.files.clear();
  }
}

export const defaultIsolatedFileStore = new InMemoryIsolatedFileStore();

/**
 * Validate and sanitize a client-supplied filename:
 * - rejects path traversal, null bytes, control chars, dotfiles, and missing extensions
 * - rejects double-extension disguises like `payload.exe.png` or `shell.php.jpg`
 * - normalizes to safe ASCII `[a-zA-Z0-9._-]`
 */
export function validateAndSanitizeFilename(
  rawFilename: string
):
  | { ok: true; safeFilename: string; extension: string }
  | { ok: false; error: string } {
  if (!rawFilename || rawFilename.includes("\0")) {
    return { ok: false, error: "Invalid filename." };
  }

  // Reject path separators / traversal attempts outright
  if (
    rawFilename.includes("/") ||
    rawFilename.includes("\\") ||
    rawFilename.includes("..")
  ) {
    return {
      ok: false,
      error: "Filename cannot contain path segments or traversal sequences.",
    };
  }

  const trimmed = rawFilename.replace(/[\u0000-\u001F\u007F]/g, "").trim();
  if (!trimmed || trimmed.startsWith(".") || trimmed.length > 180) {
    return { ok: false, error: "Invalid filename format or length." };
  }

  const parts = trimmed.split(".");
  if (parts.length < 2) {
    return { ok: false, error: "File must include an allowed extension." };
  }

  const ext = parts[parts.length - 1].toLowerCase();
  if (!ALLOWED_ARTWORK_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      error:
        "Unsupported file type. Allowed formats: PDF, AI, EPS, SVG, PNG, JPG, WEBP.",
    };
  }

  for (let i = 1; i < parts.length - 1; i += 1) {
    if (DANGEROUS_INTERMEDIATE_EXTENSIONS.has(parts[i].toLowerCase())) {
      return {
        ok: false,
        error: "Disallowed double-extension executable or script filename.",
      };
    }
  }

  const stem = parts
    .slice(0, -1)
    .join("_")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");

  if (!stem) {
    return { ok: false, error: "Filename must contain alphanumeric characters." };
  }

  const safeStem = stem.slice(0, 100);
  return {
    ok: true,
    safeFilename: `${safeStem}.${ext}`,
    extension: ext,
  };
}

function startsWithBytes(bytes: Uint8Array, prefix: number[], offset = 0): boolean {
  if (bytes.length < offset + prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
  const slice = bytes.subarray(start, Math.min(bytes.length, end));
  return new TextDecoder("latin1").decode(slice);
}

/** Verify actual binary magic bytes match the declared file extension. */
export function verifyFileMagicBytes(
  extension: string,
  bytes: Uint8Array
): boolean {
  switch (extension) {
    case "png":
      return startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "jpg":
    case "jpeg":
      return startsWithBytes(bytes, [0xff, 0xd8, 0xff]);
    case "webp":
      return (
        asciiSlice(bytes, 0, 4) === "RIFF" && asciiSlice(bytes, 8, 12) === "WEBP"
      );
    case "pdf": {
      const head = asciiSlice(bytes, 0, 1024);
      return head.includes("%PDF-");
    }
    case "ai": {
      const head = asciiSlice(bytes, 0, 1024);
      return head.includes("%PDF-") || head.startsWith("%!PS-Adobe-");
    }
    case "eps": {
      const head = asciiSlice(bytes, 0, 64);
      return (
        head.startsWith("%!PS-Adobe-") ||
        startsWithBytes(bytes, [0xc5, 0xd0, 0xd3, 0xc6])
      );
    }
    case "svg": {
      // Reject binary executable/archive headers first
      if (
        startsWithBytes(bytes, [0x4d, 0x5a]) ||
        startsWithBytes(bytes, [0x7f, 0x45, 0x4c, 0x46]) ||
        startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04])
      ) {
        return false;
      }
      const text = new TextDecoder("utf-8", { fatal: false }).decode(
        bytes.subarray(0, 4096)
      );
      return /<svg[\s>]/i.test(text);
    }
    default:
      return false;
  }
}

/**
 * Scan buffer for executable headers, EICAR test signatures, PDF JavaScript/Launch
 * actions, SVG XSS/script payloads, and raster image polyglots.
 */
export function scanBufferForMalwareAndActiveContent(
  extension: string,
  bytes: Uint8Array
): { clean: true } | { clean: false; reason: string } {
  // 1. Block native executable magic headers (PE/MZ, ELF, Mach-O, shell shebang)
  if (
    startsWithBytes(bytes, [0x4d, 0x5a]) || // MZ (Windows PE)
    startsWithBytes(bytes, [0x7f, 0x45, 0x4c, 0x46]) || // ELF
    startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xce]) || // Mach-O 32
    startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xcf]) || // Mach-O 64
    startsWithBytes(bytes, [0xca, 0xfe, 0xba, 0xbe]) || // Mach-O Universal / Java class
    asciiSlice(bytes, 0, 2) === "#!"
  ) {
    return { clean: false, reason: "Executable binary content is not permitted." };
  }

  const textLatin = new TextDecoder("latin1").decode(bytes);
  if (textLatin.includes(EICAR_SIGNATURE)) {
    return { clean: false, reason: "Malware signature detected (EICAR)." };
  }

  if (extension === "pdf" || extension === "ai") {
    if (
      /\/(?:JavaScript|JS|Launch|OpenAction|AA|RichMedia|EmbeddedFile)\b/.test(
        textLatin
      )
    ) {
      return {
        clean: false,
        reason: "PDF/AI files with embedded JavaScript or active launch actions are blocked.",
      };
    }
  }

  if (extension === "svg") {
    const svgText = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (
      /<\s*(script|foreignObject|iframe|object|embed)\b|\bon\w+\s*=|javascript:|data:text\/html/i.test(
        svgText
      )
    ) {
      return {
        clean: false,
        reason: "SVG files containing scripts, event handlers, or active content are blocked.",
      };
    }
  }

  if (extension === "png" || extension === "jpg" || extension === "jpeg" || extension === "webp") {
    if (/<\s*script\b|<!DOCTYPE\s+html/i.test(textLatin)) {
      return {
        clean: false,
        reason: "Image file contains suspicious embedded HTML/script payload.",
      };
    }
  }

  return { clean: true };
}

async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Full server-side upload validation pipeline:
 * 1) Filename & double-extension check
 * 2) Actual byte size verification (non-empty, <= maxBytes)
 * 3) Binary magic-byte signature verification
 * 4) Built-in active-content & malware scan + optional external AV hook
 */
export async function validateUploadedFile(
  file: File,
  options: {
    maxBytes?: number;
    externalScanner?: MalwareScannerFn;
  } = {}
): Promise<
  | { ok: true; file: ValidatedUpload }
  | { ok: false; status: 400 | 422; error: string }
> {
  const nameCheck = validateAndSanitizeFilename(file.name);
  if (!nameCheck.ok) {
    return { ok: false, status: 400, error: nameCheck.error };
  }

  const maxBytes = options.maxBytes ?? MAX_ARTWORK_UPLOAD_BYTES;
  const bytes = new Uint8Array(await file.arrayBuffer());

  if (bytes.byteLength === 0) {
    return { ok: false, status: 400, error: "Uploaded file is empty." };
  }

  if (bytes.byteLength > maxBytes) {
    return {
      ok: false,
      status: 400,
      error: `Attachment exceeds the ${Math.round(maxBytes / (1024 * 1024))}MB maximum upload limit.`,
    };
  }

  if (!verifyFileMagicBytes(nameCheck.extension, bytes)) {
    return {
      ok: false,
      status: 400,
      error: `File content signature does not match declared .${nameCheck.extension} format.`,
    };
  }

  const scan = scanBufferForMalwareAndActiveContent(nameCheck.extension, bytes);
  if (!scan.clean) {
    return { ok: false, status: 422, error: scan.reason };
  }

  if (options.externalScanner) {
    const extScan = await options.externalScanner({
      bytes,
      extension: nameCheck.extension,
      safeFilename: nameCheck.safeFilename,
    });
    if (!extScan.clean) {
      return {
        ok: false,
        status: 422,
        error: `Malware scan rejected file: ${extScan.threat}.`,
      };
    }
  }

  const sha256 = await computeSha256Hex(bytes);
  const mimeType =
    CANONICAL_MIME_BY_EXT[nameCheck.extension] ?? "application/octet-stream";

  return {
    ok: true,
    file: {
      safeFilename: nameCheck.safeFilename,
      extension: nameCheck.extension,
      mimeType,
      sizeBytes: bytes.byteLength,
      sha256,
      bytes,
    },
  };
}

function fileJsonResponse(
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
  return applySecurityHeaders(res, { isApi: true });
}

/**
 * Authenticated file upload endpoint (`POST /api/files/upload`).
 * Stores validated files in isolated non-executable storage keyed by UUID.
 */
export async function handleFileUploadPost(
  request: Request,
  options: {
    store?: IsolatedFileStore;
    externalScanner?: MalwareScannerFn;
    allowedDomains?: readonly string[];
  } = {}
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return fileJsonResponse({ success: false, error: "Method not allowed." }, 405, {
      Allow: "POST",
    });
  }

  const allowedDomains = options.allowedDomains ?? [
    "powerdigitizing.com",
    "*.powerdigitizing.com",
  ];
  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return fileJsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  const csrfCheck = await verifyCsrfForCookieRequest(request);
  if (!csrfCheck.ok) {
    return fileJsonResponse({ success: false, error: csrfCheck.error }, csrfCheck.status);
  }

  const clientIp = extractClientIp(request.headers);
  const rate = await checkDistributedRateLimit(`upload:${clientIp}`, 15, 60_000);
  if (!rate.allowed) {
    return fileJsonResponse(
      { success: false, error: "Too many upload requests." },
      429,
      { "Retry-After": String(rate.retryAfterSeconds) }
    );
  }

  const auth = await authenticateSessionRequest(request.headers);
  if (!auth.authenticated || !auth.authorized) {
    return fileJsonResponse(
      { success: false, error: auth.reason },
      auth.status
    );
  }

  const releaseSlot = uploadConcurrencyLimiter.tryAcquire();
  if (!releaseSlot) {
    return fileJsonResponse(
      { success: false, error: "Upload workers are busy. Please retry shortly." },
      503,
      { "Retry-After": "2" }
    );
  }

  try {
    const formRead = await readBoundedFormData(request, MAX_UPLOAD_BODY_BYTES);
    if (!formRead.ok) {
      return fileJsonResponse(
        { success: false, error: formRead.error },
        formRead.status
      );
    }
    const formData = formRead.formData;

  const rawFile = formData.get("file");
  if (!rawFile || typeof rawFile !== "object" || !("arrayBuffer" in rawFile)) {
    return fileJsonResponse(
      { success: false, error: "Missing file field." },
      400
    );
  }

  const validated = await validateUploadedFile(rawFile as File, {
    externalScanner: options.externalScanner,
  });
  if (!validated.ok) {
    return fileJsonResponse(
      { success: false, error: validated.error },
      validated.status
    );
  }

  const fileId = generateCsprngPrefixedId("fil", 16);
  const tenantId = auth.principal.tenantId ?? "powerdigitizing";
  // Isolated non-executable storage path outside any webroot
  const storageKey = `isolated-uploads/${tenantId}/${fileId}.${validated.file.extension}`;

  const record: StoredFileRecord = {
    id: fileId,
    ownerId: auth.principal.sub,
    tenantId,
    storageKey,
    safeFilename: validated.file.safeFilename,
    extension: validated.file.extension,
    mimeType: validated.file.mimeType,
    sizeBytes: validated.file.sizeBytes,
    sha256: validated.file.sha256,
    bytes: validated.file.bytes,
    scanStatus: "clean",
    uploadedAtIso: new Date().toISOString(),
  };

  const store = options.store ?? defaultIsolatedFileStore;
  await store.saveFile(record);

  return fileJsonResponse(
    {
      success: true,
      file: {
        id: record.id,
        filename: record.safeFilename,
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
        sha256: record.sha256,
        scanStatus: record.scanStatus,
      },
    },
    201
  );
  } finally {
    releaseSlot();
  }
}

/**
 * Authenticated, object-scoped file download endpoint (`GET /api/files/[fileId]`).
 * Serves downloads with strict non-executable attachment headers (`nosniff`,
 * `Content-Disposition: attachment`, `Content-Security-Policy: sandbox`).
 */
export async function handleFileDownloadGet(
  request: Request,
  fileId: string,
  options: { store?: IsolatedFileStore } = {}
): Promise<Response> {
  if (request.method.toUpperCase() !== "GET") {
    return fileJsonResponse({ success: false, error: "Method not allowed." }, 405, {
      Allow: "GET",
    });
  }

  const auth = await authenticateSessionRequest(request.headers);
  if (!auth.authenticated || !auth.authorized) {
    return fileJsonResponse(
      { success: false, error: auth.reason },
      auth.status
    );
  }

  const idCheck = validateResourceId(fileId, "fileId");
  if (!idCheck.valid) {
    return fileJsonResponse({ success: false, error: idCheck.reason }, 400);
  }

  const store = options.store ?? defaultIsolatedFileStore;
  const record = await store.getFile(idCheck.value);
  if (!record) {
    return fileJsonResponse({ success: false, error: "File not found." }, 404);
  }

  const objAuth = authorizeObjectAccess(auth.principal, record, "read");
  if (!objAuth.allowed) {
    return fileJsonResponse(
      { success: false, error: objAuth.reason },
      objAuth.status
    );
  }

  const bodyBytes = record.bytes.buffer.slice(
    record.bytes.byteOffset,
    record.bytes.byteOffset + record.bytes.byteLength
  ) as ArrayBuffer;

  const res = new Response(bodyBytes, {
    status: 200,
    headers: {
      "Content-Type": record.mimeType,
      "Content-Length": String(record.sizeBytes),
      "Content-Disposition": `attachment; filename="${record.safeFilename}"`,
      "Content-Security-Policy":
        "sandbox; default-src 'none'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "X-Download-Options": "noopen",
      "X-Frame-Options": "DENY",
      "Cache-Control": "private, no-store",
    },
  });
  return res;
}
