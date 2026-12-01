// Romanian postal codes from the address (app/data/ro-zip.js), the warnings with a fix,
// and applying the fix (Picklo order, Shopify address, kept across orders/updated).
// Database = picklo_test. Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { suggestZip, numberInSpec, blockInSpec, streetKey, provinceCodeFor, zipAdviceForOrder } from "../app/services/ro-zip.server.js";
import { withZipAdvice, applyAddressFix, autoFillZip, keepAddressFix, mergedFix } from "../app/services/address-fix.server.js";
import { checkOrderData } from "../app/services/order-checks.server.js";
import { prisma } from "../app/db.server.js";

test("house number ranges follow the parity of their start, T = to the end", () => {
  assert.equal(numberInSpec("1-25", "7"), true);
  assert.equal(numberInSpec("1-25", "8"), false);
  assert.equal(numberInSpec("1-35; 14-36", "20"), true);
  assert.equal(numberInSpec("1-35; 14-36", "37"), false);
  assert.equal(numberInSpec("21-T", "215"), true);
  assert.equal(numberInSpec("21-T", "216"), false);
  assert.equal(numberInSpec("106", "106A"), true);
  assert.equal(numberInSpec("1-3, 21-T", "23"), true);
  assert.equal(numberInSpec("b:12", "12"), false);
});

test("block lists and block ranges", () => {
  assert.equal(blockInSpec("b:A1-A3", "A2"), true);
  assert.equal(blockInSpec("b:A1-A3", "B2"), false);
  assert.equal(blockInSpec("b:32B-32D", "32C"), true);
  assert.equal(blockInSpec("b:28, 31", "31"), true);
  assert.equal(blockInSpec("b:D21-D24", "d22"), true);
});

test("street names match regardless of order, titles and street type", () => {
  assert.equal(streetKey("Mincu Ion, arh."), streetKey("Str. Arh. Ion Mincu"));
  assert.equal(streetKey("Bulevardul Revoluției din 1989"), streetKey("Revolutiei 1989"));
});

test("Bucharest: street + number → exact code; county / sector spelled any way", async () => {
  const a = await suggestZip({ county: "Bucuresti", city: "Sector 1", address1: "Strada Arh. Ion Mincu 21" });
  assert.equal(a.zip, "011357");
  assert.equal(a.level, "street");
  const b = await suggestZip({ county: "București", city: "Bucharest", address1: "Str Ion Mincu nr 14" });
  assert.equal(b.zip, "011359");
  // Bucharest written with Ilfov as county
  const c = await suggestZip({ county: "Ilfov", city: "Bucuresti", address1: "Bd. Iuliu Maniu 7" });
  assert.equal(c.county, "București");
  assert.equal(c.countyFixed, true);
  assert.equal(c.zip, "061072");
});

test("small localities have one code; missing or wrong county is recognised", async () => {
  const a = await suggestZip({ county: "Ilfov", city: "Otopeni", address1: "Str. Oarecare 1" });
  assert.deepEqual([a.zip, a.level], ["075100", "locality"]);
  const b = await suggestZip({ county: "", city: "Voluntari", address1: "Str. X 3" });
  assert.deepEqual([b.zip, b.county], ["077190", "Ilfov"]);
  const c = await suggestZip({ county: "Ilfov", city: "Otopeni", address1: "Str. Oarecare 1", zip: "400114" });
  assert.equal(c.zipOk, false);
});

test("big cities: typos, abbreviations, street type when one name has several streets", async () => {
  const a = await suggestZip({ county: "Cluj", city: "Cluj Napoca", address1: "Str. Memorandumului nr. 28" });
  assert.deepEqual([a.zip, a.city, a.cityFixed], ["400114", "Cluj-Napoca", false]);
  const b = await suggestZip({ county: "Mures", city: "Tg Mures", address1: "Str. Gheorghe Doja 50" });
  assert.equal(b.city, "Târgu Mureș");
  assert.equal(b.zip, "540151");
  const c = await suggestZip({ county: "CJ", city: "Cluj-Napoka", address1: "Memorandumului 28" });
  assert.deepEqual([c.zip, c.cityFixed], ["400114", true]);
  const d = await suggestZip({ county: "Iasi", city: "Iasi", address1: "Strada Pacurari 10" });
  assert.equal(d.zip, "700511");
  // long street without a number: no single code, but the options
  const e = await suggestZip({ county: "Arges", city: "Pitesti", address1: "Strada Exercitiu" });
  assert.equal(e.zip, null);
  assert.ok(e.candidates.length > 1);
  // a big-city code from another city is flagged
  const f = await suggestZip({ county: "Bihor", city: "Oradea", address1: "Str. Republicii 5", zip: "400123" });
  assert.equal(f.zipOk, false);
});

