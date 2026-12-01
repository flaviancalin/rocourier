// app/services/merchant-alerts.server.js — emails to the merchant when something needs a person:
// a parcel was refused / came back, the courier could not deliver, an automatic action failed.
// Opt-in per kind (Settings → Automatizări). Goes to alertEmail, else the sender email.
import { sendMail } from "./mail.server.js";
import { logActivity } from "./activity.server.js";
import { COURIER_LABELS } from "../utils/couriers.js";

const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export const alertRecipient = (settings) => (settings?.alertEmail || settings?.senderEmail || "").trim() || null;

// Which alert a courier status triggers, if the merchant turned it on
export function alertKindForStatus(settings, status) {
  if (status === "returned" && settings?.alertOnRefused) return "refused";
  if (status === "failed" && settings?.alertOnFailedDelivery) return "failed";
  return null;
}

const SUBJECT = {
  refused: (o) => `Colet refuzat / returnat: ${o.shopifyOrderName}`,
  failed: (o) => `Livrare eșuată: ${o.shopifyOrderName}`,
  automation: (o) => `Automatizare eșuată: ${o.shopifyOrderName}`,
};
const INTRO = {
  refused: "Curierul a marcat coletul ca refuzat sau returnat la expeditor.",
  failed: "Curierul nu a putut livra coletul (destinatar negăsit, adresă greșită sau telefon închis). Sună clientul ca să nu se întoarcă coletul.",
  automation: "O acțiune automată Picklo nu a reușit și trebuie făcută de mână.",
};

export function alertEmail(kind, order, { detail, shop } = {}) {
  const courier = COURIER_LABELS[order.courierType]?.name || order.courierType || "";
  const adminUrl = `https://admin.shopify.com/store/${String(shop || order.shop).replace(".myshopify.com", "")}/orders/${order.shopifyOrderId}`;
  const rows = [
    ["Comandă", order.shopifyOrderName],
    ["Client", [order.customerName, order.customerPhone].filter(Boolean).join(", ")],
    order.awbNumber ? ["AWB", `${order.awbNumber}${courier ? ` (${courier})` : ""}`] : null,
    order.codAmount > 0 ? ["Ramburs", `${Number(order.codAmount).toFixed(2)} RON`] : null,
    detail ? [kind === "automation" ? "Eroare" : "Detalii", detail] : null,
  ].filter(Boolean);
  const subject = SUBJECT[kind](order);
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#222;max-width:560px">
<p style="font-size:17px"><b>${esc(INTRO[kind])}</b></p>
<table style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#666">${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</table>
<p><a href="${esc(adminUrl)}" style="display:inline-block;background:#111;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Deschide comanda</a></p>
<p style="color:#888;font-size:12px">Primești acest email pentru că alertele sunt pornite în Picklo → Setări → Automatizări.</p></div>`;
  const text = [INTRO[kind], ...rows.map(([k, v]) => `${k}: ${v}`), `Comanda: ${adminUrl}`].join("\n");
  return { subject, html, text, fromName: "Picklo" };
}

// Never throws: an alert that can't go out is only logged
export async function sendMerchantAlert(settings, kind, order, opts = {}) {
  const to = alertRecipient(settings);
  if (!to) return { sent: false, reason: "no_recipient" };
  const r = await sendMail({ to, ...alertEmail(kind, order, opts) });
  await logActivity({ shop: order.shop, order, action: `alert_${kind}`,
    message: r.sent ? `Alertă trimisă pe email către ${to}` : `Alerta pe email nu s-a trimis: ${r.reason}`, actor: "alerts" }).catch(() => {});
  return r;
}
