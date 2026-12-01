// Shopify delivery sync, fulfil on pickup, merchant alerts, restock choice, AWB COD defaults.
// Shopify Admin and Resend are faked; database = picklo_test. Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { fulfillmentEventStatus, createFulfillmentEvent } from "../app/services/fulfillment.server.js";
import { cancelShopifyOrder } from "../app/services/shopify-orders.server.js";
import { alertKindForStatus, alertEmail, alertRecipient, sendMerchantAlert } from "../app/services/merchant-alerts.server.js";
import { onShipmentStatusChanged } from "../app/services/automations.server.js";
import { defaultCodAmount, defaultPayer, awbDefaults } from "../app/utils/cod.js";
import { shippingChargedFor } from "../app/models/order.server.js";

// Fake Admin GraphQL client: answers by matching the operation text
function fakeAdmin(routes) {
  const calls = [];
  return {
    calls,
    graphql: async (query, { variables } = {}) => {
      calls.push({ query, variables });
      const hit = routes.find(([re]) => re.test(query));
      return { json: async () => (hit ? hit[1](variables) : { data: {} }) };
    },
  };
}

const order = {
  id: "o1", shop: "alerts-test.myshopify.com", shopifyOrderId: "5001", shopifyOrderName: "#1050", customerName: "Ana Pop",
  customerPhone: "0722000000", awbNumber: "AWB123", courierType: "sameday", codAmount: 149.49, shippingMethod: "home_delivery",
};

test("courier status → Shopify fulfillment event", () => {
  assert.equal(fulfillmentEventStatus("picked_up"), "CARRIER_PICKED_UP");
  assert.equal(fulfillmentEventStatus("in_transit"), "IN_TRANSIT");
  assert.equal(fulfillmentEventStatus("out_for_delivery", "home_delivery"), "OUT_FOR_DELIVERY");
  assert.equal(fulfillmentEventStatus("out_for_delivery", "pickup_point"), "READY_FOR_PICKUP");
  assert.equal(fulfillmentEventStatus("delivered"), "DELIVERED");
  assert.equal(fulfillmentEventStatus("failed"), "ATTEMPTED_DELIVERY");
  assert.equal(fulfillmentEventStatus("returned"), "FAILURE");
  assert.equal(fulfillmentEventStatus("generated"), null);
});

