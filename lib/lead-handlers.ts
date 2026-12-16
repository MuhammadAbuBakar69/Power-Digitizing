import { z } from "zod";
import {
  PUBLIC_API_METHODS,
  PROTECTED_PREFIXES,
  applySecurityHeaders,
  authenticateAdminRequest,
  authorizeUserScope,
  extractClientIp,
  findForbiddenResourceFields,
  isTrustedRequestOrigin,
} from "./access-control";
import {
  DEFAULT_PHONE,
  DEFAULT_SALES_EMAIL,
  DEFAULT_SITE_URL,
  buildCustomerConfirmationEmail,
  escapeHtml,
  getMailConfig,
  sendInternalNotification,
  sendResendEmail,
  type ResendAttachment,
  type SendEmailResult,
} from "./mailer";
import { hasPermission } from "./users";
import { validateUploadedFile, type ValidatedUpload } from "./file-security";
import {
  FORBIDDEN_OBJECT_KEYS,
  findUnsafeQueryKeys,
  parseStrictQueryParams,
} from "./query-security";
import {
  MAX_JSON_BODY_BYTES,
  MAX_UPLOAD_BODY_BYTES,
  checkDistributedRateLimit,
  readBoundedFormData,
  readBoundedJsonBody,
  uploadConcurrencyLimiter,
} from "./request-guards";

export interface BrandContext {
  brandName: string;
  supportPhone: string;
  siteUrl: string;
  allowedDomains: string[];
}

const DEFAULT_BRAND_CONTEXT: BrandContext = {
  brandName: "Power Digitizing",
  supportPhone: DEFAULT_PHONE,
  siteUrl: DEFAULT_SITE_URL,
  allowedDomains: ["powerdigitizing.com", "*.powerdigitizing.com", "theamericanpatches.com", "*.theamericanpatches.com"],
};

const MAX_EMAIL_ATTACHMENT_BYTES = 3.5 * 1024 * 1024;

const contactSchema = z
  .object({
    name: z.string().trim().min(1, "Name is required.").max(120, "Name is too long."),
    email: z.string().trim().email("A valid email address is required.").max(254),
    message: z.string().trim().min(1, "Message is required.").max(5000, "Message is too long."),
    services: z
      .union([
        z.array(z.string().trim().min(1).max(100)).max(15),
        z.string().trim().max(300),
      ])
      .optional(),
  })
  .strict();

const quoteSchema = z
  .object({
    name: z.string().trim().min(1, "Name is required.").max(120, "Name is too long."),
    email: z.string().trim().email("A valid email address is required.").max(254),
    phone: z.string().trim().max(40).optional().default(""),
    category: z.string().trim().max(100).optional().default(""),
    quantity: z
      .string()
      .trim()
      .max(12)
      .refine(
        (val) => {
          if (!val) return true;
          if (!/^\d+$/.test(val)) return false;
          const n = Number(val);
          return Number.isSafeInteger(n) && n >= 1 && n <= 100000;
        },
        { message: "Quantity must be a positive whole number between 1 and 100,000." }
      )
      .optional()
      .default(""),
    zip: z.string().trim().max(20).optional().default(""),
    details: z.string().trim().max(5000).optional().default(""),
  })
  .strict();

function jsonResponse(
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
  return applySecurityHeaders(res);
}

async function guardPublicSubmission(
  request: Request,
  scope: "contact" | "quote",
  allowedDomains: readonly string[]
): Promise<Response | null> {
  if (request.method.toUpperCase() !== "POST") {
    return jsonResponse(
      { success: false, error: "Method not allowed." },
      405,
      { Allow: "POST" }
    );
  }

  if (!isTrustedRequestOrigin(request.headers, allowedDomains)) {
    return jsonResponse(
      { success: false, error: "Cross-origin requests are not allowed." },
      403
    );
  }

  // Block simple-CORS HTML <form> submissions targeting JSON endpoints
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (
    scope === "contact" &&
    (contentType.includes("text/plain") ||
      contentType.includes("application/x-www-form-urlencoded"))
  ) {
    return jsonResponse(
      { success: false, error: "Unsupported Content-Type for contact submission." },
      415
    );
  }

  const clientIp = extractClientIp(request.headers);
  const rate = await checkDistributedRateLimit(`${scope}:${clientIp}`, 10, 60_000);
  if (!rate.allowed) {
    return jsonResponse(
      {
        success: false,
        error: "Too many requests. Please wait a minute and try again.",
      },
      429,
      { "Retry-After": String(rate.retryAfterSeconds) }
    );
  }

  return null;
}

