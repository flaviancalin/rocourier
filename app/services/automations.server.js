// app/services/automations.server.js
// Picklo automations connecting Shopify, the courier and the invoicing provider.
// Every automation is opt-in (ShopSettings flags, all off by default) and each step
// is isolated: one failing step is logged and never blocks the others.

import { prisma } from "../db.server.js";
import { unauthenticated } from "../shopify.server.js";
import { deleteAwbForOrder } from "./awb.server.js";
import { issueInvoice, undoInvoice, collectInvoice, fetchOrderForInvoice } from "./invoice.server.js";
import { cancelShopifyOrder, markShopifyOrderPaid, setStatusTag, copyCustomerPhoneToShipping } from "./shopify-orders.server.js";
import { fulfillOrderWithTracking, createFulfillmentEvent } from "./fulfillment.server.js";
import { sendMerchantAlert, alertKindForStatus } from "./merchant-alerts.server.js";

// Readable names for the automation-error email
const STEP_NAMES = {
  "copy phone": "copierea telefonului clientului în adresa de livrare",
  "delete AWB on cancel": "ștergerea AWB-ului la anularea comenzii",
  "invoice on delivery": "emiterea facturii la livrare",
  "mark paid on delivery": "marcarea comenzii ca plătită la livrare",
  "collect invoice (ramburs)": "încasarea facturii (ramburs)",
  "cancel order on return": "anularea comenzii la retur",
  "cancel invoice on cancel": "anularea facturii la anularea comenzii",
  "reverse invoice on cancel": "stornarea facturii la anularea comenzii",
  "reverse invoice on refund": "stornarea facturii la rambursare",
  "cancel invoice on return": "anularea facturii la retur",
  "reverse invoice on return": "stornarea facturii la retur",
  "fulfill on pickup": "marcarea comenzii ca expediată la ridicarea de către curier",
};

async function step(label, order, fn, settings = null) {
  try {
    const result = await fn();
    console.log(`[Automation] ${label} ${order.shopifyOrderName} (${order.shop}):`, JSON.stringify(result ?? "ok").slice(0, 200));
    return result;
  } catch (e) {
    console.error(`[Automation] ${label} failed for ${order.shopifyOrderName} (${order.shop}):`, e.message);
    if (settings?.alertOnAutomationError) {
      const what = STEP_NAMES[label] || label;
      await sendMerchantAlert(settings, "automation", order, { detail: `${what}: ${e.message}` }).catch(() => {});
    }
    return null;
  }
}

const adminFor = async (shop) => (await unauthenticated.admin(shop)).admin;
const isCashOnDelivery = (order) => ["pending", "partially_paid", "authorized"].includes(order.financialStatus);

// ── Auto-AWB filter (orders/create) ─────────────────────────────────────────
export function shouldAutoGenerateAwb(settings, payload, dbOrder) {
  if (!settings?.autoGenerateAwb) return false;
  switch (settings.autoAwbFilter) {
    case "cod":    return ["pending", "partially_paid"].includes(payload.financial_status);
    case "paid":   return payload.financial_status === "paid";
    case "pickup": return dbOrder?.shippingMethod === "pickup_point";
    default:       return true;
  }
}

// ── New order: fill a missing shipping phone (couriers and lockers need it) ──
export async function onOrderCreated(shop, settings, dbOrder) {
  // Always checks Shopify: Picklo may already know the phone (from the shipping line)
  // while the order's shipping address — what packing slips and other apps read — has none.
  if (!settings?.copyCustomerPhone) return;
  await step("copy phone", dbOrder, async () => {
    const phone = await copyCustomerPhoneToShipping(await adminFor(shop), dbOrder.shopifyOrderId);
    if (phone && phone !== dbOrder.customerPhone) await prisma.order.update({ where: { id: dbOrder.id }, data: { customerPhone: phone } });
    return { phone: phone ? "copied" : "none available" };
  }, settings);
}

// ── Shopify order cancelled ─────────────────────────────────────────────────
export async function onShopifyOrderCancelled(shop, dbOrder) {
  const settings = await prisma.shopSettings.findUnique({ where: { shop } });
  if (!settings) return;
  const admin = (settings.onCancelDeleteAwb && dbOrder.awbNumber) || settings.statusTags ? await adminFor(shop) : null;

  if (settings.onCancelDeleteAwb && dbOrder.awbNumber && !["delivered", "returned"].includes(dbOrder.awbStatus)) {
    await step("delete AWB on cancel", dbOrder, () => deleteAwbForOrder(admin, dbOrder, settings), settings);
  }
  if (settings.onCancelInvoice !== "none") {
    await step(`${settings.onCancelInvoice} invoice on cancel`, dbOrder, () => undoInvoice(shop, dbOrder, settings.onCancelInvoice), settings);
  }
  // A parcel that came back keeps its "picklo-retur" tag: the return is why the order was cancelled
  if (settings.statusTags && !["returned", "delivered"].includes(dbOrder.awbStatus)) {
    await step("tag cancelled", dbOrder, () => setStatusTag(admin, dbOrder.shopifyOrderId, "cancelled"));
  }
}

