import { safeOutboundFetch, validateOutboundUrl } from "./ssrf-guard";

export const MAX_URL_LENGTH = 2048;
export const MAX_JSON_BODY_BYTES = 64 * 1024; // 64 KB
export const MAX_AI_BODY_BYTES = 128 * 1024; // 128 KB
export const MAX_UPLOAD_BODY_BYTES = 12 * 1024 * 1024; // 12 MB
export const DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS = 8000;
export const DEFAULT_RATE_LIMIT_MAX_BUCKETS = 10_000;

const IPV4_REGEX =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_REGEX = /^[0-9a-fA-F:]{2,45}$/;

export function isValidIpAddress(raw: string | null | undefined): boolean {
  const val = (raw ?? "").trim();
  if (!val || val.length > 45) return false;
  if (IPV4_REGEX.test(val)) return true;
  if (!val.includes(":")) return false;
  return IPV6_REGEX.test(val);
}

export interface TrustedProxyConfig {
  trustedProxyHops: number;
  trustedProxyIps: Set<string>;
}

export function parseTrustedProxyConfig(): TrustedProxyConfig {
  const rawHops = Number.parseInt(process.env.TRUSTED_PROXY_HOPS ?? "1", 10);
  const trustedProxyHops = Number.isFinite(rawHops)
    ? Math.max(1, Math.min(5, rawHops))
    : 1;

  const trustedProxyIps = new Set(
    (process.env.TRUSTED_PROXY_IPS ?? "")
      .split(",")
      .map((ip) => ip.trim())
      .filter((ip) => isValidIpAddress(ip))
  );

  return { trustedProxyHops, trustedProxyIps };
}

/**
 * Resolve client IP from reverse proxy headers using right-to-left hop parsing
 * so spoofed leftmost `X-Forwarded-For` entries cannot bypass IP rate limits.
 */
export function extractTrustedClientIp(
  headers: Headers,
  config: TrustedProxyConfig = parseTrustedProxyConfig()
): string {
  // Vercel sets x-vercel-forwarded-for exclusively at the trusted edge proxy layer
  const vercelIp = (headers.get("x-vercel-forwarded-for") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((ip) => isValidIpAddress(ip))
    .pop();
  if (vercelIp) return vercelIp;

  const cfConnectingIp = (headers.get("cf-connecting-ip") ?? "").trim();
  if (isValidIpAddress(cfConnectingIp)) return cfConnectingIp;

  const forwardedChain = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((ip) => isValidIpAddress(ip));

  if (forwardedChain.length > 0) {
    // Strip known trusted proxy IPs from the right, or strip (trustedProxyHops - 1)
    // right-hand proxy hops when no explicit proxy IP allowlist is provided.
    let idx = forwardedChain.length - 1;
    if (config.trustedProxyIps.size > 0) {
      let stripped = 0;
      const maxStrip = Math.max(1, config.trustedProxyHops);
      while (idx > 0 && stripped < maxStrip && config.trustedProxyIps.has(forwardedChain[idx])) {
        idx -= 1;
        stripped += 1;
      }
    } else {
      let remainingExtraHops = Math.max(0, config.trustedProxyHops - 1);
      while (idx > 0 && remainingExtraHops > 0) {
        remainingExtraHops -= 1;
        idx -= 1;
      }
    }

    return forwardedChain[idx] ?? "unknown";
  }

  const realIp = (headers.get("x-real-ip") ?? "").trim();
  return isValidIpAddress(realIp) ? realIp : "unknown";
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
  backend: "memory" | "redis";
}

export interface DistributedRateLimitStore {
  consume(
    key: string,
    limit: number,
    windowMs: number
  ): Promise<RateLimitDecision>;
}

/**
 * Memory-bounded sliding-window rate limiter protecting heap memory against
 * high-cardinality IP/key spray attacks.
 */
export class InMemoryBoundedRateLimitStore implements DistributedRateLimitStore {
  private buckets = new Map<string, number[]>();

  constructor(private readonly maxBuckets = DEFAULT_RATE_LIMIT_MAX_BUCKETS) {}

  private evictIfNeeded(now: number, windowMs: number): void {
    if (this.buckets.size < this.maxBuckets) return;
    const cutoff = now - windowMs;
    for (const [k, timestamps] of this.buckets.entries()) {
      const latest = timestamps[timestamps.length - 1] ?? 0;
      if (latest <= cutoff) {
        this.buckets.delete(k);
      }
    }
    while (this.buckets.size >= this.maxBuckets) {
      const firstKey = this.buckets.keys().next().value;
      if (firstKey === undefined) break;
      this.buckets.delete(firstKey);
    }
  }

  consumeSync(
    key: string,
    limit: number,
    windowMs: number,
    now = Date.now()
  ): RateLimitDecision {
    const windowStart = now - windowMs;
    const active = (this.buckets.get(key) ?? []).filter((ts) => ts > windowStart);

    if (active.length >= limit) {
      const oldest = active[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + windowMs - now) / 1000)
      );
      this.buckets.set(key, active);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds,
        backend: "memory",
      };
    }

    this.evictIfNeeded(now, windowMs);
    active.push(now);
    this.buckets.set(key, active);
    return {
      allowed: true,
      remaining: Math.max(0, limit - active.length),
      retryAfterSeconds: 0,
      backend: "memory",
    };
  }

  async consume(
    key: string,
    limit: number,
    windowMs: number
  ): Promise<RateLimitDecision> {
    return this.consumeSync(key, limit, windowMs);
  }

  size(): number {
    return this.buckets.size;
  }

  clear(): void {
    this.buckets.clear();
  }
}