export async function handleContactPost(
  request: Request,
  brand: BrandContext = DEFAULT_BRAND_CONTEXT
): Promise<Response> {
  const blocked = await guardPublicSubmission(request, "contact", brand.allowedDomains);
  if (blocked) return blocked;

  try {
    const bodyRead = await readBoundedJsonBody(request, MAX_JSON_BODY_BYTES);
    if (!bodyRead.ok) {
      return jsonResponse(
        { success: false, error: bodyRead.error },
        bodyRead.status
      );
    }
    const rawBody = bodyRead.data;

    const forbidden = findForbiddenResourceFields(Object.keys(rawBody));
    if (forbidden.length > 0) {
      return jsonResponse(
        {
          success: false,
          error: "Forbidden resource identifier or privilege parameter.",
        },
        403
      );
    }

    if (findUnsafeQueryKeys(rawBody).length > 0) {
      return jsonResponse(
        {
          success: false,
          error: "Request contains disallowed operator or prototype keys.",
        },
        400
      );
    }

    const parsed = contactSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonResponse(
        {
          success: false,
          error: parsed.error.issues[0]?.message || "Invalid form input.",
        },
        400
      );
    }

    const { name, email, message, services } = parsed.data;
    const servicesList = Array.isArray(services)
      ? services.join(", ") || "General inquiry"
      : services || "General inquiry";

    const { resendKey, notificationEmail, destinationEmail, brandSender } =
      getMailConfig();

    const safeName = escapeHtml(name);
    const safeEmail = escapeHtml(email);
    const safeServices = escapeHtml(servicesList);
    const safeMessage = escapeHtml(message);

    const htmlContent = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 650px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff; color: #1e293b;">
        <div style="background: linear-gradient(135deg, #14263D 0%, #1e3a5f 100%); color: #ffffff; padding: 20px 24px; border-radius: 8px; margin-bottom: 24px;">
          <h2 style="margin: 0; font-size: 20px; font-weight: 700; color: #ffffff;">New Contact Inquiry</h2>
          <p style="margin: 6px 0 0; font-size: 13px; color: #94a3b8;">${escapeHtml(brand.brandName)} Website Contact Form</p>
        </div>

        <table style="width: 100%; border-collapse: collapse; font-size: 14px; margin-bottom: 24px;">
          <tr>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; font-weight: 600; color: #64748b; width: 140px;">Customer Name:</td>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; font-weight: 600; color: #0f172a;">${safeName}</td>
          </tr>
          <tr>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; font-weight: 600; color: #64748b;">Customer Email:</td>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9;">
              <a href="mailto:${safeEmail}" style="color: #2563eb; font-weight: 600; text-decoration: underline;">${safeEmail}</a>
            </td>
          </tr>
          <tr>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; font-weight: 600; color: #64748b;">Interested In:</td>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; color: #0f172a; font-weight: 600;">${safeServices}</td>
          </tr>
          <tr>
            <td style="padding: 14px 0 6px; font-weight: 600; color: #64748b; vertical-align: top;">Message:</td>
            <td style="padding: 14px 0 6px; color: #1e293b; line-height: 1.6; white-space: pre-wrap;">${safeMessage}</td>
          </tr>
        </table>

        <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px 18px; margin-top: 16px;">
          <p style="margin: 0; font-size: 13px; color: #475569;">
            <strong>Fast Reply:</strong> Reply directly to this email to contact ${safeName} at <a href="mailto:${safeEmail}" style="color: #2563eb;">${safeEmail}</a>.
          </p>
        </div>

        <div style="margin-top: 24px; padding-top: 16px; border-top: 1px solid #f1f5f9; font-size: 11px; color: #94a3b8; text-align: center;">
          Sent from ${escapeHtml(brand.brandName)} Platform &bull; Notification delivered to ${escapeHtml(notificationEmail)}
        </div>
      </div>
    `;

    const textContent = `
NEW CONTACT INQUIRY
========================================
Customer Name: ${name}
Customer Email: ${email}
Interested In: ${servicesList}

Message:
${message}
========================================
Reply directly to this email to contact ${email}
    `.trim();

    const subject = `New Contact Inquiry: ${name}`;
    const defaultInternalSender =
      "Power Digitizing Contact <onboarding@resend.dev>";

    const customerConfirmation = buildCustomerConfirmationEmail({
      kind: "contact",
      customerName: name,
      customerEmail: email,
      summaryRows: [
        { label: "Name", value: name },
        { label: "Email", value: email },
        { label: "Services Interested In", value: servicesList },
      ],
      messageLabel: "Your Message",
      messageBody: message,
      brandName: brand.brandName,
      supportEmail: destinationEmail || DEFAULT_SALES_EMAIL,
      supportPhone: brand.supportPhone,
      siteUrl: brand.siteUrl,
    });

    const [internalResult, customerResult]: [SendEmailResult, SendEmailResult] =
      await Promise.all([
        sendInternalNotification({
          resendKey,
          primarySender: brandSender,
          fallbackSender: defaultInternalSender,
          recipient: notificationEmail,
          replyTo: email,
          subject,
          html: htmlContent,
          text: textContent,
        }),
        sendResendEmail({
          resendKey,
          from: brandSender,
          to: [email],
          replyTo: destinationEmail || DEFAULT_SALES_EMAIL,
          subject: customerConfirmation.subject,
          html: customerConfirmation.html,
          text: customerConfirmation.text,
        }),
      ]);

    if (!customerResult.delivered && customerResult.error) {
      console.warn(
        "Contact customer confirmation email failed:",
        customerResult.error
      );
    }

    return jsonResponse({
      success: true,
      delivered: internalResult.delivered,
      customerConfirmation: {
        delivered: customerResult.delivered,
      },
    });
  } catch (error) {
    console.error("Contact API route error:", error);
    return jsonResponse(
      { success: false, error: "Failed to process contact message." },
      500
    );
  }
}

export async function handleQuotePost(
  request: Request,
  brand: BrandContext = DEFAULT_BRAND_CONTEXT
): Promise<Response> {
  const blocked = await guardPublicSubmission(request, "quote", brand.allowedDomains);
  if (blocked) return blocked;

  const releaseSlot = uploadConcurrencyLimiter.tryAcquire();
  if (!releaseSlot) {
    return jsonResponse(
      { success: false, error: "Quote intake workers are busy. Please retry shortly." },
      503,
      { "Retry-After": "2" }
    );
  }

  try {
    const formRead = await readBoundedFormData(request, MAX_UPLOAD_BODY_BYTES);
    if (!formRead.ok) {
      return jsonResponse(
        { success: false, error: formRead.error },
        formRead.status
      );
    }
    const formData = formRead.formData;

    const forbidden = findForbiddenResourceFields(formData.keys());
    if (forbidden.length > 0) {
      return jsonResponse(
        {
          success: false,
          error: "Forbidden resource identifier or privilege parameter.",
        },
        403
      );
    }

    for (const key of formData.keys()) {
      if (FORBIDDEN_OBJECT_KEYS.has(key) || key.startsWith("$") || key.includes(".")) {
        return jsonResponse(
          {
            success: false,
            error: "Form contains disallowed operator or prototype keys.",
          },
          400
        );
      }
    }

    const parsed = quoteSchema.safeParse({
      name: String(formData.get("name") || ""),
      email: String(formData.get("email") || ""),
      phone: String(formData.get("phone") || ""),
      category: String(formData.get("category") || ""),
      quantity: String(formData.get("quantity") || ""),
      zip: String(formData.get("zip") || ""),
      details: String(formData.get("details") || ""),
    });

    if (!parsed.success) {
      return jsonResponse(
        {
          success: false,
          error: parsed.error.issues[0]?.message || "Invalid quote input.",
        },
        400
      );
    }

    const { name, email, phone, category, quantity, zip, details } = parsed.data;
    const rawAttachment = formData.get("attachment");
    const file =
      rawAttachment && typeof rawAttachment === "object" && "arrayBuffer" in rawAttachment
        ? (rawAttachment as File)
        : null;

    let validatedUpload: ValidatedUpload | null = null;
    if (file && file.size > 0) {
      const check = await validateUploadedFile(file);
      if (!check.ok) {
        return jsonResponse(
          { success: false, error: check.error },
          check.status
        );
      }
      validatedUpload = check.file;
    }

    const { resendKey, notificationEmail, destinationEmail, brandSender } =
      getMailConfig();

    const attachments: ResendAttachment[] = [];
    let attachmentNote = "";

    if (validatedUpload) {
      if (validatedUpload.sizeBytes <= MAX_EMAIL_ATTACHMENT_BYTES) {
        attachments.push({
          filename: validatedUpload.safeFilename,
          content: Buffer.from(validatedUpload.bytes).toString("base64"),
        });
      } else {
        attachmentNote = `File uploaded: ${validatedUpload.safeFilename} (${Math.round((validatedUpload.sizeBytes / (1024 * 1024)) * 10) / 10} MB) - Exceeds direct email gateway limit.`;
      }
    }

    const safeName = escapeHtml(name);
    const safeEmail = escapeHtml(email);
    const safePhone = escapeHtml(phone);
    const safeCategory = escapeHtml(category || "Custom Patches");
    const safeQuantity = escapeHtml(quantity || "Not specified");
    const safeZip = escapeHtml(zip || "Not provided");
    const safeDetails = escapeHtml(
      details || "No additional project notes provided."
    );
    const safeFileName = validatedUpload ? escapeHtml(validatedUpload.safeFilename) : "";

    const htmlContent = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 650px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff; color: #1e293b;">
        <div style="background: linear-gradient(135deg, #14263D 0%, #1e3a5f 100%); color: #ffffff; padding: 20px 24px; border-radius: 8px; margin-bottom: 24px;">
          <h2 style="margin: 0; font-size: 20px; font-weight: 700; color: #ffffff;">New Custom Patch Quote Request</h2>
          <p style="margin: 6px 0 0; font-size: 13px; color: #94a3b8;">${escapeHtml(brand.brandName)} Customer Lead</p>
        </div>

        <table style="width: 100%; border-collapse: collapse; font-size: 14px; margin-bottom: 24px;">
          <tr>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; font-weight: 600; color: #64748b; width: 160px;">Customer Name:</td>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; font-weight: 600; color: #0f172a;">${safeName}</td>
          </tr>
          <tr>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; font-weight: 600; color: #64748b;">Customer Email:</td>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9;">
              <a href="mailto:${safeEmail}" style="color: #2563eb; font-weight: 600; text-decoration: underline;">${safeEmail}</a>
            </td>
          </tr>
          <tr>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; font-weight: 600; color: #64748b;">Phone Number:</td>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; color: #0f172a;">
              ${safePhone ? `<a href="tel:${safePhone}" style="color: #0f172a; text-decoration: none;">${safePhone}</a>` : "Not provided"}
            </td>
          </tr>
          <tr>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; font-weight: 600; color: #64748b;">Product Category:</td>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; color: #0f172a; font-weight: 600;">${safeCategory}</td>
          </tr>
          <tr>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; font-weight: 600; color: #64748b;">Quantity:</td>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; color: #0f172a;">${safeQuantity}</td>
          </tr>
          <tr>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; font-weight: 600; color: #64748b;">Delivery Zip Code:</td>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; color: #0f172a;">${safeZip}</td>
          </tr>
          <tr>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9; font-weight: 600; color: #64748b;">Artwork / Reference:</td>
            <td style="padding: 12px 0; border-bottom: 1px solid #f1f5f9;">
              ${
                validatedUpload
                  ? `<span style="display: inline-block; padding: 4px 10px; background: #ecfdf5; color: #047857; font-weight: 600; border-radius: 4px; font-size: 13px;">&#10003; ${safeFileName} (${Math.round(validatedUpload.sizeBytes / 1024)} KB)</span>`
                  : "<span style='color: #94a3b8;'>No file attached</span>"
              }
              ${attachmentNote ? `<p style="margin: 4px 0 0; font-size: 12px; color: #f59e0b;">${escapeHtml(attachmentNote)}</p>` : ""}
            </td>
          </tr>
          <tr>
            <td style="padding: 14px 0 6px; font-weight: 600; color: #64748b; vertical-align: top;">Project Notes:</td>
            <td style="padding: 14px 0 6px; color: #1e293b; line-height: 1.6; white-space: pre-wrap;">${safeDetails}</td>
          </tr>
        </table>

        <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px 18px; margin-top: 16px;">
          <p style="margin: 0; font-size: 13px; color: #475569;">
            <strong>Fast Reply:</strong> Reply directly to this email to contact the customer at <a href="mailto:${safeEmail}" style="color: #2563eb;">${safeEmail}</a>.
          </p>
        </div>

        <div style="margin-top: 24px; padding-top: 16px; border-top: 1px solid #f1f5f9; font-size: 11px; color: #94a3b8; text-align: center;">
          Sent from ${escapeHtml(brand.brandName)} Platform &bull; Notification delivered to ${escapeHtml(notificationEmail)}
        </div>
      </div>
    `;

    const textContent = `
