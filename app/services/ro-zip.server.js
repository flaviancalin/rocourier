// app/services/ro-zip.server.js — Romanian postal codes from the address: fills a missing code and
// catches a code, county or locality that don't go together.
// Data: app/data/ro-zip.js, built by scripts/build-ro-zip.py from the Poșta Română nomenclator
// (May 2016, data.gov.ro, OGL-ROU-1.0) plus streets of the big cities that only OpenStreetMap
// has (© OpenStreetMap contributors, ODbL). Loaded on first use (~2 MB).
//
// Outside the 48 cities over 50,000 people a locality has one code. In those cities the code
// depends on the street and, on long streets, on the house number or block.
import { stripDiacritics, isValidRoZip, parseRoStreet } from "../utils/address.js";

let dataPromise = null;
export const loadZipData = () => (dataPromise ||= import("../data/ro-zip.js").then((m) => m.default));

const norm = (s = "") => stripDiacritics(String(s ?? "")).normalize("NFKD").replace(/[̀-ͯ]/g, "")
  .toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

// Must stay in sync with street_key() in scripts/build-ro-zip.py
const STREET_TYPES = new Set(("strada str stradela bulevardul bulevard bdul bd blvd soseaua sosea sos calea cale aleea alee al piata pta " +
  "intrarea intrare intr splaiul splai spl drumul drum fundatura fundac prelungirea prelungire prel pasaj pasajul ulita trecatoarea " +
  "trecatoare parcul parc colonia colonie cartierul cartier scuar piateta").split(" "));
const TITLES = new Set(("arh arhitect dr doctor gen general prof profesor ing inginer av aviator cpt capitan lt locotenent col colonel " +
  "mr maior slt plt sg sergent pr preot sf sfantul sfanta sfintii mitropolit episcop poet pictor erou eroul cap serg acad academician " +
  "cdor comandor amiral mares maresal voievod voievodul domnitor dl conf lector ec economist inv invatator de la din cu si lui al a nr g ral").split(" "));

export function streetKey(name) {
  let toks = norm(name).split(" ").filter(Boolean);
  while (toks.length && STREET_TYPES.has(toks[0])) toks = toks.slice(1);
  return [...new Set(toks.filter((t) => !TITLES.has(t)))].sort().join(" ");
}

function lev(a, b, max = 3) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
const allowed = (len) => (len >= 8 ? 2 : len >= 5 ? 1 : 0);
const close = (a, b) => a === b || lev(a, b, 2) <= allowed(Math.min(a.length, b.length));

// ── County ───────────────────────────────────────────────────────────────────
const ISO = { AB: "alba", AR: "arad", AG: "arges", BC: "bacau", BH: "bihor", BN: "bistrita nasaud", BT: "botosani", BR: "braila",
  BV: "brasov", B: "bucuresti", BZ: "buzau", CL: "calarasi", CS: "caras severin", CJ: "cluj", CT: "constanta", CV: "covasna",
  DB: "dambovita", DJ: "dolj", GL: "galati", GR: "giurgiu", GJ: "gorj", HR: "harghita", HD: "hunedoara", IL: "ialomita", IS: "iasi",
  IF: "ilfov", MM: "maramures", MH: "mehedinti", MS: "mures", NT: "neamt", OT: "olt", PH: "prahova", SJ: "salaj", SM: "satu mare",
  SB: "sibiu", SV: "suceava", TR: "teleorman", TM: "timis", TL: "tulcea", VL: "valcea", VS: "vaslui", VN: "vrancea" };

// Shopify province code for a county name ("Cluj" → "CJ")
export function provinceCodeFor(county) {
  const k = norm(county);
  if (!k) return null;
  if (k.startsWith("bucuresti") || k === "bucharest") return "B";
  return Object.entries(ISO).find(([, v]) => v === k)?.[0] || null;
}

const isBucharest = (k) => /^(bucuresti|bucharest|bucurest|buc)\b/.test(k) || /^(sector|sectorul|sect|s) ?[1-6]$/.test(k);

export function resolveCounty(data, county) {
  const raw = String(county || "").trim();
  if (!raw) return null;
  if (ISO[raw.toUpperCase().replace(/^RO-/, "")]) return ISO[raw.toUpperCase().replace(/^RO-/, "")];
  const k = norm(raw).replace(/^(judetul|judet|jud)\s+/, "");
  if (isBucharest(k) || k === "municipiul bucuresti") return "bucuresti";
  if (data.counties[k]) return k;
  let best = null, bestD = 9;
  for (const ck of Object.keys(data.counties)) {
    const d = lev(k, ck, 3);
    if (d < bestD) { best = ck; bestD = d; }
  }
  return bestD <= allowed(k.length) ? best : null;
}

// ── Locality ─────────────────────────────────────────────────────────────────
const LOC_PREFIX = /^(municipiul|municipiu|mun|orasul|oras|or|comuna|com|satul|sat|localitatea|loc)\s+/;
const ALIAS = { tg: "targu", tirgu: "targu", tirgul: "targul", rm: "ramnicu", rimnicu: "ramnicu", sf: "sfantu", sfintu: "sfantu", mt: "muntele", dr: "drobeta" };

