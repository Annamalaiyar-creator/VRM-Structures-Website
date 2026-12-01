/**
 * Where website enquiries go: the visitor's message opens in WhatsApp, pre-filled for
 * VRM's sales number (one tap to send), with email as the alternative.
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
