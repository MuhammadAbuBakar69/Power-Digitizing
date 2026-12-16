import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  SsrfBlockedError,
  isPrivateOrMetadataHost,
  safeOutboundFetch,
  sanitizeSafeRedirectTarget,
  validateOutboundUrl,
} from "../lib/ssrf-guard";
import { fetchProviderTransaction } from "../lib/payments";
import { getImageUrl } from "../lib/cdn";

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_FETCH = globalThis.fetch;

beforeEach(() => {
  process.env.STRIPE_SECRET_KEY = "sk_test_backend_provider_secret_123456";
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  globalThis.fetch = ORIGINAL_FETCH;
});

describe("SSRF private network & cloud metadata blocking", () => {
  it("blocks IPv4/IPv6 loopback, RFC1918, CGNAT, link-local, IMDS, and obfuscated IPs", () => {
    const blockedHosts = [
      "169.254.169.254",
      "169.254.170.2",
      "metadata.google.internal",
      "metadata",
      "100.100.100.200",
      "127.0.0.1",
      "10.0.0.1",
      "172.16.5.10",
      "192.168.1.50",
      "localhost",
      "internal-db.local",
      "vault.internal",
      "redis",
      "::1",
      "[::ffff:169.254.169.254]",
      "[::ffff:a9fe:a9fe]",
      "[fe80::1]",
      "[fd00:ec2::254]",
      "0x7f000001",
      "2130706433",
    ];

    for (const host of blockedHosts) {
      assert.equal(
        isPrivateOrMetadataHost(host),
        true,
        `Expected host '${host}' to be blocked`
      );
    }

    assert.equal(isPrivateOrMetadataHost("api.stripe.com"), false);
    assert.equal(isPrivateOrMetadataHost("api.resend.com"), false);
  });

  it("blocks non-HTTPS schemes, credentials in URLs, custom ports, and unallowlisted domains", () => {
    const badUrls = [
      "http://api.stripe.com/v1/charges",
      "file:///etc/passwd",
      "https://user:pass@api.stripe.com/v1/charges",
      "https://api.stripe.com:8443/v1/charges",
      "https://169.254.169.254/latest/meta-data/iam/security-credentials/",
      "https://evil-webhook.example/steal",
    ];

    for (const url of badUrls) {
      const check = validateOutboundUrl(url, { allowedHosts: ["api.stripe.com"] });
      assert.equal(check.ok, false, `Expected URL '${url}' to be rejected`);
    }

    const okCheck = validateOutboundUrl("https://api.stripe.com/v1/payment_intents/pi_123", {
      allowedHosts: ["api.stripe.com"],
    });
    assert.equal(okCheck.ok, true);
  });
});

describe("Redirect-safe outbound fetch & integration protections", () => {
  it("blocks HTTP 3xx redirects to prevent metadata / credential leakage", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
    }) as typeof fetch;

    await assert.rejects(
      () =>
        safeOutboundFetch(
          "https://api.resend.com/emails",
          { method: "POST" },
          { allowedHosts: ["api.resend.com"], allowSameHostRedirects: false }
        ),
      SsrfBlockedError
    );
    assert.equal(fetchCalls, 1);
  });

  it("allows only bounded same-host HTTPS redirects when explicitly enabled and blocks cross-host hops", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.stripe.com/v1/v2" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const okRes = await safeOutboundFetch(
      "https://api.stripe.com/v1/v1",
      { method: "GET" },
      { allowedHosts: ["api.stripe.com"], allowSameHostRedirects: true }
    );
    assert.equal(okRes.status, 200);
    assert.equal(calls, 2);

    // Cross-host redirect must fail even with allowSameHostRedirects enabled
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://metadata.google.internal/computeMetadata/v1/" },
      })) as typeof fetch;

    await assert.rejects(
      () =>
        safeOutboundFetch(
          "https://api.stripe.com/v1/v1",
          { method: "GET" },
          { allowedHosts: ["api.stripe.com"], allowSameHostRedirects: true }
        ),
      SsrfBlockedError
    );
  });

  it("prevents SSRF via PAYMENT_PROVIDER_API_BASE before any fetch executes", async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    process.env.PAYMENT_PROVIDER_API_BASE = "http://169.254.169.254";
    const res = await fetchProviderTransaction("pi_test_123456");
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 502);
    }
    assert.equal(called, false);
  });
});

describe("Image CDN allowlisting & safe redirect sanitization", () => {
  it("restricts external CDN/image URLs to allowlisted HTTPS origins", () => {
    assert.equal(getImageUrl("/images/patch.webp"), "/images/patch.webp");
    assert.equal(
      getImageUrl("https://images.unsplash.com/photo-123"),
      "https://images.unsplash.com/photo-123"
    );
    assert.equal(getImageUrl("http://images.unsplash.com/photo-123"), "");
    assert.equal(getImageUrl("https://169.254.169.254/latest/meta-data/"), "");
    assert.equal(getImageUrl("https://untrusted-proxy.example/img.png"), "");

    process.env.NEXT_PUBLIC_CDN_URL = "http://127.0.0.1:8080";
    assert.equal(getImageUrl("/images/patch.webp"), "/images/patch.webp");

    process.env.NEXT_PUBLIC_CDN_URL = "https://cdn.powerdigitizing.com";
    assert.equal(
      getImageUrl("/images/patch.webp"),
      "https://cdn.powerdigitizing.com/images/patch.webp"
    );
  });

  it("sanitizes redirect targets to block open redirects", () => {
    assert.equal(sanitizeSafeRedirectTarget("/collections/pvc-patches"), "/collections/pvc-patches");
    assert.equal(sanitizeSafeRedirectTarget("//evil.example/phish"), "/");
    assert.equal(sanitizeSafeRedirectTarget("/\\evil.example/phish"), "/");
    assert.equal(sanitizeSafeRedirectTarget("javascript:alert(1)"), "/");
    assert.equal(sanitizeSafeRedirectTarget("https://evil.example/login"), "/");
    assert.equal(
      sanitizeSafeRedirectTarget("https://powerdigitizing.com/quote", ["powerdigitizing.com"]),
      "https://powerdigitizing.com/quote"
    );
  });
});
