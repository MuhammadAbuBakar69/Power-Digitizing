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
  type SendEmailResult,
} from "@/lib/mailer";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const name = String(body.name || "").trim();
    const email = String(body.email || "").trim();
    const message = String(body.message || "").trim();
    const servicesList = Array.isArray(body.services)
      ? body.services.map((s: unknown) => String(s)).join(", ")
      : String(body.services || "General inquiry");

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

    const safeName = escapeHtml(name || "Not provided");
    const safeEmail = escapeHtml(email || "Not provided");
    const safeServices = escapeHtml(servicesList || "General inquiry");
    const safeMessage = escapeHtml(message || "No message content provided.");

    const htmlContent = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 650px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff; color: #1e293b;">
        <div style="background: linear-gradient(135deg, #14263D 0%, #1e3a5f 100%); color: #ffffff; padding: 20px 24px; border-radius: 8px; margin-bottom: 24px;">
          <h2 style="margin: 0; font-size: 20px; font-weight: 700; color: #ffffff;">New Contact Inquiry</h2>
          <p style="margin: 6px 0 0; font-size: 13px; color: #94a3b8;">${escapeHtml(brandName)} Website Contact Form</p>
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
          Sent from ${escapeHtml(brandName)} Platform &bull; Notification delivered to ${escapeHtml(notificationEmail)}
        </div>
      </div>
    `;

    const textContent = `
NEW CONTACT INQUIRY
========================================
Customer Name: ${name || "Not provided"}
Customer Email: ${email || "Not provided"}
Interested In: ${servicesList || "General inquiry"}

Message:
${message || "No message content provided."}
========================================
Reply directly to this email to contact ${email}
    `.trim();

    const subject = `New Contact Inquiry: ${name || "Customer"}`;
    const defaultInternalSender =
      "Power Digitizing Contact <onboarding@resend.dev>";

    const customerConfirmation = buildCustomerConfirmationEmail({
      kind: "contact",
      customerName: name,
      customerEmail: email,
      summaryRows: [
        { label: "Name", value: name || "Customer" },
        { label: "Email", value: email },
        { label: "Services Interested In", value: servicesList || "General inquiry" },
      ],
      messageLabel: "Your Message",
      messageBody: message,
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
        "Contact customer confirmation email failed:",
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
    console.error("Contact API route error:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to process contact message",
      },
      { status: 500 }
    );
  }
}