test("fulfillment event goes on the fulfillment that carries the AWB", async () => {
  const admin = fakeAdmin([
    [/fulfillments \{/, () => ({ data: { order: { fulfillments: [
      { id: "gid://shopify/Fulfillment/1", status: "SUCCESS", trackingInfo: [{ number: "OTHER" }] },
      { id: "gid://shopify/Fulfillment/2", status: "SUCCESS", trackingInfo: [{ number: "AWB123" }] },
    ] } } })],
    [/fulfillmentEventCreate/, (v) => ({ data: { fulfillmentEventCreate: { fulfillmentEvent: { id: "gid://shopify/FulfillmentEvent/9", status: v.fulfillmentEvent.status }, userErrors: [] } } })],
  ]);
  const r = await createFulfillmentEvent(admin, { shopifyOrderId: "5001", awbNumber: "AWB123", status: "out_for_delivery", shippingMethod: "pickup_point" });
  assert.equal(r.status, "READY_FOR_PICKUP");
  const input = admin.calls[1].variables.fulfillmentEvent;
  assert.equal(input.fulfillmentId, "gid://shopify/Fulfillment/2");
  assert.equal(input.status, "READY_FOR_PICKUP");

  const none = fakeAdmin([[/fulfillments \{/, () => ({ data: { order: { fulfillments: [] } } })]]);
  assert.deepEqual(await createFulfillmentEvent(none, { shopifyOrderId: "5001", awbNumber: "AWB123", status: "delivered" }), { skipped: "no_fulfillment" });
  assert.equal(none.calls.length, 1, "no event without a fulfillment");

  const bad = fakeAdmin([
    [/fulfillments \{/, () => ({ data: { order: { fulfillments: [{ id: "F", status: "SUCCESS", trackingInfo: [{ number: "AWB123" }] }] } } })],
    [/fulfillmentEventCreate/, () => ({ data: { fulfillmentEventCreate: { fulfillmentEvent: null, userErrors: [{ message: "Access denied" }] } } })],
  ]);
  await assert.rejects(createFulfillmentEvent(bad, { shopifyOrderId: "5001", awbNumber: "AWB123", status: "delivered" }), /Access denied/);
});

test("cancel on return: restock follows the setting", async () => {
  const route = [/orderCancel/, () => ({ data: { orderCancel: { job: { id: "J" }, orderCancelUserErrors: [] } } })];
  const a = fakeAdmin([route]);
  await cancelShopifyOrder(a, "5001", { staffNote: "x" });
  assert.equal(a.calls[0].variables.restock, true, "restock by default");
  const b = fakeAdmin([route]);
  await cancelShopifyOrder(b, "5001", { restock: false });
  assert.equal(b.calls[0].variables.restock, false);
});

test("COD defaults: shipping left out, rounding, payer", () => {
  const o = { codAmount: 169.49, shippingCharged: 20 };
  assert.equal(defaultCodAmount(o, {}), 169.49, "defaults keep the amount");
  assert.equal(defaultCodAmount(o, { codIncludeShipping: false }), 149.49);
  assert.equal(defaultCodAmount(o, { codIncludeShipping: false, codRound: true }), 149);
  assert.equal(defaultCodAmount({ codAmount: 149.5 }, { codRound: true }), 150);
  assert.equal(defaultCodAmount({ codAmount: 0, shippingCharged: 20 }, { codIncludeShipping: false }), 0, "paid online stays 0");
  assert.equal(defaultCodAmount({ codAmount: 10, shippingCharged: 20 }, { codIncludeShipping: false }), 0, "never negative");
  assert.equal(defaultPayer({ defaultShipmentPayer: "sender" }), "sender");
  assert.equal(defaultPayer({}), "recipient");
  assert.deepEqual(awbDefaults({ codRound: true, fanPassword: "secret" }), { codIncludeShipping: true, codRound: true, defaultShipmentPayer: "recipient" });
  assert.equal(shippingChargedFor({ shipping_lines: [{ price: "25.00", discounted_price: "19.99" }] }), 19.99);
  assert.equal(shippingChargedFor({ shipping_lines: [{ price: "15.00" }] }), 15);
  assert.equal(shippingChargedFor({}), 0);
});

test("alerts: which status, who gets it, what it says", () => {
  assert.equal(alertKindForStatus({ alertOnRefused: true }, "returned"), "refused");
  assert.equal(alertKindForStatus({ alertOnFailedDelivery: true }, "failed"), "failed");
  assert.equal(alertKindForStatus({ alertOnRefused: true }, "failed"), null);
  assert.equal(alertKindForStatus({}, "returned"), null);
  assert.equal(alertRecipient({ alertEmail: " ops@shop.ro ", senderEmail: "s@shop.ro" }), "ops@shop.ro");
  assert.equal(alertRecipient({ senderEmail: "s@shop.ro" }), "s@shop.ro");
  assert.equal(alertRecipient({}), null);
  const m = alertEmail("failed", { ...order, customerName: "<b>Ana</b>" });
  assert.match(m.subject, /Livrare eșuată: #1050/);
  assert.match(m.html, /AWB123/);
  assert.match(m.html, /&lt;b&gt;Ana/, "escaped");
  assert.match(m.html, /admin\.shopify\.com\/store\/alerts-test\/orders\/5001/);
  assert.match(m.text, /Ramburs: 149\.49 RON/);
});

test("refused parcel → email to the merchant, no Shopify call needed", async () => {
  const env = { key: process.env.RESEND_API_KEY, from: process.env.MAIL_FROM };
  process.env.RESEND_API_KEY = "test"; process.env.MAIL_FROM = "picklo@example.com";
  const sent = [], original = globalThis.fetch;
  globalThis.fetch = async (url, init) => { sent.push({ url: String(url), body: JSON.parse(init.body) }); return new Response(JSON.stringify({ id: "m1" }), { status: 200 }); };
  try {
    await onShipmentStatusChanged({ alertOnRefused: true, alertEmail: "ops@shop.ro", onReturnedInvoice: "none" }, order, "returned");
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].body.to, ["ops@shop.ro"]);
    assert.match(sent[0].body.subject, /refuzat/);
    // Nothing on: no email
    await onShipmentStatusChanged({ onReturnedInvoice: "none" }, order, "returned");
    assert.equal(sent.length, 1);
    // No recipient: skipped quietly
    assert.deepEqual(await sendMerchantAlert({}, "refused", order), { sent: false, reason: "no_recipient" });
  } finally {
    globalThis.fetch = original;
    if (env.key === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = env.key;
    if (env.from === undefined) delete process.env.MAIL_FROM; else process.env.MAIL_FROM = env.from;
  }
});