// ── Order fully refunded (not cancelled) ────────────────────────────────────
export async function onOrderRefunded(shop, settings, dbOrder) {
  if (!settings?.onRefundReverseInvoice) return;
  await step("reverse invoice on refund", dbOrder, () => undoInvoice(shop, dbOrder, "reverse"), settings);
}

// ── Courier status changed (tracking sync) ──────────────────────────────────
// Statuses at which the parcel is with the courier (or past it)
const LEFT_WAREHOUSE = ["picked_up", "in_transit", "out_for_delivery", "delivered", "failed"];

export async function onShipmentStatusChanged(settings, dbOrder, newStatus) {
  const shop = dbOrder.shop;
  const fulfillNow = settings.fulfillOnPickup && dbOrder.awbNumber && LEFT_WAREHOUSE.includes(newStatus);
  const syncEvent = settings.syncFulfillmentStatus && dbOrder.awbNumber;
  const needsAdmin = settings.statusTags || fulfillNow || syncEvent
    || (newStatus === "delivered" && (settings.onDeliveredMarkPaid || settings.autoInvoiceOnDelivered))
    || (newStatus === "returned" && settings.onReturnedCancelOrder);
  const alertKind = alertKindForStatus(settings, newStatus);
  if (alertKind) await sendMerchantAlert(settings, alertKind, dbOrder, { detail: `Status curier: ${newStatus}` }).catch(() => {});
  if (!needsAdmin && !(newStatus === "returned" && settings.onReturnedInvoice !== "none")) return;
  const admin = needsAdmin ? await adminFor(shop) : null;

  if (settings.statusTags) await step(`tag ${newStatus}`, dbOrder, () => setStatusTag(admin, dbOrder.shopifyOrderId, newStatus));

  // "Expediată" in Shopify only once the courier has the parcel (not when the AWB is created)
  if (fulfillNow) {
    await step("fulfill on pickup", dbOrder, async () => {
      const r = await fulfillOrderWithTracking(admin, { shopifyOrderId: dbOrder.shopifyOrderId, courierType: dbOrder.courierType,
        awbNumber: dbOrder.awbNumber, notifyCustomer: !!settings.fulfillOnPickupNotify });
      if (r.error && !/already fulfilled|no fulfillable/i.test(r.error)) throw new Error(r.error);
      return r;
    }, settings);
  }
  // Delivery progress on the Shopify fulfillment (order timeline + customer's order status page)
  if (syncEvent) {
    await step(`fulfillment event ${newStatus}`, dbOrder, () => createFulfillmentEvent(admin, {
      shopifyOrderId: dbOrder.shopifyOrderId, awbNumber: dbOrder.awbNumber, status: newStatus, shippingMethod: dbOrder.shippingMethod,
    }));
  }

  if (newStatus === "delivered") {
    let order = dbOrder;
    if (settings.autoInvoiceOnDelivered && !order.invoiceNumber) {
      await step("invoice on delivery", order, async () => issueInvoice(shop, order, await fetchOrderForInvoice(admin, order.shopifyOrderId)), settings);
      order = await prisma.order.findUnique({ where: { id: order.id } });
    }
    // Cash on delivery: the courier collected the money
    if (settings.onDeliveredMarkPaid && isCashOnDelivery(order)) {
      await step("mark paid on delivery", order, () => markShopifyOrderPaid(admin, order.shopifyOrderId), settings);
      await prisma.order.update({ where: { id: order.id }, data: { financialStatus: "paid" } });
      await step("collect invoice (ramburs)", order, () => collectInvoice(shop, order), settings);
    }
  }

  if (newStatus === "returned") {
    // Invoice first: cancelling the order fires orders/cancelled, which must then find
    // the invoice already handled instead of applying its own cancel action.
    if (settings.onReturnedInvoice !== "none") {
      await step(`${settings.onReturnedInvoice} invoice on return`, dbOrder, () => undoInvoice(shop, dbOrder, settings.onReturnedInvoice), settings);
    }
    if (settings.onReturnedCancelOrder && !dbOrder.shopifyCancelledAt) {
      await step("cancel order on return", dbOrder, () => cancelShopifyOrder(admin, dbOrder.shopifyOrderId, {
        staffNote: `Picklo: colet returnat (AWB ${dbOrder.awbNumber || "-"})`,
        restock: settings.onReturnedRestock !== false,
      }), settings);
    }
  }
}
