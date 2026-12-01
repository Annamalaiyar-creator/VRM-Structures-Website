/**
 * Where website enquiries go. Every enquiry is (1) saved to the site's database through
 * the Express API (POST /api/submissions/<kind>, tables dbo.Inquiries / dbo.Quotes) and
 * (2) handed to the sales team on WhatsApp, pre-filled, with email as the alternative.
 * The database save is best-effort and never blocks the WhatsApp hand-off: if the API is
 * not running, the visitor still reaches the sales team.
 */
import { trackEvent } from "./analytics";

export const SALES_WHATSAPP = "919884309789";
export const SALES_EMAIL = "mms@vrmstructures.in";

export type EnquiryFields = Record<string, string | undefined>;

/** "Label: value" lines for every filled field. */
export function enquiryText(title: string, fields: EnquiryFields): string {
  const lines = Object.entries(fields)
    .filter(([, value]) => value && value.trim())
    .map(([label, value]) => `${label}: ${value!.trim()}`);
  return [`${title} (vrmstructures.in)`, "", ...lines].join("\n");
}

export function whatsappUrl(text: string, phone = SALES_WHATSAPP): string {
  return `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
}

export function mailtoUrl(subject: string, body: string, to = SALES_EMAIL): string {
  return `mailto:${to}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/** Opens WhatsApp with the enquiry pre-filled and records the lead. Returns the URL used. */
export function sendEnquiryViaWhatsApp(formName: string, text: string, phone = SALES_WHATSAPP): string {
  const url = whatsappUrl(text, phone);
  trackEvent("generate_lead", { form_name: formName, method: "whatsapp" });
  // No "noopener" feature here: with it, window.open always returns null, which would look
  // like a blocked popup and also send this page to WhatsApp. Cut the opener link instead.
  const opened = window.open(url, "_blank");
  if (opened) opened.opener = null;
  else window.location.href = url; // popup blocked: continue in this tab
  return url;
}

/**
 * Saves a submission to the database. Fire-and-forget: `keepalive` lets the request finish
 * even though WhatsApp opens at the same moment. Resolves to true when it was stored.
 */
export function saveSubmission(kind: "quote" | "inquiry" | "application", data: Record<string, unknown>): Promise<boolean> {
  const body = JSON.stringify({
    ...data,
    page: typeof window !== "undefined" ? window.location.pathname : undefined,
    submittedAt: new Date().toISOString(),
  });
  try {
    return fetch(`/api/submissions/${kind}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: body.length < 60000,
    })
      .then((response) => response.ok)
      .catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}