/**
 * Distributed Upstash Redis REST pipeline rate limiter (`INCR` + `PTTL` / `PEXPIRE`)
 * with short abort timeout and safe fallback handling.
 */
export class UpstashRedisRateLimitStore implements DistributedRateLimitStore {
  constructor(
    private readonly restUrl: string,
    private readonly restToken: string,
    private readonly fallback: InMemoryBoundedRateLimitStore,
    private readonly timeoutMs = 1500
  ) {}

  async consume(
    key: string,
    limit: number,
    windowMs: number
  ): Promise<RateLimitDecision> {
    const namespacedKey = `rl:${key}`;
    const baseUrl = this.restUrl.replace(/\/+$/, "");

    try {
      const urlCheck = validateOutboundUrl(baseUrl, {
        allowedHosts: ["*.upstash.io"],
      });
      if (!urlCheck.ok) {
        throw new Error(urlCheck.error);
      }

      const res = await safeOutboundFetch(
        `${urlCheck.url.origin}/pipeline`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.restToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify([
            ["INCR", namespacedKey],
            ["PTTL", namespacedKey],
          ]),
        },
        {
          allowedHosts: ["*.upstash.io"],
          timeoutMs: this.timeoutMs,
          allowSameHostRedirects: false,
        }
      );

      if (!res.ok) {
        throw new Error(`Redis rate-limit HTTP ${res.status}`);
      }

      const data = (await res.json()) as Array<{ result?: number }>;
      const count = Number(data?.[0]?.result ?? 0);
      let pttl = Number(data?.[1]?.result ?? -1);

      if (count === 1 || pttl < 0) {
        pttl = windowMs;
        await safeOutboundFetch(
          `${urlCheck.url.origin}/pexpire/${encodeURIComponent(namespacedKey)}/${windowMs}`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${this.restToken}` },
          },
          {
            allowedHosts: ["*.upstash.io"],
            timeoutMs: this.timeoutMs,
            allowSameHostRedirects: false,
          }
        ).catch(() => undefined);
      }

      if (count > limit) {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds: Math.max(1, Math.ceil(pttl / 1000)),
          backend: "redis",
        };
      }

      return {
        allowed: true,
        remaining: Math.max(0, limit - count),
        retryAfterSeconds: 0,
        backend: "redis",
      };
    } catch {
      if (process.env.RATE_LIMIT_FAIL_CLOSED === "true") {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds: 5,
          backend: "redis",
        };
      }
      return this.fallback.consume(key, limit, windowMs);
    }
  }
}

export const defaultBoundedRateLimitStore = new InMemoryBoundedRateLimitStore();

export async function checkDistributedRateLimit(
  key: string,
  limit = 10,
  windowMs = 60_000,
  store?: DistributedRateLimitStore
): Promise<RateLimitDecision> {
  if (store) {
    return store.consume(key, limit, windowMs);
  }
  const redisUrl = (process.env.UPSTASH_REDIS_REST_URL ?? "").trim();
  const redisToken = (process.env.UPSTASH_REDIS_REST_TOKEN ?? "").trim();
  if (redisUrl && redisToken) {
    const upstash = new UpstashRedisRateLimitStore(
      redisUrl,
      redisToken,
      defaultBoundedRateLimitStore
    );
    return upstash.consume(key, limit, windowMs);
  }
  return defaultBoundedRateLimitStore.consume(key, limit, windowMs);
}

/**
 * Stream-enforced request body reader blocking memory exhaustion payloads even
 * when `Content-Length` is omitted or forged under HTTP/1.1 or HTTP/2.
 */
export async function readBoundedBodyBytes(
  request: Request,
  maxBytes: number
): Promise<
  | { ok: true; bytes: Uint8Array }
  | { ok: false; status: 400 | 413; error: string }
> {
  const rawContentLength = request.headers.get("content-length");
  if (rawContentLength !== null) {
    if (!/^\d+$/.test(rawContentLength.trim())) {
      return { ok: false, status: 400, error: "Invalid Content-Length header." };
    }
    const declared = Number(rawContentLength.trim());
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: `Request payload exceeds ${maxBytes} byte limit.`,
      };
    }
  }

  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          status: 413,
          error: `Request payload exceeds ${maxBytes} byte limit.`,
        };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, error: "Failed to read request body." };
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

export async function readBoundedJsonBody(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: 400 | 413; error: string }
> {
  const read = await readBoundedBodyBytes(request, maxBytes);
  if (!read.ok) return read;

  try {
    const text = new TextDecoder().decode(read.bytes);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "Invalid JSON request body." };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: "Malformed JSON request body." };
  }
}

export async function readBoundedFormData(
  request: Request,
  maxBytes = MAX_UPLOAD_BODY_BYTES
): Promise<
  | { ok: true; formData: FormData }
  | { ok: false; status: 400 | 413; error: string }
> {
  const read = await readBoundedBodyBytes(request, maxBytes);
  if (!read.ok) return read;

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType) {
    return { ok: false, status: 400, error: "Missing Content-Type header." };
  }

  try {
    const bodyBuf = read.bytes.buffer.slice(
      read.bytes.byteOffset,
      read.bytes.byteOffset + read.bytes.byteLength
    ) as ArrayBuffer;
    const boundedResponse = new Response(bodyBuf, {
      headers: { "content-type": contentType },
    });
    const formData = await boundedResponse.formData();
    return { ok: true, formData };
  } catch {
    return { ok: false, status: 400, error: "Invalid multipart form payload." };
  }
}

/** Per-scope in-flight concurrency limiter preventing resource exhaustion under burst load. */
export class ConcurrencyLimiter {
  private active = 0;

  constructor(
    public readonly maxConcurrent: number,
    public readonly scope: string
  ) {}

  tryAcquire(): (() => void) | null {
    if (this.active >= this.maxConcurrent) {
      return null;
    }
    this.active += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.active = Math.max(0, this.active - 1);
      }
    };
  }

  getActiveCount(): number {
    return this.active;
  }
}

export const uploadConcurrencyLimiter = new ConcurrencyLimiter(12, "uploads");
export const aiConcurrencyLimiter = new ConcurrencyLimiter(16, "ai");

export class OperationTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms.`);
    this.name = "OperationTimeoutError";
  }
}

export async function runWithTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  label = "Operation"
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new OperationTimeoutError(label, timeoutMs)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
