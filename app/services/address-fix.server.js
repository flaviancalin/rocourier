// app/services/address-fix.server.js — postal code / county / locality corrections from the
// Romanian postal code table (ro-zip.server.js): as warnings with a fix, applied by the merchant
// with one click, or automatically on new orders (Settings → autoFillZip).
import { prisma } from "../db.server.js";
import { zipAdviceForOrder, provinceCodeFor } from "./ro-zip.server.js";
import { updateShopifyShippingAddress } from "./shopify-orders.server.js";
import { logActivity } from "./activity.server.js";

const MAX_CANDIDATES = 4;

// Adds the postal code advice to the order's warnings (from checkOrderData). Each issue that
// can be corrected gets `fix: { zip?, county?, city? }`.
export async function withZipAdvice(order, issues) {
  const adv = await zipAdviceForOrder(order).catch(() => null);
  if (!adv) return issues;
  const r = adv.result;
  const out = [...issues];
  const zipIssue = out.find((i) => i.code === "zip_missing" || i.code === "zip_invalid");
  if (zipIssue) {
    if (adv.suggestion) {
      zipIssue.message += ` — după adresă: ${adv.suggestion}`;
      zipIssue.fix = { zip: adv.suggestion };
    } else if (r.candidates?.length) {
      zipIssue.message += ` — poate fi ${r.candidates.slice(0, MAX_CANDIDATES).join(", ")}${r.candidates.length > MAX_CANDIDATES ? "…" : ""} (depinde de număr)`;
    }
  }
  if (adv.mismatch) {
    const i = out.findIndex((x) => x.code === "zip_county");
    if (i >= 0) out.splice(i, 1);
    out.push({
      code: "zip_locality",
      message: `Codul poștal ${order.shippingZip} nu e din ${r.city}${r.county && r.county !== r.city ? `, ${r.county}` : ""}` +
        (adv.suggestion ? ` — corect: ${adv.suggestion}` : ""),
      ...(adv.suggestion ? { fix: { zip: adv.suggestion } } : {}),
    });
  }
  if (r.countyFixed && r.county) {
    out.push({ code: "county_wrong", message: `${r.city} e în județul ${r.county}, nu ${order.shippingCounty}`, fix: { county: r.county } });
  } else if (!order.shippingCounty && r.county) {
    out.push({ code: "county_missing", message: `Lipsește județul: ${r.county}`, fix: { county: r.county } });
  }
  if (r.cityFixed && r.city) {
    out.push({ code: "city_typo", message: `Localitatea „${order.shippingCity}” e probabil ${r.city}`, fix: { city: r.city } });
  }
  return out;
}

// All fixes of a warning list merged into one
export const mergedFix = (issues) => Object.assign({}, ...(issues || []).map((i) => i.fix).filter(Boolean));

// Saves zip / county / city on the Picklo order and, when the store wants it, on the Shopify order.
// → { order, shopify: "updated" | "skipped" | "error: …" }
export async function applyAddressFix({ shop, order, fix, admin = null, settings = null, actor = "staff", auto = false }) {
  const data = {};
  if (fix.zip && /^\d{6}$/.test(fix.zip)) data.shippingZip = fix.zip;
  if (fix.county) data.shippingCounty = String(fix.county).slice(0, 100);
  if (fix.city) data.shippingCity = String(fix.city).slice(0, 100);
  if (!Object.keys(data).length) return { order, shopify: "skipped" };

  let updated = await prisma.order.update({ where: { id: order.id }, data });
  let shopify = "skipped";
  if (settings?.writeZipToShopify && admin && order.shopifyOrderId) {
    const patch = {};
    if (data.shippingZip) patch.zip = data.shippingZip;
    if (data.shippingCity) patch.city = data.shippingCity;
    if (data.shippingCounty && provinceCodeFor(data.shippingCounty)) patch.provinceCode = provinceCodeFor(data.shippingCounty);
    try {
      await updateShopifyShippingAddress(admin, order.shopifyOrderId, patch);
      shopify = "updated";
    } catch (e) {
      shopify = `error: ${e.message}`;
    }
  }
  // Shopify still has the old values: remember the fix so the next orders/updated webhook keeps it
  if (shopify !== "updated") {
    const prev = order.addressFix && typeof order.addressFix === "object" ? order.addressFix : {};
    const from = { ...(prev.from || {}) };
    if (data.shippingZip && !("zip" in from)) from.zip = order.shippingZip || "";
    if (data.shippingCounty && !("county" in from)) from.county = order.shippingCounty || "";
    if (data.shippingCity && !("city" in from)) from.city = order.shippingCity || "";
    const addressFix = { ...prev, ...(data.shippingZip && { zip: data.shippingZip }), ...(data.shippingCounty && { county: data.shippingCounty }),
      ...(data.shippingCity && { city: data.shippingCity }), from };
    updated = await prisma.order.update({ where: { id: order.id }, data: { addressFix } });
  }
  const what = [
    data.shippingZip && `cod poștal ${order.shippingZip ? `${order.shippingZip} → ` : ""}${data.shippingZip}`,
    data.shippingCounty && `județ ${order.shippingCounty ? `${order.shippingCounty} → ` : ""}${data.shippingCounty}`,
    data.shippingCity && `localitate ${order.shippingCity} → ${data.shippingCity}`,
  ].filter(Boolean).join(", ");
  const where = shopify === "updated" ? " (și în Shopify)" : shopify.startsWith("error") ? ` (în Shopify nu s-a putut: ${shopify.slice(7)})` : "";
  await logActivity({ shop, order, action: "address_fixed", actor: auto ? "automation" : actor,
    message: `${auto ? "Completat automat" : "Corectat"}: ${what}${where}` }).catch(() => {});
  return { order: updated, shopify };
}

// orders/updated: Shopify's address wins, except where it still has the value Picklo corrected
export function keepAddressFix(existing, incoming) {
  const fix = existing?.addressFix;
  if (!fix || typeof fix !== "object") return incoming;
  const out = { ...incoming };
  const same = (a, b) => String(a ?? "").trim() === String(b ?? "").trim();
  if (fix.zip && same(incoming.shippingZip, fix.from?.zip)) out.shippingZip = fix.zip;
  if (fix.county && same(incoming.shippingCounty, fix.from?.county)) out.shippingCounty = fix.county;
  if (fix.city && same(incoming.shippingCity, fix.from?.city)) out.shippingCity = fix.city;
  return out;
}

// New order: a missing / malformed postal code is filled from the address (plus a missing county)
export async function autoFillZip({ shop, order, settings, admin = null }) {
  if (!settings?.autoFillZip || order.awbNumber) return { order, filled: false };
  const adv = await zipAdviceForOrder(order).catch(() => null);
  if (!adv?.fill) return { order, filled: false };
  const fix = { zip: adv.fill };
  if (!order.shippingCounty && adv.result.county) fix.county = adv.result.county;
  const r = await applyAddressFix({ shop, order, fix, admin, settings, auto: true });
  return { order: r.order, filled: true, shopify: r.shopify };
}
