/**
 * Outbound SSRF, internal-network / cloud-metadata blocking, destination allowlisting,
 * and redirect-safe fetch & navigation helpers.
 */

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

const BLOCKED_METADATA_HOSTS = new Set<string>([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "fd00:ec2::254",
]);

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isPrivateIpv4Octets([a, b]: [number, number, number, number]): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Alibaba metadata range
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & AWS/GCP/Azure IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; // 224.0.0.0+ multicast / reserved
  return false;
}

/**
 * Determine whether a hostname or IP literal refers to loopback, link-local,
 * private RFC1918/ULA ranges, or cloud instance metadata endpoints.
 */
export function isPrivateOrMetadataHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;

  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return true;
  }

  if (
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost") ||
    host.endsWith(".localdomain") ||
    host.endsWith(".arpa")
  ) {
    return true;
  }

  const v4 = parseIpv4Octets(host);
  if (v4) {
    return isPrivateIpv4Octets(v4);
  }

  // Reject single-word unqualified internal hostnames (e.g. "redis", "imds")
  // and integer/hex IPv4 obfuscations when not an IPv6 address
  if (!host.includes(":") && (!host.includes(".") || /^(?:0x[0-9a-f]+|\d+)$/i.test(host))) {
    return true;
  }

  if (host.includes(":")) {
    const cleanV6 = host.split("%")[0];
    if (
      cleanV6 === "::" ||
      cleanV6 === "::1" ||
      cleanV6 === "0:0:0:0:0:0:0:1" ||
      cleanV6.startsWith("fe80:") ||
      cleanV6.startsWith("fc") ||
      cleanV6.startsWith("fd") ||
      cleanV6.startsWith("ff")
    ) {
      return true;
    }

    // IPv4-mapped IPv6 (`::ffff:169.254.169.254` or hex `::ffff:a9fe:a9fe`)
    if (cleanV6.startsWith("::ffff:")) {
      const suffix = cleanV6.slice(7);
      const mappedV4 = parseIpv4Octets(suffix);
      if (mappedV4) return isPrivateIpv4Octets(mappedV4);
      if (/^[0-9a-f]{1,4}:[0-9a-f]{1,4}$/i.test(suffix)) {
        const [hiRaw, loRaw] = suffix.split(":");
        const hi = Number.parseInt(hiRaw, 16);
        const lo = Number.parseInt(loRaw, 16);
        const octets: [number, number, number, number] = [
          (hi >> 8) & 0xff,
          hi & 0xff,
          (lo >> 8) & 0xff,
          lo & 0xff,
        ];
        return isPrivateIpv4Octets(octets);
      }
      return true;
    }
  }

  return false;
}

function matchesAllowedHost(hostname: string, allowlist: readonly string[]): boolean {
  const lower = hostname.toLowerCase();
  return allowlist.some((pattern) => {
    const clean = pattern.trim().toLowerCase();
    if (!clean) return false;
    if (clean.startsWith("*.")) {
      const suffix = clean.slice(1); // ".example.com"
      return lower.endsWith(suffix) && lower.length > suffix.length;
    }
    return lower === clean;
  });
}

export interface OutboundUrlValidationOptions {
  allowedHosts?: readonly string[];
  allowHttpForLocalTests?: boolean;
}

/**
 * Validate an outbound server URL against strict SSRF & metadata rules:
 * - Requires HTTPS (blocks file:, http:, gopher:, data:, javascript:)
 * - Disallows embedded credentials and non-443 ports
 * - Blocks private IPs, loopback, link-local, internal suffixes, and IMDS hosts
 * - Enforces explicit host allowlist when provided
 */
export function validateOutboundUrl(
  rawUrl: string,
  options: OutboundUrlValidationOptions = {}
): { ok: true; url: URL } | { ok: false; error: string } {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, error: "Invalid outbound URL." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Malformed outbound URL." };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: "Credentials in outbound URLs are prohibited." };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Outbound requests must use HTTPS." };
  }

  if (parsed.port && parsed.port !== "443") {
    return { ok: false, error: "Non-standard ports are prohibited for outbound HTTPS." };
  }

  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrMetadataHost(host)) {
    return {
      ok: false,
      error: `Access to internal or metadata destination '${host}' is blocked.`,
    };
  }

  if (options.allowedHosts && options.allowedHosts.length > 0) {
    const extraHosts = (process.env.ALLOWED_OUTBOUND_HOSTS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const combined = [...options.allowedHosts, ...extraHosts];
    if (!matchesAllowedHost(host, combined)) {
      return {
        ok: false,
        error: `Outbound destination host '${host}' is not allowlisted.`,
      };
    }
  }

  return { ok: true, url: parsed };
}

export interface SafeOutboundFetchOptions extends OutboundUrlValidationOptions {
  timeoutMs?: number;
  allowSameHostRedirects?: boolean;
  maxRedirects?: number;
}

/**
 * Execute an SSRF-protected outbound `fetch` with strict destination validation,
 * timeout enforcement, and safe redirect handling (disabling automatic `3xx`
 * redirects by default so credentials cannot leak to internal/IMDS endpoints).
 */
export async function safeOutboundFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: SafeOutboundFetchOptions = {}
): Promise<Response> {
  const initialCheck = validateOutboundUrl(rawUrl, options);
  if (!initialCheck.ok) {
    throw new SsrfBlockedError(initialCheck.error);
  }

  const timeoutMs = options.timeoutMs ?? 8000;
  const maxRedirects = options.allowSameHostRedirects
    ? Math.max(0, Math.min(2, options.maxRedirects ?? 2))
    : 0;

  let currentUrl = initialCheck.url;
  let hops = 0;

  while (true) {
    const response = await fetch(currentUrl.toString(), {
      ...init,
      redirect: "manual",
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = (response.headers.get("location") ?? "").trim();
      if (!options.allowSameHostRedirects || !location || hops >= maxRedirects) {
        throw new SsrfBlockedError(
          `Blocked unsafe or disallowed outbound HTTP redirect (${response.status}).`
        );
      }

      let resolvedNext: URL;
      try {
        resolvedNext = new URL(location, currentUrl);
      } catch {
        throw new SsrfBlockedError("Blocked malformed redirect Location header.");
      }

      const nextCheck = validateOutboundUrl(resolvedNext.toString(), {
        ...options,
        allowedHosts: [currentUrl.hostname],
      });
      if (!nextCheck.ok) {
        throw new SsrfBlockedError(nextCheck.error);
      }

      currentUrl = nextCheck.url;
      hops += 1;
      continue;
    }

    return response;
  }
}

/**
 * Validate redirect paths/URLs to prevent open redirects (`//evil.com`,
 * `/\evil.com`, `javascript:`, or untrusted external origins).
 */
export function sanitizeSafeRedirectTarget(
  rawTarget: string | null | undefined,
  allowedOrigins: readonly string[] = []
): string {
  const trimmed = (rawTarget ?? "").replace(/[\u0000-\u001F\u007F]/g, "").trim();
  if (!trimmed) return "/";

  if (trimmed.startsWith("/")) {
    // Disallow protocol-relative `//evil.com` or backslash `/\evil.com` bypasses
    if (trimmed.startsWith("//") || trimmed.startsWith("/\\") || trimmed.includes("\\")) {
      return "/";
    }
    return trimmed;
  }

  if (allowedOrigins.length === 0) {
    return "/";
  }

  const check = validateOutboundUrl(trimmed, {
    allowedHosts: allowedOrigins,
  });
  return check.ok ? check.url.toString() : "/";
}
