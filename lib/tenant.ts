import { cache } from "react";
import { headers } from "next/headers";
import { SITES } from "@/config/sites";
import type { SiteConfig } from "@/config/types";
import { resolveRequestHost, sanitizeTenantHost } from "./access-control";

export const TENANT_HEADER = "x-tenant-host";

export function normalizeHost(raw: string | null | undefined): string {
  return sanitizeTenantHost(raw);
}

function matches(pattern: string, host: string): boolean {
  if (!host) return false;
  if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1)); // "*.a.com" -> ".a.com"
  return pattern === host;
}

export function resolveSite(host: string): SiteConfig {
  const safeHost = sanitizeTenantHost(host);
  const exact = SITES.find((s) =>
    s.domains.some((d) => !d.startsWith("*.") && d === safeHost)
  );
  const site =
    exact ?? SITES.find((s) => s.domains.some((d) => matches(d, safeHost)));
  if (site) return site;
  const fallback =
    SITES.find((s) => s.id === process.env.DEFAULT_SITE_ID) ?? SITES[0];
  return fallback;
}

/** Cached per request. Call from any server component, layout, sitemap or metadata function. */
export const getSite = cache(async (): Promise<SiteConfig> => {
  const h = await headers();
  // Resolve directly from sanitized host / x-forwarded-host so client x-tenant-host spoofing has no effect
  return resolveSite(resolveRequestHost(h));
});

export async function getOrigin(site: SiteConfig): Promise<string> {
  const h = await headers();
  const host = resolveRequestHost(h);
  const known = site.domains.some((d) => matches(d, host));
  const canonicalHost = known
    ? host
    : site.domains.find((d) => !d.startsWith("*.")) ?? "powerdigitizing.com";
  const proto = canonicalHost.startsWith("localhost") ? "http" : "https";
  return `${proto}://${canonicalHost}`;
}

export async function resolveBrandContext() {
  try {
    const site = await getSite();
    const primaryDomain = site.domains.find((d) => !d.startsWith("*."));
    return {
      siteId: site.id || "powerdigitizing",
      brandName: site.name || "Power Digitizing",
      supportPhone: site.contact.phone || "+1 (316) 444-1366",
      siteUrl: primaryDomain
        ? `https://${primaryDomain}`
        : "https://powerdigitizing.com",
      allowedDomains: site.domains,
    };
  } catch {
    return {
      siteId: "powerdigitizing",
      brandName: "Power Digitizing",
      supportPhone: "+1 (316) 444-1366",
      siteUrl: "https://powerdigitizing.com",
      allowedDomains: ["powerdigitizing.com", "*.powerdigitizing.com"],
    };
  }
}