function cityCandidates(city) {
  const parts = String(city || "").split(/[,;/()]/).map((p) => norm(p)).filter(Boolean);
  const out = [];
  for (let p of parts) {
    p = p.replace(LOC_PREFIX, "").split(" ").map((t) => ALIAS[t] || t).join(" ");
    if (p) out.push(p);
  }
  return out;
}

// Every locality key of a county, small or big: { key: { name, big?, zips? } }
function countyLocalities(data, ck) {
  const out = {};
  for (const [k, [name, z]] of Object.entries(data.loc[ck] || {})) out[k] = { name, zips: Array.isArray(z) ? z : [z] };
  for (const [k, c] of Object.entries(data.big[ck] || {})) out[k] = { name: c.n, big: c };
  return out;
}

function findLocality(data, ck, city) {
  const cands = cityCandidates(city);
  if (!cands.length) return null;
  if (ck === "bucuresti" || cands.some(isBucharest)) {
    if (ck === "bucuresti" || ck === "ilfov" || !ck) {
      if (cands.some(isBucharest)) return { ck: "bucuresti", key: "bucuresti", ...countyLocalities(data, "bucuresti").bucuresti };
    }
  }
  const tryCounty = (c) => {
    const locs = countyLocalities(data, c);
    for (const k of cands) if (locs[k]) return { ck: c, key: k, ...locs[k] };
    // "Cluj Napoca" written as "Napoca" / "Clujnapoca" and plain typos
    for (const k of cands) {
      let best = null, bestD = 9;
      for (const lk of Object.keys(locs)) {
        const d = lev(k.replace(/ /g, ""), lk.replace(/ /g, ""), 2);
        if (d < bestD) { best = lk; bestD = d; }
      }
      if (best && bestD <= allowed(k.length)) return { ck: c, key: best, ...locs[best], fuzzy: true };
    }
    return null;
  };
  if (ck) {
    const hit = tryCounty(ck);
    if (hit) return hit;
  }
  // Not in that county (or no county): unique exact match anywhere fixes the county
  const found = [];
  for (const c of Object.keys(data.counties)) {
    const locs = countyLocalities(data, c);
    for (const k of cands) if (locs[k]) { found.push({ ck: c, key: k, ...locs[k] }); break; }
  }
  return found.length === 1 ? found[0] : null;
}

// ── House numbers ────────────────────────────────────────────────────────────
const numOf = (s) => { const m = String(s || "").match(/\d+/); return m ? Number(m[0]) : null; };

export function numberInSpec(spec, no) {
  const n = numOf(no);
  if (n == null || !spec || spec.startsWith("b:")) return false;
  for (const part of spec.split(/[;,]/).map((p) => p.trim()).filter(Boolean)) {
    const [a, b] = part.split("-").map((x) => x.trim());
    const from = numOf(a);
    if (from == null) continue;
    if (b === undefined) { if (n === from) return true; continue; }
    const to = /^t$/i.test(b) ? Infinity : numOf(b);
    if (to == null) continue;
    if (n >= from && n <= to && n % 2 === from % 2) return true;
  }
  return false;
}

export function blockInSpec(spec, block) {
  if (!block || !spec?.startsWith("b:")) return false;
  const want = String(block).toUpperCase().replace(/\s+/g, "");
  const split = (s) => { const m = s.match(/^([A-Z]*)(\d+)([A-Z]*)(?:\/.*)?$/); return m ? { p: m[1], n: Number(m[2]), s: m[3] } : null; };
  const w = split(want);
  for (const part of spec.slice(2).toUpperCase().split(/[;,]/).map((p) => p.trim().replace(/\s+/g, "")).filter(Boolean)) {
    if (part === want || part.split("/")[0] === want) return true;
    const [a, b] = part.split("-");
    if (!b || !w) continue;
    const x = split(a), y = split(b);
    if (!x || !y) continue;
    if (x.p === w.p && y.p === w.p && x.s === w.s && y.s === w.s && w.n >= x.n && w.n <= y.n) return true;
    if (x.n === w.n && y.n === w.n && x.p === w.p && w.s.length === 1 && w.s >= x.s && w.s <= y.s) return true;
  }
  return false;
}

// One street's rows → the code for this number / block, or the candidates
function zipForStreet(allRows, { streetNo, blockNo, streetType }) {
  // One name, several kinds of street (Șoseaua / Strada Păcurari): keep the kind the customer wrote
  const type = streetType ? streetType.replace(/\.$/, "") : null;
  const typed = type ? allRows.filter((r) => r[2] === type) : [];
  const rows = typed.length ? typed : allRows;
  const zips = [...new Set(rows.map(([z]) => z))];
  if (zips.length === 1) return { zip: zips[0] };
  const pick = (list) => [...new Set(list.map(([z]) => z))];
  if (blockNo) {
    const byBlock = pick(rows.filter(([, s]) => blockInSpec(s, blockNo)));
    if (byBlock.length === 1) return { zip: byBlock[0] };
  }
  if (streetNo) {
    const byNo = pick(rows.filter(([, s]) => numberInSpec(s, streetNo)));
    if (byNo.length === 1) return { zip: byNo[0] };
  }
  const whole = pick(rows.filter(([, s]) => s === ""));
  if (whole.length === 1 && !streetNo && !blockNo) return { zip: whole[0] };
  return { zip: null, candidates: zips.slice(0, 8) };
}

