// app/routes/webhooks.orders-updated.jsx
// Handles Shopify ORDERS_UPDATED webhook.
// Updates our local order record if the customer details or shipping change.

import { keepAddressFix } from "../services/address-fix.server.js";
import { authenticate } from "../shopify.server.js";
import { logError } from "../utils/log.server.js";
import { codAmountFor, shippingChargedFor } from "../models/order.server.js";
import { prisma } from "../db.server.js";
import { generateInvoiceForOrder } from "../services/invoice.server.js";
import { onOrderRefunded } from "../services/automations.server.js";

export const loader = async () => new Response("Method Not Allowed", { status: 405 });

export const action = async ({ request }) => {
  const { topic, shop, payload } = await authenticate.webhook(request);

  if (topic !== "ORDERS_UPDATED") {
    return new Response("Unhandled topic", { status: 200 });
  }

  try {
    const order = payload;
    const existing = await prisma.order.findFirst({
      where: { shop, shopifyOrderId: String(order.id) },
    });

    if (!existing) {
      return new Response(null, { status: 200 });
    }

    // Support both _rc_ (current widget) and _rocourier_ (legacy) attribute prefixes
    const attrs = (order.note_attributes || []).reduce((acc, a) => {
      acc[a.name] = a.value;
      return acc;
    }, {});

    const rcMethod   = attrs["_rc_method"]        || attrs["_rocourier_method"]        || null;
    const rcCourier  = attrs["_rc_courier"]       || attrs["_rocourier_courier"]       || null;
    const rcPointId  = attrs["_rc_point_id"]      || attrs["_rocourier_point_id"]      || null;
    const rcPointName= attrs["_rc_point_name"]    || attrs["_rocourier_point_name"]    || null;

    const updates = {
      customerName:     [order.shipping_address?.first_name, order.shipping_address?.last_name].filter(Boolean).join(" ") || existing.customerName,
      customerPhone:    order.shipping_address?.phone || existing.customerPhone,
      customerEmail:    order.customer?.email         || existing.customerEmail,
      shippingAddress1: order.shipping_address?.address1 || existing.shippingAddress1,
      shippingCity:     order.shipping_address?.city     || existing.shippingCity,
      shippingCounty:   order.shipping_address?.province || existing.shippingCounty,
      shippingZip:      order.shipping_address?.zip      || existing.shippingZip,
      ...keepAddressFix(existing, {
        shippingCity:   order.shipping_address?.city     || existing.shippingCity,
        shippingCounty: order.shipping_address?.province || existing.shippingCounty,
        shippingZip:    order.shipping_address?.zip      || existing.shippingZip,
      }),
      // Re-price COD only while there's no AWB (an existing AWB already carries its amount)
      ...(existing.awbNumber ? {} : { codAmount: codAmountFor(order), shippingCharged: shippingChargedFor(order) }),
      orderTotal:       parseFloat(order.total_price)    || existing.orderTotal,
      financialStatus:  order.financial_status || existing.financialStatus,
      updatedAt:        new Date(),
    };

    // Only update delivery choice if AWB hasn't been generated yet
    if (existing.awbStatus === "pending" && rcMethod) {
      updates.shippingMethod  = rcMethod;
      updates.courierType     = rcCourier  || existing.courierType;
      updates.pickupPointId   = rcPointId  || null;
      updates.pickupPointName = rcPointName || null;
    }

    await prisma.order.update({ where: { id: existing.id }, data: updates });

    const settings = await prisma.shopSettings.findUnique({ where: { shop } });
    const fresh = await prisma.order.findUnique({ where: { id: existing.id } });

    // Auto-invoice on fulfillment — issueInvoice only ever issues one invoice per order
    // (orders/updated fires for every edit, tag or note on an already fulfilled order)
    if (settings?.autoInvoiceOnFulfill && settings?.invoiceProvider && order.fulfillment_status === "fulfilled" && !fresh.invoiceNumber) {
      try {
        await generateInvoiceForOrder(shop, order);
      } catch (invoiceErr) {
        logError("auto-invoice (fulfill)", invoiceErr, { shopifyOrderId: String(order.id) });
      }
    }

    // Fully refunded without being cancelled (cancellations go through orders/cancelled)
    if (order.financial_status === "refunded" && !order.cancelled_at && existing.financialStatus !== "refunded") {
      await onOrderRefunded(shop, settings, fresh);
    }

  } catch (err) {
    logError("Webhook ORDERS_UPDATED", err);
  }

  return new Response(null, { status: 200 });
};