test("province codes for Shopify", () => {
  assert.equal(provinceCodeFor("Cluj"), "CJ");
  assert.equal(provinceCodeFor("București"), "B");
  assert.equal(provinceCodeFor("Bistrița-Năsăud"), "BN");
});

const base = {
  shop: "zip-test.myshopify.com", shopifyOrderName: "#2001", customerName: "Ana Pop", customerPhone: "0722123456",
  shippingAddress1: "Str. Memorandumului nr. 28", shippingCity: "Cluj Napoca", shippingCounty: "Cluj", shippingCountry: "RO",
  shippingMethod: "home_delivery",
};

test("warnings carry the fix: missing zip, zip of another locality, wrong county", async () => {
  const missing = { ...base, shippingZip: "" };
  const w1 = await withZipAdvice(missing, checkOrderData(missing));
  const z = w1.find((w) => w.code === "zip_missing");
  assert.deepEqual(z.fix, { zip: "400114" });
  assert.match(z.message, /400114/);

  const other = { ...base, shippingCity: "Otopeni", shippingCounty: "Ilfov", shippingZip: "400114", shippingAddress1: "Str. Oarecare 1" };
  const w2 = await withZipAdvice(other, checkOrderData(other));
  assert.deepEqual(w2.find((w) => w.code === "zip_locality").fix, { zip: "075100" });

  const county = { ...base, shippingCity: "Voluntari", shippingCounty: "Cluj", shippingZip: "077190", shippingAddress1: "Str. X 3" };
  const w3 = await withZipAdvice(county, checkOrderData(county));
  assert.deepEqual(mergedFix(w3), { county: "Ilfov" });

  const locker = { ...base, shippingMethod: "pickup_point", pickupPointId: "1", shippingZip: "" };
  assert.equal(await zipAdviceForOrder(locker), null);
});

test("fix is applied in Picklo, in Shopify when enabled, and survives orders/updated", async () => {
  const shop = base.shop;
  await prisma.activityLog.deleteMany({ where: { shop } });
  await prisma.order.deleteMany({ where: { shop } });
  const order = await prisma.order.create({ data: { ...base, shopifyOrderId: "9001", shippingZip: "4001", codAmount: 0, orderTotal: 100 } });

  // automatic fill, Picklo only
  const r = await autoFillZip({ shop, order, settings: { autoFillZip: true } });
  assert.equal(r.filled, true);
  assert.equal(r.order.shippingZip, "400114");
  assert.deepEqual(r.order.addressFix.from, { zip: "4001" });
  const log = await prisma.activityLog.findFirst({ where: { shop, action: "address_fixed" } });
  assert.match(log.message, /Completat automat: cod poștal 4001 → 400114/);

  // Shopify still sends the old code → Picklo keeps its fix; a new code from Shopify wins
  const incoming = { shippingZip: "4001", shippingCity: "Cluj Napoca", shippingCounty: "Cluj" };
  assert.equal(keepAddressFix(r.order, incoming).shippingZip, "400114");
  assert.equal(keepAddressFix(r.order, { ...incoming, shippingZip: "400200" }).shippingZip, "400200");

  // manual fix written to Shopify: whole address kept, only the changed fields replaced
  const calls = [];
  const admin = { graphql: async (q, { variables } = {}) => {
    calls.push({ q, variables });
    if (/query OrderAddress/.test(q)) return { json: async () => ({ data: { order: { shippingAddress: {
      address1: "Str. Memorandumului nr. 28", address2: null, city: "Cluj Napoca", company: null, countryCodeV2: "RO",
      firstName: "Ana", lastName: "Pop", phone: "0722123456", provinceCode: "CJ", zip: "4001" } } } }) };
    return { json: async () => ({ data: { orderUpdate: { userErrors: [] } } }) };
  } };
  const m = await applyAddressFix({ shop, order: r.order, fix: { county: "Ilfov", city: "Voluntari" }, admin, settings: { writeZipToShopify: true }, actor: "ana@shop.ro" });
  assert.equal(m.shopify, "updated");
  const sent = calls.find((c) => /orderUpdate/.test(c.q)).variables.input;
  assert.equal(sent.id, "gid://shopify/Order/9001");
  assert.deepEqual(sent.shippingAddress, { address1: "Str. Memorandumului nr. 28", city: "Voluntari", countryCode: "RO", firstName: "Ana",
    lastName: "Pop", phone: "0722123456", provinceCode: "IF", zip: "4001" });
  assert.equal(m.order.shippingCounty, "Ilfov");

  // disabled → nothing filled
  const off = await autoFillZip({ shop, order: { ...order, shippingZip: "" }, settings: { autoFillZip: false } });
  assert.equal(off.filled, false);

  await prisma.activityLog.deleteMany({ where: { shop } });
  await prisma.order.deleteMany({ where: { shop } });
});
