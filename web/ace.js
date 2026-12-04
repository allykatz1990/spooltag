// Anycubic ACE RFID tag format (NTAG213/215/216 or Ultralight C, raw pages).
// Layout as documented publicly by the ACE-RFID project's README; this is an
// independent implementation.
//
// page 4      7B 00 65 00            header
// pages 5-8   SKU, ASCII, 16 bytes    -> "SM<spoolman id>" (Rinkhals spoolkid_ac)
// pages 10-13 brand, ASCII, 16 bytes
// pages 15-18 material type, ASCII, 16 bytes
// page 20     colour: A B G R (verified on an ACE Pro 2: A R G B shows blue as red)
// page 24     nozzle temp min, max   (uint16 LE each)
// page 29     bed temp min, max      (uint16 LE each)
// page 30     diameter*100, length m (uint16 LE each)
// page 31     net weight g           (uint16 LE) + 00 00

// Page 20 byte order. "BGR" (A B G R) verified 2026-12-03: a tag written A R G B
// with blue 0000FF was reported by the ACE as FF0000.
export let COLOR_ORDER = "BGR";
export function setColorOrder(o) { COLOR_ORDER = o === "BGR" ? "BGR" : "RGB"; }

export const ACE_MATERIALS = ["PLA", "PLA+", "PLA-CF", "PETG", "PETG-CF", "PET", "PET-CF", "PCTG",
  "ABS", "ASA", "ASA-CF", "HIPS", "TPU", "PA", "PA-CF", "PA-GF", "PA6-CF", "PAHT-CF", "PC",
  "PP", "PP-CF", "PPS", "PPS-CF", "PVA", "BVOH", "PEBA", "PBT"];

// Fallback temperature ranges [nozzleMin, nozzleMax, bedMin, bedMax] when Spoolman has none.
const DEFAULT_TEMPS = {
  "PLA": [195, 225, 55, 65], "PLA+": [205, 220, 55, 65], "PLA-CF": [210, 235, 50, 65],
  "PETG": [230, 250, 70, 85], "PCTG": [240, 260, 70, 85], "ABS": [230, 255, 90, 105],
  "ASA": [240, 265, 90, 105], "TPU": [210, 235, 40, 60], "PA": [250, 280, 70, 90],
  "PC": [260, 290, 100, 115],
};

const SKU_PAGES = [5, 6, 7, 8], BRAND_PAGES = [10, 11, 12, 13], TYPE_PAGES = [15, 16, 17, 18];

export function skuForSpool(id) { return "SM" + Number(id); }

export function spoolIdFromSku(sku) {
  const m = /^SM0*([1-9][0-9]{0,9})$/i.exec((sku || "").trim());
  return m ? Number(m[1]) : null;
}

function ascii16(str) {
  const out = new Array(16).fill(0);
  const clean = String(str || "").normalize("NFKD").replace(/[^\x20-\x7E]/g, "");
  for (let i = 0; i < Math.min(16, clean.length); i++) out[i] = clean.charCodeAt(i);
  return out;
}
const le16 = (n) => { n = Math.max(0, Math.min(65535, Math.round(n || 0))); return [n & 0xff, n >> 8]; };

export function defaultTemps(material, nozzle, bed) {
  const d = DEFAULT_TEMPS[(material || "").toUpperCase()] || DEFAULT_TEMPS[(material || "").toUpperCase().split("-")[0]] || [200, 230, 55, 65];
  const t = [...d];
  if (nozzle) { t[0] = nozzle; t[1] = nozzle + 10; }
  if (bed) { t[2] = bed; t[3] = bed + 10; }
  return t;
}

// Filament length in metres for `weightG` grams.
export function lengthMeters(weightG, densityGcm3, diameterMm) {
  const d = (diameterMm || 1.75) / 10, rho = densityGcm3 || 1.24;
  const gramsPerMeter = rho * Math.PI * (d / 2) ** 2 * 100;
  return Math.round(weightG / gramsPerMeter);
}

/** fields: {spoolId, brand, material, colorHex, nozzleMin, nozzleMax, bedMin, bedMax, diameterMm, weightG, lengthM}
 *  returns {pageNumber: [4 bytes]} */
export function encode(f) {
  const pages = {};
  const put = (list, bytes) => list.forEach((p, i) => { pages[p] = bytes.slice(i * 4, i * 4 + 4); });
  pages[4] = [0x7B, 0x00, 0x65, 0x00];
  put(SKU_PAGES, ascii16(skuForSpool(f.spoolId)));
  put(BRAND_PAGES, ascii16(f.brand));
  put(TYPE_PAGES, ascii16(f.material));
  let hex = (f.colorHex || "FFFFFF").replace("#", "").slice(0, 6).padEnd(6, "F");
  if (/^0{6}$/.test(hex)) hex = "010101"; // all-zero colour reads as "no colour" on the ACE
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  pages[20] = COLOR_ORDER === "BGR" ? [0xFF, b, g, r] : [0xFF, r, g, b];
  pages[24] = [...le16(f.nozzleMin), ...le16(f.nozzleMax)];
  pages[29] = [...le16(f.bedMin), ...le16(f.bedMax)];
  pages[30] = [...le16((f.diameterMm || 1.75) * 100), ...le16(f.lengthM)];
  pages[31] = [...le16(f.weightG), 0, 0];
  return pages;
}

const hexToBytes = (h) => (h || "").match(/../g)?.map((x) => parseInt(x, 16)) || [];
const bytesToHex = (b) => b.map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
const str = (bytes) => String.fromCharCode(...bytes.filter((c) => c >= 0x20 && c <= 0x7E)).trim();
const u16 = (b, o) => b[o] | (b[o + 1] << 8);

/** pagesHex: {"4": "7B006500", ...} (strings) -> decoded fields, or null if not an ACE tag */
export function decode(pagesHex) {
  const page = (n) => hexToBytes(pagesHex[n] || pagesHex[String(n)] || "");
  const join = (list) => list.flatMap(page);
  const head = page(4);
  if (head.length < 4) return null;
  const isAce = head[0] === 0x7B && head[2] === 0x65;
  const c = page(20);
  const rgb = c.length === 4 ? (COLOR_ORDER === "BGR" ? [c[3], c[2], c[1]] : [c[1], c[2], c[3]]) : null;
  const t = page(24), bed = page(29), fil = page(30), w = page(31);
  const sku = str(join(SKU_PAGES));
  return {
    isAce, sku, spoolId: spoolIdFromSku(sku),
    brand: str(join(BRAND_PAGES)), material: str(join(TYPE_PAGES)),
    colorHex: rgb ? bytesToHex(rgb) : null, colorRaw: c.length ? bytesToHex(c) : null,
    nozzleMin: t.length ? u16(t, 0) : null, nozzleMax: t.length ? u16(t, 2) : null,
    bedMin: bed.length ? u16(bed, 0) : null, bedMax: bed.length ? u16(bed, 2) : null,
    diameterMm: fil.length ? u16(fil, 0) / 100 : null, lengthM: fil.length ? u16(fil, 2) : null,
    weightG: w.length ? u16(w, 0) : null,
  };
}

export function pagesToHex(pages) {
  const out = {};
  for (const [k, v] of Object.entries(pages)) out[k] = bytesToHex(v);
  return out;
}
