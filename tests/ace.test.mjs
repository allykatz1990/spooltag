import * as ace from "../web/ace.js";
import assert from "node:assert/strict";
const f = { spoolId: 12, brand: "Deeplee", material: "PLA+", colorHex: "1017B3", nozzleMin: 220, nozzleMax: 230, bedMin: 60, bedMax: 70, diameterMm: 1.75, weightG: 1000, lengthM: 335 };
const pages = ace.encode(f);
const hex = ace.pagesToHex(pages);
console.log(hex);
assert.equal(hex[4], "7B006500");
assert.equal(hex[5], "534D3132"); // "SM12"
assert.equal(hex[31], "E8030000"); // 1000 g, matches documented example
assert.equal(hex[30].slice(0, 4), "AF00"); // 175
const d = ace.decode(hex);
assert.equal(d.sku, "SM12"); assert.equal(d.spoolId, 12); assert.equal(d.brand, "Deeplee"); assert.equal(d.material, "PLA+");
assert.equal(d.colorHex, "1017B3"); assert.equal(d.nozzleMin, 220); assert.equal(d.bedMax, 70); assert.equal(d.lengthM, 335);
ace.setColorOrder("BGR"); assert.equal(ace.pagesToHex(ace.encode(f))[20], "FFB31710"); assert.equal(ace.decode(ace.pagesToHex(ace.encode(f))).colorHex, "1017B3"); ace.setColorOrder("BGR");
assert.equal(ace.pagesToHex(ace.encode({ ...f, colorHex: "000000" }))[20], "FF010101");
for (const [s, v] of [["SM8", 8], ["sm08", 8], ["SM0", null], ["SM-8", null], ["AHPLLB-103", null]]) assert.equal(ace.spoolIdFromSku(s), v, s);
// documented example tag from the format README
const ex = ace.decode({ 4: "7B006500", 5: "4148504C", 6: "4C422D31", 7: "30330000", 8: "00000000", 10: "41430000", 15: "504C4100", 24: "C800D200", 29: "32003C00", 30: "AF004A01", 31: "E8030000" });
assert.equal(ex.sku, "AHPLLB-103"); assert.equal(ex.brand, "AC"); assert.equal(ex.nozzleMax, 210); assert.equal(ex.lengthM, 330); assert.equal(ex.spoolId, null);
console.log("length 1kg PLA+ @1.24:", ace.lengthMeters(1000, 1.24, 1.75), "m");
// Verified on ACE Pro 2: blue must be written A B G R
assert.equal(ace.COLOR_ORDER, "BGR");
assert.equal(ace.pagesToHex(ace.encode({ ...f, colorHex: "0000FF" }))[20], "FFFF0000");
console.log("ALL OK");

// Generic temperatures for the New filament form (added 2026-12): every ACE material has a row,
// lookups ignore case, unknown variants fall back to their base material, then to PLA.
for (const m of ace.ACE_MATERIALS) assert.ok(ace.GENERIC_TEMPS[m], `GENERIC_TEMPS missing ${m}`);
assert.deepEqual(ace.genericTemps("asa"), { nozzle: 255, bed: 100 });
assert.deepEqual(ace.genericTemps("PETG-HF"), ace.GENERIC_TEMPS["PETG"]);
assert.deepEqual(ace.genericTemps("mystery"), ace.GENERIC_TEMPS["PLA"]);
// Tag-write fallback ranges now cover materials that used to get PLA-like numbers.
assert.deepEqual(ace.defaultTemps("PPS"), [300, 330, 100, 120]);
assert.deepEqual(ace.defaultTemps("PA6-CF"), [270, 300, 70, 90]);
console.log("GENERIC TEMPS OK");
