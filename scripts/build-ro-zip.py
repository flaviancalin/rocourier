#!/usr/bin/env python3
"""Builds app/data/ro-zip.js, the Romanian postal code table used by app/services/ro-zip.server.js.

Sources:
  - Poșta Română, "infocod cu SIRUTA" (May 2016), data.gov.ro, licence OGL-ROU-1.0
    https://data.gov.ro/dataset/coduri-postale-romania
  - OpenStreetMap addresses with addr:postcode (Overpass export), © OpenStreetMap contributors, ODbL.
    Only used to add streets of the big cities that are missing from the Poșta Română file.

Usage (needs xlrd 2.x):
  python3 -I scripts/build-ro-zip.py infocod.xls osm.csv app/data/ro-zip.js

The Overpass export is a "|"-separated CSV with the header
  addr:city|addr:place|addr:street|addr:housenumber|addr:postcode
(query: nwr["addr:postcode"]["addr:street"] inside the Romania area).

Output shape (keys are normalized: lowercase, no diacritics, no punctuation):
  {
    "v": 1, "sources": [...],
    "counties": { countyKey: countyName },
    "loc":  { countyKey: { localityKey: [localityName, zip | [zip, ...]] } },  # one code per locality
    "big":  { countyKey: { cityKey: { "n": cityName, "s": { streetKey: [streetName, [[zip, spec, type?], ...], "osm"?] } } } }
  }
spec is the house-number part of the Poșta Română row without "nr. " ("1-25; 14-36"),
"b:" + block list for block rows, "" for the whole street.
"""
import csv
import json
import re
import sys
import unicodedata
from collections import Counter, defaultdict

import xlrd

DIA = str.maketrans("ăâîșşțţĂÂÎȘŞȚŢ", "aaissttAAISSTT")

def norm(s):
    s = str(s or "").translate(DIA)
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()
    s = re.sub(r"[^a-z0-9 ]+", " ", s.lower())
    return re.sub(r"\s+", " ", s).strip()

# Must stay in sync with streetKey() in app/services/ro-zip.server.js
STREET_TYPES = {
    "strada", "str", "stradela", "bulevardul", "bulevard", "bdul", "bd", "blvd", "soseaua", "sosea", "sos", "calea", "cale",
    "aleea", "alee", "al", "piata", "pta", "intrarea", "intrare", "intr", "splaiul", "splai", "spl", "drumul", "drum",
    "fundatura", "fundac", "prelungirea", "prelungire", "prel", "pasaj", "pasajul", "ulita", "trecatoarea", "trecatoare",
    "parcul", "parc", "colonia", "colonie", "cartierul", "cartier", "scuar", "piateta",
}
TITLES = {
    "arh", "arhitect", "dr", "doctor", "gen", "general", "prof", "profesor", "ing", "inginer", "av", "aviator", "cpt", "capitan",
    "lt", "locotenent", "col", "colonel", "mr", "maior", "slt", "plt", "sg", "sergent", "pr", "preot", "sf", "sfantul", "sfanta",
    "sfintii", "mitropolit", "episcop", "poet", "pictor", "erou", "eroul", "cap", "serg", "acad", "academician", "cdor", "comandor",
    "amiral", "mares", "maresal", "voievod", "voievodul", "domnitor", "dl", "conf", "lector", "ec", "economist", "inv", "invatator",
    "de", "la", "din", "cu", "si", "lui", "al", "a", "nr", "g", "ral",
}

def street_key(name):
    toks = norm(name).split()
    while toks and toks[0] in STREET_TYPES:
        toks = toks[1:]
    toks = [t for t in toks if t not in TITLES]
    return " ".join(sorted(set(toks)))

TYPE_CODES = {"strada": "str", "bulevard": "bd", "sosea": "sos", "cale": "cal", "alee": "al", "piata": "pta", "intrare": "intr",
              "splai": "spl", "drum": "drum", "fundatura": "fnd", "fundac": "fnd", "prelungire": "prel"}

def type_code(t):
    k = norm(t).split(" ")[0] if norm(t) else ""
    return TYPE_CODES.get(k, k[:4])

def county_key(c):
    k = norm(c)
    return "bucuresti" if k.startswith("bucuresti") or k == "bucharest" else k

def city_key(c):
    return norm(c)

def zip6(v):
    if isinstance(v, float):
        v = int(v)
    v = str(v).strip()
    return v.zfill(6) if re.fullmatch(r"\d{1,6}", v) else None

def spec_of(v):
    v = str(v or "").strip()
    if not v:
        return ""
    if re.match(r"(?i)^bl\.?\s*", v):
        return "b:" + re.sub(r"(?i)^bl\.?\s*", "", v)
    return re.sub(r"(?i)^nr\.?\s*", "", v)

COMMA = str.maketrans("şţŞŢ", "șțȘȚ")