NEW CUSTOM PATCH QUOTE REQUEST
========================================
Customer Name: ${name}
Customer Email: ${email}
Phone Number: ${phone || "Not provided"}
Category: ${category || "Custom Patches"}
Quantity: ${quantity || "Not specified"}
Zip Code: ${zip || "Not provided"}
Artwork: ${validatedUpload ? validatedUpload.safeFilename : "None"} ${attachmentNote ? `(${attachmentNote})` : ""}

Project Notes:
${details || "No additional details provided."}
========================================
Reply directly to this email to contact the customer at ${email}
    `.trim();

    const subject = `New Quote Request: ${name} (${category || "Patches"})`;
    const defaultInternalSender =
      "Power Digitizing Quotes <onboarding@resend.dev>";

    const customerConfirmation = buildCustomerConfirmationEmail({
      kind: "quote",
      customerName: name,
      customerEmail: email,
      summaryRows: [
        { label: "Name", value: name },
        { label: "Email", value: email },
        { label: "Phone", value: phone },
        { label: "Category", value: category || "Custom Patches" },
        { label: "Quantity", value: quantity },
        { label: "Delivery Zip Code", value: zip },
        {
          label: "Artwork Attached",
          value: validatedUpload ? validatedUpload.safeFilename : "",
        },
      ],
      messageLabel: "Project Details",
      messageBody: details,
      brandName: brand.brandName,
      supportEmail: destinationEmail || DEFAULT_SALES_EMAIL,
      supportPhone: brand.supportPhone,
      siteUrl: brand.siteUrl,
    });

    const [internalResult, customerResult]: [SendEmailResult, SendEmailResult] =
      await Promise.all([
        sendInternalNotification({
          resendKey,
          primarySender: brandSender,
          fallbackSender: defaultInternalSender,
          recipient: notificationEmail,
          replyTo: email,
          subject,
          html: htmlContent,
          text: textContent,
          attachments,
        }),
        sendResendEmail({
          resendKey,
          from: brandSender,
          to: [email],
          replyTo: destinationEmail || DEFAULT_SALES_EMAIL,
          subject: customerConfirmation.subject,
          html: customerConfirmation.html,
          text: customerConfirmation.text,
        }),
      ]);

    if (!customerResult.delivered && customerResult.error) {
      console.warn(
        "Quote customer confirmation email failed:",
        customerResult.error
      );
    }

    return jsonResponse({
      success: true,
      delivered: internalResult.delivered,
      customerConfirmation: {
        delivered: customerResult.delivered,
      },
    });
  } catch (error) {
    console.error("Quote API route error:", error);
    return jsonResponse(
      { success: false, error: "Failed to process quote request." },
      500
    );
  } finally {
    releaseSlot();
  }
}

/**
 * Server-enforced administrative audit endpoint.
 * Performs independent authentication + admin role authorization regardless
 * of whether Edge Middleware ran.
 */
export async function handleAdminAuditGet(request: Request): Promise<Response> {
  if (request.method.toUpperCase() !== "GET") {
    return jsonResponse(
      { success: false, error: "Method not allowed." },
      405,
      { Allow: "GET" }
    );
  }

  const auth = await authenticateAdminRequest(request.headers);
  if (!auth.authenticated || !auth.authorized) {
    return jsonResponse(
      { success: false, error: auth.reason },
      auth.status
    );
  }

  if (!hasPermission(auth.principal, "admin:audit:read")) {
    return jsonResponse(
      { success: false, error: "Insufficient role permissions." },
      403
    );
  }

  const parsedQuery = parseStrictQueryParams(request.url, {
    tenantId: z.string().trim().min(1).max(64).optional(),
    userId: z.string().trim().min(1).max(64).optional(),
  });
  if (!parsedQuery.ok) {
    return jsonResponse(
      { success: false, error: parsedQuery.error },
      parsedQuery.status
    );
  }

  const requestedTenantId = parsedQuery.data.tenantId;
  const requestedUserId = parsedQuery.data.userId ?? auth.principal.sub;
  const scopeDecision = authorizeUserScope(
    auth.principal,
    requestedUserId,
    requestedTenantId
  );
  if (!scopeDecision.allowed) {
    return jsonResponse(
      { success: false, error: scopeDecision.reason },
      scopeDecision.status
    );
  }

  return jsonResponse({
    success: true,
    principal: {
      sub: auth.principal.sub,
      role: auth.principal.role,
    },
    authMethod: auth.method,
    accessPolicy: {
      defaultDecision: "deny",
      publicApiRoutes: Object.keys(PUBLIC_API_METHODS),
      protectedPrefixes: PROTECTED_PREFIXES,
    },
  });
}
