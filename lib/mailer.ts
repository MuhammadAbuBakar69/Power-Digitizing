import {
  encodeMailtoHref,
  encodeTelHref,
  escapeHtmlText,
  sanitizeHref,
} from "./xss";
import { DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS } from "./request-guards";
import { safeOutboundFetch } from "./ssrf-guard";

export const RESEND_API_URL = "https://api.resend.com/emails";

export const DEFAULT_BRAND_FROM = "Power Digitizing <design@powerdigitizing.com>";
export const DEFAULT_SALES_EMAIL = "design@powerdigitizing.com";
export const DEFAULT_PHONE = "+1 (316) 444-1366";
export const DEFAULT_SITE_URL = "https://powerdigitizing.com";

export interface ResendAttachment {
  filename: string;
  content: string;
}

export interface SendEmailResult {
  delivered: boolean;
  emailId: string;
  error: string;
}

export interface CustomerConfirmationRow {
  label: string;
  value: string;
}

export interface CustomerConfirmationParams {
  kind: "quote" | "contact";
  customerName: string;
  customerEmail: string;
  summaryRows: CustomerConfirmationRow[];
  messageLabel: string;
  messageBody?: string;
  brandName?: string;
  supportEmail?: string;
  supportPhone?: string;
  siteUrl?: string;
}

/** Escape special HTML characters so user-supplied fields cannot break markup. */
export function escapeHtml(value: string): string {
  return escapeHtmlText(value);
}

/** Basic email format check before attempting customer auto-reply delivery. */
export function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

/** Resolve Resend credentials and sender configuration from environment variables. */
export function getMailConfig() {
  const resendKey = (process.env.RESEND_API_KEY || "").trim();
  const notificationEmail =
    process.env.NOTIFICATION_EMAIL || "design@powerdigitizing.com";
  const destinationEmail =
    process.env.DESTINATION_EMAIL || DEFAULT_SALES_EMAIL;
  const fromEnv = (process.env.FROM_EMAIL || "").trim();

  // Prefer configured verified domain sender; otherwise default to design@powerdigitizing.com
  const hasVerifiedBrandFrom =
    Boolean(fromEnv) &&
    !fromEnv.includes("resend.dev") &&
    fromEnv.includes("@powerdigitizing.com");

  const brandSender = hasVerifiedBrandFrom ? fromEnv : DEFAULT_BRAND_FROM;

  return {
    resendKey,
    notificationEmail,
    destinationEmail,
    brandSender,
  };
}