// Best street of a big city for what the customer wrote
function findStreet(city, address1) {
  const parsed = parseRoStreet(address1 || "");
  const key = streetKey(parsed.streetName || address1 || "");
  if (!key) return null;
  const streets = city.s;
  if (streets[key]) return { key, row: streets[key], parsed };
  const mine = key.split(" ");
  let best = [], bestScore = 0;
  for (const [k, row] of Object.entries(streets)) {
    const theirs = k.split(" ");
    const covered = theirs.every((t) => mine.some((m) => close(m, t)));
    const used = mine.every((m) => theirs.some((t) => close(m, t)));
    // all of the street's words written (plus maybe extra), all written words in the street, or both
    const score = covered && used ? 3 : covered ? 2 : used && mine.some((m) => m.length >= 4) ? 1 : 0;
    if (!score) continue;
    if (score > bestScore) { best = [[k, row]]; bestScore = score; } else if (score === bestScore) best.push([k, row]);
  }
  if (!best.length) return null;
  if (best.length === 1) return { key: best[0][0], row: best[0][1], parsed };
  // Several streets fit ("Mihai" → Mihai Bravu, Mihai Viteazul…): only useful if they agree
  const results = best.map(([, row]) => zipForStreet(row[1], parsed).zip);
  if (results.every((z) => z && z === results[0])) return { key: best[0][0], row: best[0][1], parsed };
  return { ambiguous: best.slice(0, 5).map(([, row]) => row[0]), parsed };
}

const prefixesOf = (city) => (city._px ||= new Set(Object.values(city.s).flatMap(([, rows]) => rows.map(([z]) => z.slice(0, 3)))));

/**
 * suggestZipFrom(data, { county, city, address1, zip })
 * → {
 *     zip,            the code for this address, or null
 *     level,          "street" (exact street/number) | "locality" (one code for the whole locality) | null
 *     county, city,   names as Poșta Română writes them when we recognised them
 *     countyFixed, cityFixed   true when they differ from what the customer wrote
 *     street,         the street we matched (big cities)
 *     candidates,     codes it could be when the number is missing
 *     zipOk,          true/false when the given zip was checked against the locality, null if unknown
 *   }
 */
export function suggestZipFrom(data, { county, city, address1, zip } = {}) {
  const out = { zip: null, level: null, county: null, city: null, countyFixed: false, cityFixed: false, street: null, candidates: null, zipOk: null };
  let ck = resolveCounty(data, county);
  const loc = findLocality(data, ck, city);
  if (!loc) {
    if (ck) out.county = data.counties[ck];
    return out;
  }
  out.county = data.counties[loc.ck];
  out.countyFixed = !!county && loc.ck !== ck;
  out.city = loc.name;
  out.cityFixed = !!city && !cityCandidates(city).includes(loc.key) && !(loc.key === "bucuresti" && cityCandidates(city).some(isBucharest));
  const given = isValidRoZip(zip) ? String(zip).trim() : null;

  if (loc.zips) {
    if (loc.zips.length === 1) { out.zip = loc.zips[0]; out.level = "locality"; }
    else out.candidates = loc.zips;
    if (given) out.zipOk = loc.zips.includes(given);
    return out;
  }
  const big = loc.big;
  if (given) out.zipOk = prefixesOf(big).has(given.slice(0, 3));
  const st = findStreet(big, address1);
  if (st?.row) {
    out.street = st.row[0];
    const r = zipForStreet(st.row[1], st.parsed);
    if (r.zip) { out.zip = r.zip; out.level = "street"; } else out.candidates = r.candidates;
    if (given && st.row[1].some(([z]) => z === given)) out.zipOk = true;
  } else if (st?.ambiguous) {
    out.candidates = null;
  }
  return out;
}

export async function suggestZip(addr) {
  return suggestZipFrom(await loadZipData(), addr);
}

const isRomania = (country) => !country || /^(ro|romania|românia)$/i.test(String(country).trim());

// For an order: what to fill or flag. → { fill, suggestion, mismatch, result } or null (not RO / pickup point)
export async function zipAdviceForOrder(order) {
  if (!isRomania(order.shippingCountry) || order.shippingMethod === "pickup_point") return null;
  const result = await suggestZip({ county: order.shippingCounty, city: order.shippingCity, address1: order.shippingAddress1, zip: order.shippingZip });
  const valid = isValidRoZip(order.shippingZip);
  const current = valid ? String(order.shippingZip).trim() : null;
  return {
    result,
    // missing / malformed code and we know the right one
    fill: !valid && result.zip ? result.zip : null,
    // a code that belongs to another locality
    mismatch: valid && result.zipOk === false,
    suggestion: result.zip && result.zip !== current ? result.zip : null,
  };
}
