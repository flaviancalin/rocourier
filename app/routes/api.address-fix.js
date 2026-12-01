// app/routes/api.address-fix.js — applies the postal code / county / locality correction
// suggested by the address checks.  POST { orderId, fix: { zip?, county?, city? } }
import { json } from "@remix-run/node";
import { authenticate } from "../shopify.server.js";
import { prisma } from "../db.server.js";
import { applyAddressFix } from "../services/address-fix.server.js";

export async function action({ request }) {
  const { session, admin } = await authenticate.admin(request);
  const body = await request.json().catch(() => ({}));
  const order = await prisma.order.findFirst({ where: { shop: session.shop, id: String(body.orderId || "") } });
  if (!order) return json({ error: "Comanda nu există" }, { status: 404 });
  if (order.awbNumber) return json({ error: "Comanda are deja AWB. Corectează adresa înainte de AWB." }, { status: 400 });
  const fix = body.fix && typeof body.fix === "object" ? body.fix : {};
  const settings = await prisma.shopSettings.findUnique({ where: { shop: session.shop } });
  const actor = session.onlineAccessInfo?.associated_user?.email || "staff";
  try {
    const r = await applyAddressFix({ shop: session.shop, order, fix, admin, settings, actor });
    const o = r.order;
    return json({ ok: true, shopify: r.shopify, order: { shippingZip: o.shippingZip, shippingCounty: o.shippingCounty, shippingCity: o.shippingCity } });
  } catch (e) {
    return json({ error: e.message }, { status: 500 });
  }
}

export const loader = async () => new Response("Method Not Allowed", { status: 405 });