/** Send an email via Resend REST API without throwing on HTTP/network failure. */
export async function sendResendEmail(params: {
  resendKey: string;
  from: string;
  to: string[];
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  attachments?: ResendAttachment[];
}): Promise<SendEmailResult> {
  if (!params.resendKey) {
    return { delivered: false, emailId: "", error: "Missing RESEND_API_KEY" };
  }

  try {
    const response = await safeOutboundFetch(
      RESEND_API_URL,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${params.resendKey}`,
          "Content-Type": "application/json",
          "User-Agent": "PowerDigitizing-Mailer/2.0",
        },
        body: JSON.stringify({
          from: params.from,
          to: params.to,
          reply_to: params.replyTo || undefined,
          subject: params.subject,
          html: params.html,
          text: params.text,
          attachments: params.attachments?.length ? params.attachments : undefined,
        }),
      },
      {
        allowedHosts: ["api.resend.com"],
        timeoutMs: DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS,
        allowSameHostRedirects: false,
      }
    );

    const data = await response.json().catch(() => ({}));
    if (response.ok && data.id) {
      return { delivered: true, emailId: String(data.id), error: "" };
    }

    return {
      delivered: false,
      emailId: "",
      error: data.message || JSON.stringify(data),
    };
  } catch (networkErr) {
    return {
      delivered: false,
      emailId: "",
      error:
        networkErr instanceof Error ? networkErr.message : String(networkErr),
    };
  }
}

/**
 * Send an internal lead notification, falling back to Resend's onboarding
 * sender and owner email if the custom domain or attachment fails.
 */
export async function sendInternalNotification(params: {
  resendKey: string;
  primarySender: string;
  fallbackSender: string;
  recipient: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  attachments?: ResendAttachment[];
}): Promise<SendEmailResult> {
  const firstAttempt = await sendResendEmail({
    resendKey: params.resendKey,
    from: params.primarySender,
    to: [params.recipient],
    replyTo: params.replyTo,
    subject: params.subject,
    html: params.html,
    text: params.text,
    attachments: params.attachments,
  });

  if (firstAttempt.delivered) {
    return firstAttempt;
  }

  console.warn("Internal email attempt 1 failed:", firstAttempt.error);

  // Retry using onboarding@resend.dev without attachments so leads are never lost
  const retryAttempt = await sendResendEmail({
    resendKey: params.resendKey,
    from: params.fallbackSender,
    to: [params.recipient],
    replyTo: params.replyTo,
    subject: params.subject,
    html: params.html,
    text: params.text,
  });

  if (!retryAttempt.delivered) {
    console.error("Internal email retry failed:", retryAttempt.error);
  }

  return retryAttempt;
}

/** Build a branded HTML + plain-text confirmation email for customers. */
export function buildCustomerConfirmationEmail(
  params: CustomerConfirmationParams
): { subject: string; html: string; text: string } {
  const brandName = params.brandName || "Power Digitizing";
  const supportEmail = params.supportEmail || DEFAULT_SALES_EMAIL;
  const supportPhone = params.supportPhone || DEFAULT_PHONE;
  const candidateUrl = sanitizeHref(params.siteUrl || DEFAULT_SITE_URL);
  const siteUrl = candidateUrl === "#" ? DEFAULT_SITE_URL : candidateUrl;
  const safeName = escapeHtml(params.customerName.trim() || "there");
  const isQuote = params.kind === "quote";

  const badgeLabel = isQuote ? "ORDER & QUOTE CONFIRMATION" : "INQUIRY RECEIVED";
  const headline = isQuote
    ? "Thank you for your quote request!"
    : "Thank you for contacting us!";
  const introText = isQuote
    ? `Hi ${safeName}, thank you for submitting your project with ${escapeHtml(brandName)}. Our sales team has received your order details and will follow up with you within 10 to 15 minutes.`
    : `Hi ${safeName}, thank you for reaching out to ${escapeHtml(brandName)}. Our sales team has received your inquiry and will connect with you within 10 to 15 minutes.`;

  const subject = isQuote
    ? `Thank you for your order inquiry — ${brandName}`
    : `We received your message — ${brandName} Sales Team`;

  const rowsHtml = params.summaryRows
    .filter((row) => row.value.trim().length > 0)
    .map(
      (row) => `
      <tr>
        <td style="padding: 11px 0; border-bottom: 1px solid #f1f5f9; font-weight: 600; color: #64748b; width: 165px; font-size: 13px;">${escapeHtml(row.label)}</td>
        <td style="padding: 11px 0; border-bottom: 1px solid #f1f5f9; color: #0f172a; font-weight: 600; font-size: 14px;">${escapeHtml(row.value)}</td>
      </tr>`
    )
    .join("");

  const messageHtml = params.messageBody?.trim()
    ? `
      <div style="margin-top: 18px; padding: 16px 18px; background-color: #f8fafc; border-left: 3px solid #C94343; border-radius: 6px;">
        <p style="margin: 0 0 6px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: #64748b;">${escapeHtml(params.messageLabel)}</p>
        <p style="margin: 0; font-size: 14px; line-height: 1.6; color: #1e293b; white-space: pre-wrap;">${escapeHtml(params.messageBody.trim())}</p>
      </div>`
    : "";

  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
</head>
<body style="margin: 0; padding: 24px 12px; background-color: #f4f5f7; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b;">
  <div style="max-width: 620px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 14px; overflow: hidden; box-shadow: 0 4px 20px rgba(20, 38, 61, 0.06);">
    <!-- Brand Header -->
    <div style="background: linear-gradient(135deg, #14263D 0%, #0B1626 100%); padding: 28px 28px 24px; color: #ffffff;">
      <div style="display: inline-block; padding: 4px 10px; border-radius: 999px; background-color: rgba(201, 67, 67, 0.22); border: 1px solid rgba(201, 67, 67, 0.55); color: #fca5a5; font-size: 11px; font-weight: 700; letter-spacing: 0.08em;">
        ${badgeLabel}
      </div>
      <h1 style="margin: 14px 0 6px; font-size: 24px; line-height: 1.25; font-weight: 700; color: #ffffff;">
        ${headline}
      </h1>
      <p style="margin: 0; font-size: 14px; color: #cbd5e1;">
        ${escapeHtml(brandName)} &bull; Custom Patches &amp; Precision Embroidery Digitizing
      </p>
    </div>

    <!-- Body -->
    <div style="padding: 28px;">
      <p style="margin: 0 0 18px; font-size: 15px; line-height: 1.65; color: #334155;">
        ${introText}
      </p>

      <!-- SLA Highlight Banner -->
      <div style="background-color: #fef2f2; border: 1px solid #fecaca; border-radius: 10px; padding: 16px 18px; margin-bottom: 24px;">
        <p style="margin: 0; font-size: 14px; font-weight: 700; color: #991b1b;">
          Our Sales Team Is On Your Request
        </p>
        <p style="margin: 6px 0 0; font-size: 13px; line-height: 1.55; color: #7f1d1d;">
          Expected response time: <strong>10 to 15 minutes</strong>. You will also receive a free digital proof and clear pricing before any production begins.
        </p>
      </div>

      <!-- Submission Summary -->
      ${
        rowsHtml
          ? `
      <h2 style="margin: 0 0 10px; font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: #64748b;">
        Your Submission Summary
      </h2>
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 8px;">
        ${rowsHtml}
      </table>`
          : ""
      }

      ${messageHtml}

      <!-- What Happens Next -->
      <div style="margin-top: 24px; padding-top: 20px; border-top: 1px solid #e2e8f0;">
        <h3 style="margin: 0 0 10px; font-size: 14px; font-weight: 700; color: #0f172a;">
          What happens next?
        </h3>
        <ol style="margin: 0; padding-left: 18px; font-size: 13px; line-height: 1.7; color: #475569;">
          <li>Our sales &amp; design specialist reviews your specs and artwork.</li>
          <li>We connect with you within <strong>10–15 minutes</strong> with pricing and recommendations.</li>
          <li>If you want to send additional artwork or notes, simply <strong>reply directly to this email</strong>.</li>
        </ol>
      </div>

      <!-- Direct Contact -->
      <div style="margin-top: 24px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px 18px; font-size: 13px; color: #475569;">
        <p style="margin: 0 0 6px; font-weight: 700; color: #0f172a;">Need immediate assistance?</p>
        <p style="margin: 0; line-height: 1.6;">
          Email: <a href="${escapeHtml(encodeMailtoHref(supportEmail))}" style="color: #C94343; font-weight: 600; text-decoration: none;">${escapeHtml(supportEmail)}</a><br />
          Phone / WhatsApp: <a href="${escapeHtml(encodeTelHref(supportPhone))}" style="color: #0f172a; font-weight: 600; text-decoration: none;">${escapeHtml(supportPhone)}</a><br />
          Website: <a href="${escapeHtml(sanitizeHref(siteUrl))}" style="color: #2563eb; text-decoration: none;">${escapeHtml(siteUrl.replace(/^https?:\/\//, ""))}</a>
        </p>
      </div>
    </div>

    <!-- Footer -->
    <div style="background-color: #f8fafc; padding: 16px 28px; border-top: 1px solid #e2e8f0; text-align: center; font-size: 11px; color: #94a3b8;">
      Sent by ${escapeHtml(brandName)} &bull; ${escapeHtml(supportEmail)}
    </div>
  </div>
</body>
</html>`.trim();

  const textSummary = params.summaryRows
    .filter((row) => row.value.trim().length > 0)
    .map((row) => `${row.label}: ${row.value}`)
    .join("\n");

  const text = [
    headline.toUpperCase(),
    "========================================",
    isQuote
      ? `Hi ${params.customerName.trim() || "there"}, thank you for submitting your project with ${brandName}. Our sales team has received your quote/order request and will follow up with you within 10 to 15 minutes.`
      : `Hi ${params.customerName.trim() || "there"}, thank you for contacting ${brandName}. Our sales team has received your inquiry and will connect with you within 10 to 15 minutes.`,
    "",
    textSummary ? `YOUR SUBMISSION SUMMARY:\n${textSummary}` : "",
    params.messageBody?.trim()
      ? `\n${params.messageLabel.toUpperCase()}:\n${params.messageBody.trim()}`
      : "",
    "",
    "Need to share additional files or details? Just reply directly to this email.",
    `Email: ${supportEmail} | Phone: ${supportPhone} | Web: ${siteUrl}`,
  ]
    .filter(Boolean)
    .join("\n");

  return { subject, html, text };
}
