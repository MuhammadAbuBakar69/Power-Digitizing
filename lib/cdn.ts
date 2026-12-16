import { validateOutboundUrl } from "./ssrf-guard";

const ALLOWED_IMAGE_CDN_HOSTS = [
  "images.unsplash.com",
  "powerdigitizing.com",
  "*.powerdigitizing.com",
  "theamericanpatches.com",
  "*.theamericanpatches.com",
] as const;

/**
 * Resolve image URLs with strict CDN / destination allowlisting.
 * Rejects `http://`, internal/metadata destinations, traversal paths, and untrusted hosts.
 */
export function getImageUrl(path: string): string {
  const trimmed = (path ?? "").trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\\")) return "";

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    const check = validateOutboundUrl(trimmed, {
      allowedHosts: ALLOWED_IMAGE_CDN_HOSTS,
    });
    return check.ok ? check.url.toString() : "";
  }

  const normalizedPath = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const cdnBase = (process.env.NEXT_PUBLIC_CDN_URL ?? "").trim();
  if (cdnBase) {
    const baseCheck = validateOutboundUrl(cdnBase, {
      allowedHosts: ALLOWED_IMAGE_CDN_HOSTS,
    });
    if (baseCheck.ok) {
      return `${baseCheck.url.origin}${normalizedPath}`;
    }
  }
  return normalizedPath;
}
