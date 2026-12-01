// app/routes/webhooks.orders-create.jsx
// Shopify fires this when a new order is placed.
// Saves the order to our DB and optionally auto-generates an AWB.

import { authenticate, unauthenticated } from "../shopify.server.js";
import { generateAwbForOrder } from "../services/awb.server.js";
import { shouldAutoGenerateAwb, onOrderCreated } from "../services/automations.server.js";
import { logError } from "../utils/log.server.js";
import { upsertOrderFromWebhook } from "../models/order.server.js";
import { prisma } from "../db.server.js";
import { generateInvoiceForOrder } from "../services/invoice.server.js";
import { orderWarnings } from "../services/order-checks.server.js";
import { chooseCourier } from "../services/courier-choice.server.js";
import { logActivity } from "../services/activity.server.js";
import { sendMerchantAlert } from "../services/merchant-alerts.server.js";
import { autoFillZip } from "../services/address-fix.server.js";

const alertFailure = (settings, order, detail) =>
  settings.alertOnAutomationError ? sendMerchantAlert(settings, "automation", order, { detail }).catch(() => {}) : null;

// Problems that make an automatic AWB fail or bounce; others (e.g. past refusals) only warn
const BLOCKING_CHECKS = new Set(["locker_missing", "phone_missing", "phone_invalid", "address_missing", "city_missing", "name"]);

export const loader = async () => new Response("Method Not Allowed", { status: 405 });

export const action = async ({ request }) => {
  const { topic, shop, payload } = await authenticate.webhook(request);

  if (topic !== "ORDERS_CREATE") {
    return new Response("Unhandled topic", { status: 200 });
  }

  try {
    const order = await upsertOrderFromWebhook(shop, payload);
    // Shopify retries webhooks that take longer than ~5s, which could create a second
    // AWB/invoice — answer right away and run the automations in the background.
    runOrderCreatedAutomations(shop, payload, order).catch((err) => logError("order automations", err));
  } catch (err) {
    logError("Webhook ORDERS_CREATE", err);
  }

  return new Response(null, { status: 200 });
};

async function runOrderCreatedAutomations(shop, payload, order) {
  const settings = await prisma.shopSettings.findUnique({ where: { shop } });
  if (!settings) return;

  // Missing / malformed postal code → fill it from the address before AWB and invoice
  if (settings.autoFillZip) {
    let admin = null;
    if (settings.writeZipToShopify) admin = (await unauthenticated.admin(shop).catch(() => ({}))).admin || null;
    await autoFillZip({ shop, order, settings, admin }).catch((e) => logError("auto zip", e, { order: order.shopifyOrderName }));
  }

  // Missing shipping phone → couriers reject the AWB and lockers can't send the code
  await onOrderCreated(shop, settings, order);

  if (shouldAutoGenerateAwb(settings, payload, order)) {
    const fresh = await prisma.order.findUnique({ where: { id: order.id } });
    if (fresh && !fresh.awbNumber) {
      // Don't send a parcel the courier will bounce: missing locker, bad phone or address
      const blocking = (await orderWarnings(shop, fresh, settings)).filter((w) => BLOCKING_CHECKS.has(w.code));
      if (blocking.length) {
        await logActivity({ shop, order: fresh, action: "auto_awb_skipped", actor: "automation",
          message: `AWB automat oprit: ${blocking.map((w) => w.message).join("; ")}` });
        await alertFailure(settings, fresh, `AWB-ul automat nu s-a generat: ${blocking.map((w) => w.message).join("; ")}`);
      } else try {
        const { admin } = await unauthenticated.admin(shop);
        const choice = await chooseCourier(settings, fresh).catch(() => ({}));
        await generateAwbForOrder(admin, shop, order.id, {
          // With "fulfill on pickup" the order becomes fulfilled when the courier scans the parcel
          markAsDispatched: settings.autoAwbMarkShipped && !settings.fulfillOnPickup,
          notifyCustomer:   settings.autoAwbNotifyCustomer,
          recipientPhone:   fresh.customerPhone || undefined,
          courierOverride:  choice.courier || undefined,
          courierReason:    choice.reason || undefined,
          actor:            "automation",
        });
      } catch (awbErr) {
        logError("auto-awb", awbErr, { order: order.shopifyOrderName });
        await alertFailure(settings, fresh, `AWB-ul automat nu s-a generat: ${awbErr.message}`);
      }
    }
  }

  // Auto-invoice on new order (issued once per order)
  if (settings.autoSendInvoice && settings.invoiceProvider) {
    try {
      await generateInvoiceForOrder(shop, payload);
    } catch (invoiceErr) {
      logError("auto-invoice (order create)", invoiceErr, { order: order?.shopifyOrderName });
      await alertFailure(settings, order, `Factura automată nu s-a emis: ${invoiceErr.message}`);
    }
  }
}
