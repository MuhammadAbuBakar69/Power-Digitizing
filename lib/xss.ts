/**
 * Context-aware output encoding, safe URL validation, JSON-LD script escaping,
 * and strict allowlist HTML sanitization to prevent reflected, stored, and DOM XSS.
 */

const HTML_ENTITY_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "/": "&#x2F;",
  "`": "&#x60;",
};

/** Context-aware HTML text and quoted-attribute encoding. */
export function escapeHtmlText(value: string): string {
  return value.replace(/[&<>"'/`]/g, (ch) => HTML_ENTITY_MAP[ch] ?? ch);
}

/**
 * Serialize JSON safely for inline `<script type="application/ld+json">` blocks,
 * neutralizing `</script>`, HTML comments, and JS line terminators.
 */
export function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const DEFAULT_ALLOWED_PROTOCOLS = new Set([
  "https:",
  "http:",
  "mailto:",
  "tel:",
]);

/**
 * Validate and sanitize URLs used in `href` / `src` / DOM navigation sinks.
 * Rejects `javascript:`, `vbscript:`, `data:`, control characters, and malformed URLs.
 */
export function sanitizeHref(
  rawUrl: string | null | undefined,
  allowedProtocols: ReadonlySet<string> = DEFAULT_ALLOWED_PROTOCOLS
): string {
  const cleaned = (rawUrl ?? "")
    .replace(/[\u0000-\u001F\u007F\s]+/g, "")
    .trim();
  if (!cleaned) return "#";

  // Allow safe relative paths (starting with single `/` or `#`)
  if (
    (cleaned.startsWith("/") && !cleaned.startsWith("//")) ||
    cleaned.startsWith("#")
  ) {
    return cleaned;
  }

  try {
    const parsed = new URL(cleaned);
    if (!allowedProtocols.has(parsed.protocol.toLowerCase())) {
      return "#";
    }
    return parsed.toString();
  } catch {
    return "#";
  }
}

export function encodeMailtoHref(email: string): string {
  const cleaned = email.trim();
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(cleaned)) {
    return "#";
  }
  return `mailto:${encodeURIComponent(cleaned).replace(/%40/g, "@")}`;
}

export function encodeTelHref(phone: string): string {
  const digitsAndPlus = phone.replace(/[^\d+]/g, "");
  if (!digitsAndPlus) return "#";
  return `tel:${digitsAndPlus}`;
}

const ALLOWED_HTML_TAGS = new Set([
  "p",
  "br",
  "b",
  "strong",
  "i",
  "em",
  "u",
  "ul",
  "ol",
  "li",
  "blockquote",
  "code",
  "pre",
  "a",
]);

const STRIP_WITH_CONTENT_REGEX =
  /<\s*(script|style|iframe|object|embed|svg|math|noscript|template|form|textarea|title)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;

const DANGEROUS_STANDALONE_TAG_REGEX =
  /<\s*\/?\s*(script|style|iframe|object|embed|svg|math|noscript|template|form|input|button|select|textarea|meta|base|link)\b[^>]*>/gi;

/**
 * Strict allowlist HTML sanitizer for user-generated rich text.
 * Removes dangerous elements (and their contents), strips all `on*` event handlers,
 * `style` attributes, and unsafe URLs, and forces `rel="noopener noreferrer"` on links.
 */
export function sanitizeRichHtml(rawHtml: string): string {
  if (!rawHtml) return "";

  const withoutDangerousBlocks = rawHtml
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(STRIP_WITH_CONTENT_REGEX, "")
    .replace(DANGEROUS_STANDALONE_TAG_REGEX, "");

  return withoutDangerousBlocks.replace(
    /<\s*(\/?)\s*([a-zA-Z0-9-]+)([^>]*)>/g,
    (_full, closingSlash: string, rawTagName: string, rawAttrs: string) => {
      const tag = rawTagName.toLowerCase();
      if (!ALLOWED_HTML_TAGS.has(tag)) {
        return "";
      }

      if (closingSlash) {
        return `</${tag}>`;
      }

      if (tag === "br") {
        return "<br />";
      }

      if (tag === "a") {
        const hrefMatch =
          rawAttrs.match(/\bhref\s*=\s*"([^"]*)"/i) ??
          rawAttrs.match(/\bhref\s*=\s*'([^']*)'/i) ??
          rawAttrs.match(/\bhref\s*=\s*([^\s"'=<>`]+)/i);
        const safeUrl = sanitizeHref(hrefMatch?.[1] ?? "#");
        return `<a href="${escapeHtmlText(safeUrl)}" rel="noopener noreferrer">`;
      }

      return `<${tag}>`;
    }
  );
}
