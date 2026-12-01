// app/routes/api.invoice.js — invoices issued by hand from the admin.
//   POST { intent: "issue", orderId, dateMode, includeShipping, mentions, sendEmail }
//   POST { intent: "cancel" | "reverse", orderId }
//   POST { intent: "bulk-issue", orderIds: [], ...same options as issue }
//   GET  ?orderId=…  → the invoice PDF (SmartBill; the other providers give a public link)
import { json } from "@remix-run/node";
import { authenticate } from "../shopify.server.js";
import { prisma } from "../db.server.js";
import { issueInvoiceManually, undoInvoice, invoiceProviderConfig } from "../services/invoice.server.js";
import { smartbillGetInvoicePdf } from "../services/smartbill.server.js";

const BULK_MAX = 100;

const SKIP_TEXT = {
  already_invoiced: "Comanda are deja o factură activă",
  invoicing_off: "Niciun serviciu de facturare conectat (Setări → Facturare)",
  no_active_invoice: "Comanda nu are o factură activă",
  provider_unavailable: "Factura a fost emisă cu alt serviciu de facturare decât cel conectat acum",
};
const skipError = (r) => (r?.skipped ? SKIP_TEXT[r.skipped] || r.skipped : null);

function pickOptions(body, actor) {
  return {
    dateMode: body.dateMode === "order" ? "order" : "today",
    includeShipping: body.includeShipping !== false,
    mentions: typeof body.mentions === "string" ? body.mentions : "",
    sendEmail: !!body.sendEmail,
    actor,
  };
}

export async function action({ request }) {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;
  const actor = session.onlineAccessInfo?.associated_user?.email || "staff";
  const body = await request.json().catch(() => ({}));

  try {
    switch (body.intent) {
      case "issue": {
        const order = await prisma.order.findFirst({ where: { shop, id: String(body.orderId || "") } });
        if (!order) return json({ error: "Comanda nu există" }, { status: 404 });
        const r = await issueInvoiceManually(admin, shop, order, pickOptions(body, actor));
        if (r.skipped) return json({ error: skipError(r) }, { status: 400 });
        return json({ ok: true, invoice: r });
      }
      case "cancel":
      case "reverse": {
        const order = await prisma.order.findFirst({ where: { shop, id: String(body.orderId || "") } });
        if (!order) return json({ error: "Comanda nu există" }, { status: 404 });
        const r = await undoInvoice(shop, order, body.intent, actor);
        if (r.skipped) return json({ error: skipError(r) }, { status: 400 });
        return json({ ok: true, ...r });
      }
      case "bulk-issue": {
        const ids = (Array.isArray(body.orderIds) ? body.orderIds : []).map(String).slice(0, BULK_MAX);
        if (!ids.length) return json({ error: "Nicio comandă selectată" }, { status: 400 });
        const orders = await prisma.order.findMany({ where: { shop, id: { in: ids } } });
        const opts = pickOptions(body, actor);
        const results = [];
        // One at a time: invoice numbers come out in order and the provider isn't flooded
        for (const order of orders) {
          const name = order.shopifyOrderName;
          if (order.invoiceNumber && !["cancelled", "reversed"].includes(order.invoiceStatus)) {
            results.push({ id: order.id, name, skipped: true, message: `${order.invoiceSeries || ""}${order.invoiceNumber} există deja` });
            continue;
          }
          try {
            const r = await issueInvoiceManually(admin, shop, order, opts);
            if (r.skipped) results.push({ id: order.id, name, skipped: true, message: skipError(r) });
            else results.push({ id: order.id, name, ok: true, number: `${r.series}${r.number}` });
            if (r.skipped === "invoicing_off") break;
          } catch (e) {
            results.push({ id: order.id, name, error: e.message });
          }
        }
        return json({
          ok: true, results,
          issued: results.filter((r) => r.ok).length,
          skipped: results.filter((r) => r.skipped).length,
          failed: results.filter((r) => r.error).length,
        });
      }
      default:
        return json({ error: "Acțiune necunoscută" }, { status: 400 });
    }
  } catch (e) {
    console.error("Invoice action error:", e);
    return json({ error: e.message }, { status: 500 });
  }
}

export async function loader({ request }) {
  const { session } = await authenticate.admin(request);
  const orderId = new URL(request.url).searchParams.get("orderId") || "";
  const order = await prisma.order.findFirst({ where: { shop: session.shop, id: orderId } });
  if (!order?.invoiceNumber) return new Response("Comanda nu are factură", { status: 404 });
  if (order.invoiceProvider !== "smartbill") {
    return order.invoiceUrl ? json({ url: order.invoiceUrl }) : new Response("Link indisponibil", { status: 404 });
  }
  const settings = await prisma.shopSettings.findUnique({ where: { shop: session.shop } });
  const cfg = invoiceProviderConfig(settings);
  if (cfg?.provider !== "smartbill") return new Response("SmartBill nu mai e conectat", { status: 400 });
  try {
    const pdf = await smartbillGetInvoicePdf({ ...cfg.creds, series: order.invoiceSeries, number: order.invoiceNumber });
    const name = `Factura_${order.invoiceSeries}${order.invoiceNumber}.pdf`.replace(/[^\w.-]/g, "_");
    return new Response(pdf, {
      headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${name}"`, "Content-Length": String(pdf.length) },
    });
  } catch (e) {
    return new Response(e.message, { status: 502 });
  }
}
