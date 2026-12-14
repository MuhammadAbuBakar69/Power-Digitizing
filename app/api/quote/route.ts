import { NextResponse } from "next/server";
import { getSite } from "@/lib/tenant";
import {
  DEFAULT_PHONE,
  DEFAULT_SALES_EMAIL,
  DEFAULT_SITE_URL,
  buildCustomerConfirmationEmail,
  escapeHtml,
  getMailConfig,
  isValidEmail,
  sendInternalNotification,
  sendResendEmail,
  type ResendAttachment,
  type SendEmailResult,
} from "@/lib/mailer";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const formData = await request.formData();
    const name = String(formData.get("name") || "").trim();
    const email = String(formData.get("email") || "").trim();
    const phone = String(formData.get("phone") || "").trim();
    const category = String(formData.get("category") || "").trim();
    const quantity = String(formData.get("quantity") || "").trim();
    const zip = String(formData.get("zip") || "").trim();
    const details = String(formData.get("details") || "").trim();
    const file = formData.get("attachment") as File | null;

    const { resendKey, notificationEmail, destinationEmail, brandSender } =
      getMailConfig();

    let brandName = "Power Digitizing";
    let supportPhone = DEFAULT_PHONE;
    let siteUrl = DEFAULT_SITE_URL;
    try {
      const site = await getSite();
      brandName = site.name || brandName;
      supportPhone = site.contact.phone || supportPhone;
      const primaryDomain = site.domains.find((d) => !d.startsWith("*."));
      if (primaryDomain) siteUrl = `https://${primaryDomain}`;
    } catch {
      // Fallback to default brand values outside request header context
    }

    // Prepare attachment if uploaded and within safe serverless memory limits (under 3.5MB)
    const attachments: ResendAttachment[] = [];
    let attachmentNote = "";

    if (file && file.size > 0) {
      if (file.size <= 3.5 * 1024 * 1024) {
        try {
          const buffer = Buffer.from(await file.arrayBuffer());
          attachments.push({
            filename: file.name.replace(/[^a-zA-Z0-9._-]/g, "_"),
            content: buffer.toString("base64"),
          });
        } catch (fileErr) {
          console.warn("Attachment processing warning:", fileErr);
          attachmentNote = `File uploaded: ${file.name} (${Math.round(file.size / 1024)} KB) - Attachment conversion skipped.`;
        }
      } else {
        attachmentNote = `File uploaded: ${file.name} (${Math.round((file.size / (1024 * 1024)) * 10) / 10} MB) - Exceeds direct email gateway limit.`;
      }
    }

    const safeName = escapeHtml(name || "Not provided");
    const safeEmail = escapeHtml(email || "Not provided");
    const safePhone = escapeHtml(phone);
    const safeCategory = escapeHtml(category || "Custom Patches");
    const safeQuantity = escapeHtml(quantity || "Not specified");
    const safeZip = escapeHtml(zip || "Not provided");
    const safeDetails = escapeHtml(
      details || "No additional project notes provided."
    );
    const safeFileName = file ? escapeHtml(file.name) : "";

    const htmlContent = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 650px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff; color: #1e293b;">
        <div style="background: linear-gradient(135deg, #14263D 0%, #1e3a5f 100%); color: #ffffff; padding: 20px 24px; border-radius: 8px; margin-bottom: 24px;">
          <h2 style="margin: 0; font-size: 20px; font-weight: 700; color: #ffffff;">New Custom Patch Quote Request</h2>
          <p style="margin: 6px 0 0; font-size: 13px; color: #94a3b8;">${escapeHtml(brandName)} Customer Lead</p>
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
                file && file.size > 0
                  ? `<span style="display: inline-block; padding: 4px 10px; background: #ecfdf5; color: #047857; font-weight: 600; border-radius: 4px; font-size: 13px;">&#10003; ${safeFileName} (${Math.round(file.size / 1024)} KB)</span>`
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
          Sent from ${escapeHtml(brandName)} Platform &bull; Notification delivered to ${escapeHtml(notificationEmail)}
        </div>
      </div>
    `;

    const textContent = `
NEW CUSTOM PATCH QUOTE REQUEST
========================================
Customer Name: ${name || "Not provided"}
Customer Email: ${email || "Not provided"}
Phone Number: ${phone || "Not provided"}
Category: ${category || "Custom Patches"}
Quantity: ${quantity || "Not specified"}
Zip Code: ${zip || "Not provided"}
Artwork: ${file && file.size > 0 ? file.name : "None"} ${attachmentNote ? `(${attachmentNote})` : ""}

Project Notes:
${details || "No additional details provided."}
========================================
Reply directly to this email to contact the customer at ${email}
    `.trim();

    const subject = `New Quote Request: ${name || "Customer"} (${category || "Patches"})`;
    const defaultInternalSender =
      "Power Digitizing Quotes <onboarding@resend.dev>";

    const customerConfirmation = buildCustomerConfirmationEmail({
      kind: "quote",
      customerName: name,
      customerEmail: email,
      summaryRows: [
        { label: "Name", value: name || "Customer" },
        { label: "Email", value: email },
        { label: "Phone", value: phone },
        { label: "Category", value: category || "Custom Patches" },
        { label: "Quantity", value: quantity },
        { label: "Delivery Zip Code", value: zip },
        {
          label: "Artwork Attached",
          value: file && file.size > 0 ? file.name : "",
        },
      ],
      messageLabel: "Project Details",
      messageBody: details,
      brandName,
      supportEmail: destinationEmail || DEFAULT_SALES_EMAIL,
      supportPhone,
      siteUrl,
    });

    const [internalResult, customerResult]: [SendEmailResult, SendEmailResult] =
      await Promise.all([
        sendInternalNotification({
          resendKey,
          primarySender: brandSender,
          fallbackSender: defaultInternalSender,
          recipient: notificationEmail,
          replyTo: email || undefined,
          subject,
          html: htmlContent,
          text: textContent,
          attachments,
        }),
        isValidEmail(email)
          ? sendResendEmail({
              resendKey,
              from: brandSender,
              to: [email],
              replyTo: destinationEmail || DEFAULT_SALES_EMAIL,
              subject: customerConfirmation.subject,
              html: customerConfirmation.html,
              text: customerConfirmation.text,
            })
          : Promise.resolve({
              delivered: false,
              emailId: "",
              error: "Invalid or missing customer email",
            }),
      ]);

    if (!customerResult.delivered && customerResult.error) {
      console.warn(
        "Quote customer confirmation email failed:",
        customerResult.error
      );
    }

    return NextResponse.json({
      success: true,
      delivered: internalResult.delivered,
      recipient: notificationEmail,
      emailId: internalResult.emailId || undefined,
      warning: internalResult.delivered ? undefined : internalResult.error,
      customerConfirmation: {
        delivered: customerResult.delivered,
        from: brandSender,
        recipient: email || undefined,
        emailId: customerResult.emailId || undefined,
        warning: customerResult.delivered ? undefined : customerResult.error,
      },
    });
  } catch (error) {
    console.error("Quote API route error:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to process quote request",
      },
      { status: 500 }
    );
  }
}
