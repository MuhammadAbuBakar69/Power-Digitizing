/**
 * Cryptographically secure random number generation and token digest helpers.
 * Uses Web Crypto CSPRNG (`globalThis.crypto.getRandomValues`) for both Edge
 * and Node.js runtimes; never uses `Math.random()` or truncated UUIDs.
 */

const MIN_IDENTIFIER_BYTES = 16; // 128 bits
const DEFAULT_TOKEN_BYTES = 32; // 256 bits

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/** Generate `byteLength` CSPRNG bytes (enforcing >= 16 bytes for security values). */
export function generateCsprngBytes(byteLength: number): Uint8Array {
  if (!Number.isInteger(byteLength) || byteLength < MIN_IDENTIFIER_BYTES || byteLength > 256) {
    throw new Error("CSPRNG byteLength must be an integer between 16 and 256.");
  }
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytes;
}

/** Generate a full-entropy hexadecimal identifier (`2 * byteLength` hex chars). */
export function generateCsprngHex(byteLength = MIN_IDENTIFIER_BYTES): string {
  return toHex(generateCsprngBytes(byteLength));
}

/**
 * Generate a URL-safe opaque CSPRNG token (default 32 bytes = 256 bits entropy)
 * suitable for password reset tokens, session JTIs, and refresh tokens.
 */
export function generateOpaqueToken(byteLength = DEFAULT_TOKEN_BYTES): string {
  if (!Number.isInteger(byteLength) || byteLength < DEFAULT_TOKEN_BYTES || byteLength > 256) {
    throw new Error("Opaque security tokens require at least 32 bytes (256 bits) of entropy.");
  }
  return toBase64Url(generateCsprngBytes(byteLength));
}

/** Generate a prefixed identifier with >= 128 random bits (default 16 bytes). */
export function generateCsprngPrefixedId(
  prefix: string,
  byteLength = MIN_IDENTIFIER_BYTES
): string {
  return `${prefix}_${generateCsprngHex(byteLength)}`;
}

/** Generate a uniform CSPRNG decimal OTP (6-10 digits) via rejection sampling. */
export function generateSecureDecimalOtp(digits = 6): string {
  if (!Number.isInteger(digits) || digits < 6 || digits > 10) {
    throw new Error("OTP length must be between 6 and 10 digits.");
  }
  if (digits > 9) {
    // 10-digit max fits in 34 bits; construct safely with two 5-digit draws
    return generateSecureDecimalOtp(5 + 1).slice(0, 5) + generateSecureDecimalOtp(5 + 1).slice(0, 5);
  }
  const modulus = 10 ** digits;
  const maxUint32 = 0x100000000;
  const limit = Math.floor(maxUint32 / modulus) * modulus;
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) {
      return String(buf[0] % modulus).padStart(digits, "0");
    }
  }
}

/** Compute SHA-256 hex digest so server stores never retain raw token secrets/IDs. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  return toHex(new Uint8Array(digest));
}