def main(xls, osm_csv, out):
    book = xlrd.open_workbook(xls)
    counties = {}
    loc = defaultdict(dict)
    big = defaultdict(dict)

    def add_street(ck, cityname, street_type, street_name, spec, z):
        cik = city_key(cityname)
        city = big[ck].setdefault(cik, {"n": cityname.strip(), "s": {}})
        sk = street_key(street_name)
        if not sk:
            return
        display = f"{street_type.strip()} {street_name.strip()}".strip()
        entry = city["s"].setdefault(sk, [display, []])
        pair = [z, spec, type_code(street_type)]
        if pair not in entry[1]:
            entry[1].append(pair)

    # Bucharest
    sh = book.sheet_by_name("Bucuresti")
    counties["bucuresti"] = "București"
    for r in range(1, sh.nrows):
        row = sh.row_values(r)
        z = zip6(row[3])
        if z:
            add_street("bucuresti", "București", row[0], row[1], spec_of(row[2]), z)

    # Cities over 50,000
    sh = book.sheet_by_name("Localitati peste 50.000 loc")
    for r in range(1, sh.nrows):
        row = sh.row_values(r)
        z = zip6(row[5])
        if not z:
            continue
        ck = county_key(row[0])
        counties.setdefault(ck, str(row[0]).strip())
        add_street(ck, str(row[1]).strip(), row[2], row[3], spec_of(row[4]), z)

    # Everything else: one code per locality
    sh = book.sheet_by_name("Localitati sub 50.000 loc")
    for r in range(1, sh.nrows):
        row = sh.row_values(r)
        z = zip6(row[3])
        if not z or not str(row[1]).strip():
            continue
        ck = county_key(row[1])
        counties.setdefault(ck, str(row[1]).strip())
        name = str(row[2]).strip()
        lk = city_key(name)
        cur = loc[ck].get(lk)
        if not cur:
            loc[ck][lk] = [name, z]
        else:
            zs = cur[1] if isinstance(cur[1], list) else [cur[1]]
            if z not in zs:
                zs.append(z)
            cur[1] = zs if len(zs) > 1 else zs[0]

    # OpenStreetMap: streets of big cities that Poșta Română doesn't list
    city_index = defaultdict(list)  # cityKey -> [countyKey]
    prefixes = {}
    for ck, cities in big.items():
        for cik, c in cities.items():
            city_index[cik].append(ck)
            prefixes[(ck, cik)] = {z[:3] for s in c["s"].values() for z, *_ in s[1]}
    city_index["bucharest"] = ["bucuresti"]
    osm = defaultdict(Counter)
    names = {}
    with open(osm_csv, newline="", encoding="utf-8") as f:
        rd = csv.reader(f, delimiter="|")
        next(rd, None)
        for row in rd:
            if len(row) < 5:
                continue
            city, place, street, _no, pc = row[:5]
            cik = city_key(city or place)
            z = zip6(pc)
            if not z or cik not in city_index or len(city_index[cik]) != 1:
                continue
            ck = city_index[cik][0]
            if cik == "bucharest":
                cik = "bucuresti"
            sk = street_key(street)
            if not sk:
                continue
            osm[(ck, cik, sk)][z] += 1
            names[(ck, cik, sk)] = street.strip()
    added = 0
    for (ck, cik, sk), cnt in osm.items():
        city = big[ck][cik]
        if sk in city["s"]:
            continue
        z, n = cnt.most_common(1)[0]
        # the code must look like the city's codes, and most addresses must agree
        if z[:3] not in prefixes[(ck, cik)] or n < 0.6 * sum(cnt.values()):
            continue
        city["s"][sk] = [names[(ck, cik, sk)], [[z, ""]], "osm"]
        added += 1

    # The street type only matters when one name is used by several kinds of streets
    # (Șoseaua Păcurari and Strada Păcurari): keep it there, drop it elsewhere.
    for cities in big.values():
        for c in cities.values():
            for entry in c["s"].values():
                if len({r[2] for r in entry[1] if len(r) > 2}) <= 1:
                    entry[1] = [r[:2] for r in entry[1]]

    data = {
        "v": 1,
        "sources": [
            "Poșta Română, nomenclatorul codurilor poștale (mai 2016), data.gov.ro, OGL-ROU-1.0",
            "© OpenStreetMap contributors, ODbL (străzi lipsă din orașele mari)",
        ],
        "counties": counties,
        "loc": loc,
        "big": big,
    }
    with open(out, "w", encoding="utf-8") as f:
        # cedilla ş/ţ (old files) -> comma-below ș/ț
        f.write("// Generated by scripts/build-ro-zip.py. Do not edit by hand.\n// " + " | ".join(data["sources"]) + "\nexport default " + json.dumps(data, ensure_ascii=False, separators=(",", ":")).translate(COMMA) + ";\n")
    n_streets = sum(len(c["s"]) for cs in big.values() for c in cs.values())
    print(f"counties {len(counties)}, localities {sum(len(v) for v in loc.values())}, "
          f"big cities {sum(len(v) for v in big.values())}, streets {n_streets} (+{added} from OSM)")

if __name__ == "__main__":
    main(*sys.argv[1:4])
