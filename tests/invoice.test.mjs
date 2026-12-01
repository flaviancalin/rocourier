// Manual invoicing: options on the invoice, one invoice per order, storno and a new invoice
// after it — SmartBill API mocked, database = picklo_test. Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { applyInvoiceOptions, invoiceSetup } from "../app/services/invoice.server.js";
import { smartbillCreateInvoice } from "../app/services/smartbill.server.js";
import { buildFgoInvoice, buildFgoInvoiceV2 } from "../app/services/fgo.server.js";

const orderData = {
  shopifyOrderName: "#1042", orderDate: "2026-11-20", customerName: "Ana Pop", customerEmail: "ana@example.com",
  shippingAddress1: "Str. Lungă 1", shippingCity: "Cluj-Napoca", shippingCounty: "Cluj", shippingCountry: "Romania",
  shippingTotal: 19.99, lineItems: [{ name: "Cremă", sku: "CR-1", quantity: 2, unitPrice: 50 }],
};

function mockFetch(handler) {
  const calls = [], original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method: init.method || "GET", body });
    const [status, json] = handler(String(url), body);
    return new Response(JSON.stringify(json), { status, headers: { "Content-Type": "application/json" } });
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test("options: shipping off, date, mentions, email", () => {
  const o = applyInvoiceOptions(orderData, { includeShipping: false, issueDate: "2026-11-20", mentions: "  Mulțumim!  ", sendEmail: true });
  assert.equal(o.shippingTotal, 0);
  assert.equal(o.issueDate, "2026-11-20");
  assert.equal(o.mentions, "Mulțumim!");
  assert.equal(o.sendEmail, true);
  const d = applyInvoiceOptions(orderData, { issueDate: "20.11.2026", mentions: "" });
  assert.equal(d.shippingTotal, 19.99);
  assert.equal(d.issueDate, undefined);
  assert.equal(d.mentions, undefined);
  assert.equal(orderData.shippingTotal, 19.99, "input not mutated");
});

test("SmartBill body carries the date, mentions and sendEmail; no transport line when excluded", async () => {
  const m = mockFetch(() => [200, { series: "PCK", number: "0007" }]);
  try {
    const order = applyInvoiceOptions(orderData, { includeShipping: false, issueDate: "2026-11-20", mentions: "Livrare cu Sameday", sendEmail: true });
    const r = await smartbillCreateInvoice({ email: "e", token: "t", cif: "RO1", series: "PCK", tva: "21", currency: "RON", order });
    assert.deepEqual(r, { series: "PCK", number: "0007", url: null });
    const b = m.calls[0].body;
    assert.equal(b.issueDate, "2026-11-20");
    assert.equal(b.dueDate, "2026-11-20");
    assert.equal(b.mentions, "Livrare cu Sameday");
    assert.equal(b.sendEmail, true);
    assert.equal(b.client.email, "ana@example.com");
    assert.deepEqual(b.products.map((p) => p.name), ["Cremă"]);
    // defaults: today, "Comanda Shopify #…", transport line, no email
    await smartbillCreateInvoice({ email: "e", token: "t", cif: "RO1", series: "PCK", tva: "21", order: orderData });
    const d = m.calls[1].body;
    assert.equal(d.issueDate, new Date().toISOString().slice(0, 10));
    assert.equal(d.mentions, "Comanda Shopify #1042");
    assert.equal(d.sendEmail, undefined);
    assert.deepEqual(d.products.map((p) => p.name), ["Cremă", "Transport"]);
  } finally { m.restore(); }
});

test("FGO v1 and v2 use the chosen date and text", () => {
  const order = applyInvoiceOptions(orderData, { issueDate: "2026-11-20", mentions: "Text" });
  const v1 = buildFgoInvoice({ cui: "1", privateKey: "k", series: "F", tva: "21", order });
  assert.equal(v1.DataEmitere, "2026-11-20");
  assert.equal(v1.Text, "Text");
  const v2 = buildFgoInvoiceV2({ series: "F", tva: "21", order });
  assert.equal(v2.data_emitere, "2026-11-20");
  assert.equal(v2.text, "Text");
});

test("setup exposes provider and series, never credentials", () => {
  const s = invoiceSetup({ shop: "x.myshopify.com", invoiceProvider: "smartbill", smartbillEnabled: true, smartbillEmail: "a@b.ro", smartbillToken: "SECRET", smartbillSeries: "PCK", autoInvoiceOnFulfill: true });
  assert.deepEqual(s, { enabled: true, provider: "smartbill", providerName: "SmartBill", series: "PCK", auto: "fulfill" });
  assert.ok(!JSON.stringify(s).includes("SECRET"));
  assert.deepEqual(invoiceSetup({ invoiceProvider: "smartbill", smartbillEnabled: false }), { enabled: false });
});

test("one invoice per order; storno; automations never re-invoice, the merchant can", async () => {
  const { prisma } = await import("../app/db.server.js");
  const { issueInvoice, undoInvoice } = await import("../app/services/invoice.server.js");
  const shop = `invoice-test-${Date.now()}.myshopify.com`;
  let n = 0;
  const m = mockFetch((url) => url.includes("/invoice/reverse") ? [200, { series: "PCK", number: "S1" }]
    : [200, { series: "PCK", number: String(++n).padStart(4, "0") }]);
  try {
    await prisma.shopSettings.create({ data: { shop, invoiceProvider: "smartbill", smartbillEnabled: true, smartbillEmail: "e@x.ro", smartbillToken: "t", smartbillCompanyCIF: "RO1", smartbillSeries: "PCK" } });
    let order = await prisma.order.create({ data: { shop, shopifyOrderId: "555", shopifyOrderName: "#1042" } });

    const first = await issueInvoice(shop, order, orderData, { actor: "ana@shop.ro", sendEmail: true });
    assert.equal(`${first.series}${first.number}`, "PCK0001");
    assert.deepEqual(first.emailed, { sent: true, by: "smartbill" });
    order = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(order.invoiceStatus, "issued");

    assert.deepEqual(await issueInvoice(shop, order, orderData, { reissue: true }), { skipped: "already_invoiced" });
    assert.equal(m.calls.filter((c) => c.url.includes("/invoice/v2")).length, 1);

    await undoInvoice(shop, order, "reverse", "ana@shop.ro");
    order = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(order.invoiceStatus, "reversed");
    assert.equal(order.invoiceReverseNumber, "PCKS1");

    assert.deepEqual(await issueInvoice(shop, order, orderData), { skipped: "already_invoiced" }, "automation after storno");
    const again = await issueInvoice(shop, order, orderData, { reissue: true, actor: "ana@shop.ro" });
    assert.equal(again.number, "0002");
    order = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(order.invoiceStatus, "issued");
    assert.equal(order.invoiceReverseNumber, null);

    const log = await prisma.activityLog.findMany({ where: { shop }, orderBy: { createdAt: "asc" } });
    assert.deepEqual(log.map((l) => [l.action, l.actor]), [["invoice_issued", "ana@shop.ro"], ["invoice_reversed", "ana@shop.ro"], ["invoice_issued", "ana@shop.ro"]]);
  } finally {
    m.restore();
    await prisma.activityLog.deleteMany({ where: { shop } });
    await prisma.order.deleteMany({ where: { shop } });
    await prisma.shopSettings.deleteMany({ where: { shop } });
  }
});
