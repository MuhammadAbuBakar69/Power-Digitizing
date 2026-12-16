import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ConcurrencyLimiter,
  InMemoryBoundedRateLimitStore,
  OperationTimeoutError,
  UpstashRedisRateLimitStore,
  checkDistributedRateLimit,
  extractTrustedClientIp,
  readBoundedJsonBody,
  runWithTimeout,
} from "../lib/request-guards";
import { resetRateLimitStore, signAdminSessionToken } from "../lib/access-control";
import { handleAiAssistantPost } from "../lib/ai-guard";

const ROOT = process.cwd();
const TEST_SECRET = "test-admin-session-secret-0123456789abcdef";
const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_FETCH = globalThis.fetch;

beforeEach(() => {
  resetRateLimitStore();
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  globalThis.fetch = ORIGINAL_FETCH;
});

describe("Trusted reverse proxy configuration & IP spoofing prevention", () => {
  it("extracts rightmost untrusted IP from X-Forwarded-For and strips trusted proxies", () => {
    // Attacker spoofs leftmost IP; trusted edge appends actual client IP at right
    const spoofed = new Headers({
      "x-forwarded-for": "198.51.100.99, 203.0.113.50",
    });
    assert.equal(extractTrustedClientIp(spoofed), "203.0.113.50");

    // Multi-hop trusted proxy chain strips known proxy IPs from right
    const multiHop = new Headers({
      "x-forwarded-for": "198.51.100.7, 203.0.113.88, 10.0.0.2, 10.0.0.3",
    });
    assert.equal(
      extractTrustedClientIp(multiHop, {
        trustedProxyHops: 2,
        trustedProxyIps: new Set(["10.0.0.2", "10.0.0.3"]),
      }),
      "203.0.113.88"
    );

    // Rejects invalid IP strings cleanly
    assert.equal(
      extractTrustedClientIp(new Headers({ "x-forwarded-for": "not-an-ip" })),
      "unknown"
    );
  });
});

describe("Bounded & distributed rate limiting", () => {
  it("caps in-memory buckets to prevent heap exhaustion under IP spray attacks", () => {
    const store = new InMemoryBoundedRateLimitStore(50);
    for (let i = 0; i < 120; i += 1) {
      store.consumeSync(`ip:${i}`, 5, 60_000);
    }
    assert.ok(store.size() <= 50);
  });

  it("uses Upstash Redis pipeline when configured and respects rate caps", async () => {
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls += 1;
      const url = String(input);
      if (url.endsWith("/pipeline")) {
        return new Response(
          JSON.stringify([{ result: 11 }, { result: 45000 }]),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ result: 1 }), { status: 200 });
    }) as typeof fetch;

    const redisStore = new UpstashRedisRateLimitStore(
      "https://redis.example.upstash.io",
      "synthetic-redis-token",
      new InMemoryBoundedRateLimitStore()
    );
    const overLimit = await checkDistributedRateLimit("contact:1.2.3.4", 10, 60_000, redisStore);
    assert.equal(overLimit.allowed, false);
    assert.equal(overLimit.backend, "redis");
    assert.equal(overLimit.retryAfterSeconds, 45);
    assert.equal(calls, 1);
  });
});

describe("Streamed request size bounds, concurrency caps & timeouts", () => {
  it("rejects oversized streaming JSON bodies (413) even without Content-Length", async () => {
    const encoder = new TextEncoder();
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"msg":"' + "a".repeat(2048) + '"}'));
        controller.close();
      },
    });

    const req = new Request("https://powerdigitizing.com/api/contact", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversizedStream,
      duplex: "half",
    } as RequestInit);

    const res = await readBoundedJsonBody(req, 512);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 413);
    }
  });

  it("enforces ConcurrencyLimiter and rejects saturated worker slots cleanly", () => {
    const limiter = new ConcurrencyLimiter(2, "test");
    const rel1 = limiter.tryAcquire();
    const rel2 = limiter.tryAcquire();
    const rel3 = limiter.tryAcquire();

    assert.ok(rel1);
    assert.ok(rel2);
    assert.equal(rel3, null);
    assert.equal(limiter.getActiveCount(), 2);

    rel1!();
    rel2!();
    assert.equal(limiter.getActiveCount(), 0);
  });

  it("rejects timed-out operations cleanly with OperationTimeoutError", async () => {
    await assert.rejects(
      () =>
        runWithTimeout(
          () => new Promise((resolve) => setTimeout(resolve, 200)),
          20,
          "Slow upstream"
        ),
      OperationTimeoutError
    );

    const userToken = await signAdminSessionToken({
      sub: "u1",
      role: "customer",
      tenantId: "powerdigitizing",
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    assert.ok(userToken.length > 20);
    assert.equal(typeof handleAiAssistantPost, "function");
  });
});

describe("Next.js reverse proxy & HTTP/2 security posture", () => {
  it("disables wildcard image remotePatterns, SVG image optimization, and checks middleware URI caps", () => {
    const nextConfig = fs.readFileSync(path.join(ROOT, "next.config.mjs"), "utf8");
    const middlewareSrc = fs.readFileSync(path.join(ROOT, "middleware.ts"), "utf8");

    assert.equal(nextConfig.includes('hostname: "**"'), false);
    assert.equal(nextConfig.includes("dangerouslyAllowSVG: false"), true);
    assert.equal(nextConfig.includes("poweredByHeader: false"), true);
    assert.equal(nextConfig.includes("productionBrowserSourceMaps: false"), true);

    assert.equal(middlewareSrc.includes("MAX_URL_LENGTH"), true);
    assert.equal(middlewareSrc.includes("x-middleware-subrequest"), true);
    assert.equal(middlewareSrc.includes("x-tenant-host"), true);
  });
});
