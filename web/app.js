import * as ace from "./ace.js";

// ---------- config ----------
// Runtime settings served by the container (see .env): {spoolmanUiUrl}
let CONFIG = { spoolmanUiUrl: "" };
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

// ---------- tiny helpers ----------
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtG = (g) => (g == null ? "–" : `${Math.round(g)} g`);
const view = $("#view");

async function http(base, path, opts = {}) {
  const res = await fetch(base + path, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== "string" ? JSON.stringify(opts.body) : opts.body,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new Error((data && (data.message || data.detail?.[0]?.msg || data.error?.message)) || `${res.status} ${res.statusText}`);
  return data;
}
const sm = (p, o) => http("spoolman/api/v1", p, o);
const mr = (p, o) => http("moonraker", p, o);

function toast(msg, kind = "") {
  const t = document.createElement("div");
  t.className = `toast ${kind}`;
  t.textContent = msg;
  $("#toasts").append(t);
  setTimeout(() => t.remove(), 3800);
}

// ---------- NFC bridge (native Android wrapper) ----------
const nfc = {
  native: typeof window.SpoolTagNative !== "undefined",
  pending: null,
  seq: 0,
  info() {
    if (!this.native) return { available: false, enabled: false };
    try { return JSON.parse(window.SpoolTagNative.info()); } catch { return { available: false, enabled: false }; }
  },
  // mode: "read" | "write"; pages: {n: [4 bytes]} for write
  request(mode, pages, prompt, { force = false } = {}) {
    if (!this.native) return Promise.reject(new Error("NFC needs the SpoolTag Android app"));
    this.cancel();
    const reqId = String(++this.seq);
    return new Promise((resolve, reject) => {
      this.pending = { reqId, resolve, reject };
      showNfcSheet(prompt || (mode === "write" ? "Hold the tag to the back of your phone to write it" : "Hold a tag to the back of your phone"));
      if (mode === "write") window.SpoolTagNative.write(reqId, JSON.stringify({ ...ace.pagesToHex(pages), ...(force ? { force: true } : {}) }));
      else window.SpoolTagNative.read(reqId);
    });
  },
  cancel() {
    if (this.pending) { this.pending.reject(new Error("cancelled")); this.pending = null; }
    if (this.native) try { window.SpoolTagNative.cancel(); } catch {}
    hideNfcSheet();
  },
};
window.SpoolTagNfc = {
  _result(json) {
    const r = JSON.parse(json);
    const p = nfc.pending;
    if (!p || p.reqId !== String(r.reqId)) return;
    if (!r.ok && String(r.error).startsWith("FACTORY_SKU:")) {
      // The app refused to overwrite a tag that already carries an Anycubic SKU.
      nfc.pending = null; hideNfcSheet();
      try { window.SpoolTagNative.cancel(); } catch {}
      const e = new Error("factory"); e.sku = String(r.error).slice(12); e.uid = r.uid;
      p.reject(e); return;
    }
    if (!r.ok) { $("#nfc-msg").textContent = r.error + " — try again"; $("#nfc-sheet").classList.add("err"); return; } // keep waiting
    nfc.pending = null;
    hideNfcSheet();
    p.resolve(r);
  },
  _scan(json) { // tag tapped while nothing was waiting for it
    const r = JSON.parse(json);
    if (r.ok) openScanned(r);
  },
};
function showNfcSheet(msg) {
  $("#nfc-msg").textContent = msg;
  $("#nfc-sheet").classList.remove("err");
  $("#nfc-sheet").hidden = false;
}
function hideNfcSheet() { $("#nfc-sheet").hidden = true; }
$("#nfc-cancel").onclick = () => nfc.cancel();

// ---------- data ----------
const cache = { spools: null, filaments: null, vendors: null };
async function loadSpools(force) {
  if (!cache.spools || force) cache.spools = await sm("/spool?allow_archived=true");
  return cache.spools;
}
async function loadFilaments(force) {
  if (!cache.filaments || force) cache.filaments = await sm("/filament");
  return cache.filaments;
}
async function loadVendors(force) {
  if (!cache.vendors || force) cache.vendors = await sm("/vendor");
  return cache.vendors;
}
// A spool can carry up to MAX_TAGS tags (e.g. one per side), all written with the same SM<id> SKU.
// Their UIDs are stored comma-separated in Spoolman's nfc_uid extra field.
const MAX_TAGS = 2;
const uidsOf = (s) => {
  let v = "";
  try { v = JSON.parse(s.extra?.nfc_uid || '""') || ""; } catch {}
  return String(v).split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
};
const saveUids = (id, uids) => sm(`/spool/${id}`, { method: "PATCH", body: { extra: { nfc_uid: JSON.stringify(uids.join(",")) } } });
const swatch = (hex) => `<span class="sw" style="--c:#${esc(hex || "888888")}"></span>`;
const spoolTitle = (s) => `${esc(s.filament.vendor?.name || "")} ${esc(s.filament.name || "")}`.trim();

function remainingBar(s) {
  const total = s.initial_weight || s.filament.weight || 1000;
  const pct = Math.max(0, Math.min(100, ((s.remaining_weight ?? total) / total) * 100));
  return `<div class="bar"><i style="width:${pct}%"></i></div>`;
}

// ---------- routing ----------
const routes = {
  "spools": renderSpools,
  "ace": renderAce,
  "new": renderNew,
  "spool": renderSpool,
  "tools": renderTools,
};
let pollTimer = null;
async function route() {
  clearInterval(pollTimer);
  const [name, arg] = (location.hash.replace(/^#\/?/, "") || "spools").split("/");
  document.querySelectorAll("nav a").forEach((a) => a.classList.toggle("on", a.dataset.r === name));
  const fn = routes[name] || renderSpools;
  try { await fn(arg); } catch (e) { view.innerHTML = `<div class="card err">${esc(e.message)}</div>`; }
}
window.addEventListener("hashchange", route);

// ---------- Spools (inventory) ----------
async function renderSpools() {
  view.innerHTML = `<div class="loading">Loading spools…</div>`;
  const spools = await loadSpools(true);
  const q = LS.get("q", "");
  const showArchived = LS.get("arch", false);
  view.innerHTML = `
    <div class="row gap">
      <input id="q" type="search" placeholder="Search spools" value="${esc(q)}">
      <a class="btn" href="#/new">+ New</a>
    </div>
    <label class="chk"><input id="arch" type="checkbox" ${showArchived ? "checked" : ""}> Show archived</label>
    <div id="list" class="list"></div>`;
  const draw = () => {
    const term = $("#q").value.toLowerCase();
    const arch = $("#arch").checked;
    LS.set("q", $("#q").value); LS.set("arch", arch);
    const rows = spools
      .filter((s) => arch || !s.archived)
      .filter((s) => !term || `${s.id} ${s.filament.vendor?.name} ${s.filament.name} ${s.filament.material} ${s.location || ""}`.toLowerCase().includes(term))
      .sort((a, b) => a.archived - b.archived || a.id - b.id);
    $("#list").innerHTML = rows.length ? rows.map((s) => `
      <a class="item ${s.archived ? "dim" : ""}" href="#/spool/${s.id}">
        ${swatch(s.filament.color_hex)}
        <div class="grow">
          <div class="t">${spoolTitle(s)} <span class="muted">#${s.id}</span></div>
          <div class="s">${esc(s.filament.material || "")} · ${fmtG(s.remaining_weight)} left${s.location ? " · " + esc(s.location) : ""}</div>
          ${remainingBar(s)}
        </div>
        <span class="tag ${uidsOf(s).length ? "ok" : ""}" title="${uidsOf(s).length} tag(s)">${uidsOf(s).length ? `${uidsOf(s).length} TAG${uidsOf(s).length > 1 ? "S" : ""}` : "—"}</span>
      </a>`).join("") : `<div class="empty">No spools match.</div>`;
  };
  $("#q").oninput = draw; $("#arch").onchange = draw;
  draw();
}

// ---------- Spool detail ----------
async function renderSpool(id) {
  view.innerHTML = `<div class="loading">Loading…</div>`;
  const s = await sm(`/spool/${Number(id)}`);
  const f = s.filament;
  const uids = uidsOf(s);
  view.innerHTML = `
    <a class="back" href="#/spools">‹ Spools</a>
    <div class="card hero">
      ${swatch(f.color_hex)}
      <div class="grow">
        <h2>${spoolTitle(s)}</h2>
        <div class="muted">Spool #${s.id} · ${esc(f.material || "")} · ${f.diameter || 1.75} mm${s.archived ? " · <b>archived</b>" : ""}</div>
      </div>
    </div>
    <div class="card">
      <div class="kv"><span>Remaining</span><b>${fmtG(s.remaining_weight)}</b></div>
      ${remainingBar(s)}
      <div class="kv"><span>Used</span><span>${fmtG(s.used_weight)}</span></div>
      <div class="kv"><span>Last used</span><span>${s.last_used ? new Date(s.last_used).toLocaleString() : "never"}</span></div>
      <div class="kv"><span>Tags</span><span>${uids.length ? `${uids.map((u) => `<code>${esc(u)}</code>`).join(" ")} · SKU <code>${ace.skuForSpool(s.id)}</code>` : "not tagged"}</span></div>
    </div>
    <div class="card">
      <label>Remaining weight (g)<input id="rem" type="number" inputmode="decimal" value="${Math.round(s.remaining_weight ?? 0)}"></label>
      <label>Location<input id="loc" value="${esc(s.location || "")}" placeholder="e.g. Shelf A, ACE slot 2, Dry box"></label>
      <button id="save" class="btn wide">Save</button>
    </div>
    <div class="actions">
      <button id="write" class="btn primary wide">${uids.length ? "Rewrite tags" : "Write tags"}</button>
      <button id="link" class="btn wide">Link a tag without writing (factory tags)</button>
      <button id="toace" class="btn wide">Put in ACE…</button>
      <button id="arch" class="btn wide">${s.archived ? "Unarchive" : "Archive (empty)"}</button>
      ${CONFIG.spoolmanUiUrl ? `<a class="btn wide" href="${esc(CONFIG.spoolmanUiUrl)}/spool/show/${s.id}" target="_blank" rel="noopener">Open in Spoolman</a>` : ""}
    </div>`;
  $("#save").onclick = async () => {
    try {
      await sm(`/spool/${s.id}`, { method: "PATCH", body: { remaining_weight: Number($("#rem").value), location: $("#loc").value || null } });
      cache.spools = null; toast("Saved", "ok"); renderSpool(s.id);
    } catch (e) { toast(e.message, "err"); }
  };
  $("#arch").onclick = async () => {
    await sm(`/spool/${s.id}`, { method: "PATCH", body: { archived: !s.archived } });
    cache.spools = null; toast(s.archived ? "Unarchived" : "Archived", "ok"); renderSpool(s.id);
  };
  $("#write").onclick = () => writeTagFlow(s);
  $("#link").onclick = () => linkTagFlow(s);
  $("#toace").onclick = () => putInAceDialog(s);
}

// ---------- Write tag ----------
function tagFieldsFor(s) {
  const f = s.filament;
  const [nMin, nMax, bMin, bMax] = ace.defaultTemps(f.material, f.settings_extruder_temp, f.settings_bed_temp);
  const weight = Math.round(s.initial_weight || f.weight || 1000);
  return {
    spoolId: s.id, brand: f.vendor?.name || "Generic", material: (f.material || "PLA").toUpperCase(),
    colorHex: f.color_hex || "FFFFFF", nozzleMin: nMin, nozzleMax: nMax, bedMin: bMin, bedMax: bMax,
    diameterMm: f.diameter || 1.75, weightG: weight, lengthM: ace.lengthMeters(weight, f.density, f.diameter),
  };
}

// Resolves (true = written) when the dialog and any write have finished.
function writeTagFlow(s, { navigate = true } = {}) {
  return new Promise((done) => writeTagDialog(s, navigate, done));
}
function writeTagDialog(s, navigate, done) {
  const fields = tagFieldsFor(s);
  const matOk = ace.ACE_MATERIALS.includes(fields.material);
  const sheet = document.createElement("dialog");
  sheet.className = "dlg";
  sheet.innerHTML = `
    <h3>Write tags for spool #${s.id}</h3>
    <div class="seg"><button id="w-2" class="on">2 tags (left + right)</button><button id="w-1">1 tag</button></div>
    <div class="kv"><span>SKU</span><code>${ace.skuForSpool(s.id)}</code></div>
    <div class="kv"><span>Brand</span><span>${esc(fields.brand)}</span></div>
    <label>Material
      <select id="w-mat">${[...new Set([fields.material, ...ace.ACE_MATERIALS])].map((m) => `<option ${m === fields.material ? "selected" : ""}>${esc(m)}</option>`).join("")}</select>
    </label>
    ${matOk ? "" : `<div class="warn">“${esc(fields.material)}” isn't a material the ACE is known to accept — pick the closest one.</div>`}
    <div class="kv"><span>Colour</span><span>${swatch(fields.colorHex)} #${esc(fields.colorHex)}</span></div>
    <div class="grid2">
      <label>Nozzle min<input id="w-n1" type="number" value="${fields.nozzleMin}"></label>
      <label>Nozzle max<input id="w-n2" type="number" value="${fields.nozzleMax}"></label>
      <label>Bed min<input id="w-b1" type="number" value="${fields.bedMin}"></label>
      <label>Bed max<input id="w-b2" type="number" value="${fields.bedMax}"></label>
    </div>
    <div class="kv"><span>Weight / length</span><span>${fields.weightG} g · ${fields.lengthM} m</span></div>
    <div class="row gap end">
      <button class="btn" value="cancel" id="w-cancel">Cancel</button>
      <button class="btn primary" id="w-go">Write</button>
    </div>`;
  document.body.append(sheet);
  sheet.showModal();
  const close = () => { sheet.close(); sheet.remove(); };
  $("#w-cancel", sheet).onclick = () => { close(); done(false); };
  sheet.addEventListener("cancel", () => { sheet.remove(); done(false); });
  let want = MAX_TAGS;
  const setWant = (n) => { want = n; $("#w-2", sheet).classList.toggle("on", n === 2); $("#w-1", sheet).classList.toggle("on", n === 1); };
  $("#w-2", sheet).onclick = () => setWant(2); $("#w-1", sheet).onclick = () => setWant(1);
  $("#w-go", sheet).onclick = async () => {
    Object.assign(fields, {
      material: $("#w-mat", sheet).value,
      nozzleMin: +$("#w-n1", sheet).value, nozzleMax: +$("#w-n2", sheet).value,
      bedMin: +$("#w-b1", sheet).value, bedMax: +$("#w-b2", sheet).value,
    });
    close();
    const pages = ace.encode(fields);
    const written = [];
    try {
      for (let n = 1; n <= want; n++) {
        const side = want === 1 ? "the tag" : n === 1 ? "the first tag (left side)" : "the other tag (right side)";
        let r;
        for (;;) {
          try {
            const prompt = `Spool #${s.id}: hold ${side} to the back of your phone${want > 1 ? ` (${n} of ${want})` : ""}`;
            try {
              r = await nfc.request("write", pages, prompt);
            } catch (e) {
              if (e.message !== "factory") throw e;
              const ok = await confirmDialog("This tag already has an Anycubic code",
                `It carries SKU <code>${esc(e.sku)}</code>. Factory Anycubic tags are read-only — for those, use <b>Link a tag</b> instead. If it's a tag you wrote yourself with another app, it's fine to overwrite.`,
                "Overwrite it");
              if (!ok) throw new Error("cancelled");
              r = await nfc.request("write", pages, prompt, { force: true });
            }
          } catch (e) {
            if (e.message === "cancelled" && written.length) { r = null; break; } // stop after first tag: keep it
            throw e;
          }
          if (!written.includes(r.uid)) break;
          toast("That's the same tag — hold the other one", "err");
        }
        if (!r) break;
        const back = ace.decode(r.pages);
        if (!back || back.spoolId !== s.id) throw new Error("Wrote the tag but reading it back didn't match — try again");
        written.push(r.uid.toUpperCase());
      }
      if (!written.length) { done(false); return; }
      // A tag belongs to one spool: remove these UIDs from any other spool.
      const spools = await loadSpools(true);
      for (const o of spools) {
        if (o.id === s.id) continue;
        const keep = uidsOf(o).filter((u) => !written.includes(u));
        if (keep.length !== uidsOf(o).length) await saveUids(o.id, keep);
      }
      // Newly written tags first, then keep older ones (e.g. the other side) up to MAX_TAGS.
      const current = spools.find((o) => o.id === s.id) || s;
      const uids = [...written, ...uidsOf(current).filter((u) => !written.includes(u))].slice(0, MAX_TAGS);
      await saveUids(s.id, uids);
      cache.spools = null;
      toast(`${written.length} tag${written.length > 1 ? "s" : ""} written for spool #${s.id}`, "ok");
      if (navigate) renderSpool(s.id);
      done(true);
    } catch (e) {
      if (e.message !== "cancelled") toast(e.message, "err");
      if (written.length) toast(`${written.length} tag already written — rewrite to finish`, "err");
      done(false);
    }
  };
}

// ---------- Dialog helpers ----------
function dialog(html) {
  const d = document.createElement("dialog");
  d.className = "dlg";
  d.innerHTML = html;
  document.body.append(d);
  d.showModal();
  d.addEventListener("close", () => d.remove());
  return d;
}
function confirmDialog(title, bodyHtml, okLabel = "OK") {
  return new Promise((resolve) => {
    const d = dialog(`<h3>${esc(title)}</h3><p>${bodyHtml}</p>
      <div class="row gap end"><button class="btn" id="c-no">Cancel</button><button class="btn primary" id="c-yes">${esc(okLabel)}</button></div>`);
    $("#c-no", d).onclick = () => { d.close(); resolve(false); };
    $("#c-yes", d).onclick = () => { d.close(); resolve(true); };
    d.addEventListener("cancel", () => resolve(false));
  });
}
// Resolves with the chosen spool, or null.
async function pickSpool(title) {
  const spools = (await loadSpools(true)).filter((x) => !x.archived);
  return new Promise((resolve) => {
    const d = dialog(`<h3>${esc(title)}</h3>
      <input id="p-q" type="search" placeholder="Search">
      <div class="list compact" id="p-list"></div>
      <div class="row gap end" style="margin-top:12px"><button class="btn" id="p-cancel">Cancel</button></div>`);
    const draw = () => {
      const t = $("#p-q", d).value.toLowerCase();
      $("#p-list", d).innerHTML = spools
        .filter((x) => !t || `${x.id} ${x.filament.vendor?.name} ${x.filament.name} ${x.filament.material}`.toLowerCase().includes(t))
        .map((x) => `<button class="item" data-id="${x.id}">${swatch(x.filament.color_hex)}<div class="grow" style="text-align:left">
          <div class="t">${spoolTitle(x)} <span class="muted">#${x.id}</span></div><div class="s">${esc(x.filament.material || "")} · ${fmtG(x.remaining_weight)}</div></div></button>`).join("")
        || `<div class="empty">No spools</div>`;
      $("#p-list", d).querySelectorAll("[data-id]").forEach((b) => b.onclick = () => { d.close(); resolve(spools.find((x) => x.id === +b.dataset.id)); });
    };
    $("#p-q", d).oninput = draw;
    $("#p-cancel", d).onclick = () => { d.close(); resolve(null); };
    d.addEventListener("cancel", () => resolve(null));
    draw();
  });
}

// ---------- Tags without writing (factory Anycubic tags) ----------
// Add a tag UID to a spool (newest first, max MAX_TAGS) and remove it from any other spool.
async function addUid(spoolId, uid) {
  uid = String(uid).toUpperCase();
  const spools = await loadSpools(true);
  for (const o of spools) {
    if (o.id !== spoolId && uidsOf(o).includes(uid)) await saveUids(o.id, uidsOf(o).filter((u) => u !== uid));
  }
  const me = spools.find((o) => o.id === spoolId);
  await saveUids(spoolId, [uid, ...uidsOf(me || {}).filter((u) => u !== uid)].slice(0, MAX_TAGS));
  cache.spools = null;
}

async function linkTagFlow(s) {
  try {
    const r = await nfc.request("read", null, `Hold spool #${s.id}'s tag to the back of your phone (it won't be changed)`);
    const d = ace.decode(r.pages || {});
    if (d?.spoolId && d.spoolId !== s.id) {
      const ok = await confirmDialog("This tag belongs to another spool", `It was written for spool #${d.spoolId}. The ACE will keep reading it as #${d.spoolId}. Link it here anyway?`, "Link anyway");
      if (!ok) return;
    }
    await addUid(s.id, r.uid);
    if (d?.isAce && d.sku && !d.spoolId && !s.filament.article_number) {
      // Remember the factory product code; lets Rinkhals' spool_auto_match find this spool.
      await sm(`/filament/${s.filament.id}`, { method: "PATCH", body: { article_number: d.sku } }).catch(() => {});
    }
    toast(`Tag linked to spool #${s.id}`, "ok");
    renderSpool(s.id);
  } catch (e) { if (e.message !== "cancelled") toast(e.message, "err"); }
}

const ANYCUBIC_BRANDS = { "AC": "Anycubic", "ANYCUBIC": "Anycubic" };

async function factorySpoolDialog(r, d) {
  const [filaments, vendors] = await Promise.all([loadFilaments(true), loadVendors(true)]);
  const brand = ANYCUBIC_BRANDS[(d.brand || "").toUpperCase()] || d.brand || "Anycubic";
  const existing = filaments.filter((f) => f.article_number && f.article_number.toUpperCase() === d.sku.toUpperCase());
  const weight = d.weightG > 0 ? d.weightG : 1000;
  const dlg = dialog(`
    <h3>Anycubic factory spool</h3>
    <p class="muted small">SKU <code>${esc(d.sku)}</code> · ${swatch(d.colorHex)} #${esc(d.colorHex || "")} · ${esc(d.material)} · ${d.nozzleMin}–${d.nozzleMax} °C. The tag won't be changed.</p>
    ${existing.length ? `<label>Filament
      <select id="f-fil">${existing.map((f) => `<option value="${f.id}">${esc(f.vendor?.name || "")} ${esc(f.name)}</option>`).join("")}<option value="new">+ New filament from this tag</option></select></label>` : ""}
    <div id="f-new" ${existing.length ? "hidden" : ""}>
      <label>Name<input id="f-name" value="${esc(`${d.material} ${d.colorHex ? "#" + d.colorHex : ""}`.trim())}" placeholder="e.g. PLA Basic Black"></label>
      <div class="grid2">
        <label>Brand<input id="f-brand" value="${esc(brand)}"></label>
        <label>Material<input id="f-mat" value="${esc(d.material)}"></label>
      </div>
    </div>
    <label>Location<input id="f-loc" placeholder="optional"></label>
    <div class="row gap end"><button class="btn" id="f-cancel">Cancel</button><button class="btn primary" id="f-go">Create spool</button></div>`);
  if (existing.length) $("#f-fil", dlg).onchange = (e) => { $("#f-new", dlg).hidden = e.target.value !== "new"; };
  $("#f-cancel", dlg).onclick = () => dlg.close();
  $("#f-go", dlg).onclick = async () => {
    try {
      let filamentId = existing.length && $("#f-fil", dlg).value !== "new" ? +$("#f-fil", dlg).value : null;
      if (!filamentId) {
        const vname = $("#f-brand", dlg).value.trim() || "Anycubic";
        let vendor = vendors.find((v) => v.name.toLowerCase() === vname.toLowerCase());
        if (!vendor) vendor = await sm("/vendor", { method: "POST", body: { name: vname } });
        const f = await sm("/filament", { method: "POST", body: {
          name: $("#f-name", dlg).value.trim() || d.sku, vendor_id: vendor.id, material: $("#f-mat", dlg).value.trim() || d.material,
          color_hex: d.colorHex || undefined, weight, diameter: d.diameterMm || 1.75, density: 1.24, article_number: d.sku,
          settings_extruder_temp: d.nozzleMin || undefined, settings_bed_temp: d.bedMin || undefined } });
        filamentId = f.id;
        cache.filaments = null;
      }
      const sp = await sm("/spool", { method: "POST", body: { filament_id: filamentId, location: $("#f-loc", dlg).value || null,
        extra: { nfc_uid: JSON.stringify(String(r.uid).toUpperCase()) } } });
      dlg.close();
      cache.spools = null;
      toast(`Created spool #${sp.id}`, "ok");
      location.hash = `#/spool/${sp.id}`;
    } catch (e) { toast(e.message, "err"); }
  };
}

// ---------- ACE slot assignment ----------
async function assignGate(gate, spoolId) {
  await mr("/printer/gcode/script", { method: "POST", body: { script: `MMU_SET_SPOOL GATE=${Number(gate)} SPOOLID=${Number(spoolId)}` } });
}
async function gateStatus() {
  const q = await mr("/printer/objects/query?mmu=gate_status,gate_spool_id");
  return q.result.status.mmu;
}

async function putInAceDialog(s) {
  const m = await gateStatus().catch((e) => { toast(`Printer: ${e.message}`, "err"); return null; });
  if (!m) return;
  const d = dialog(`
    <h3>Put spool #${s.id} in the ACE</h3>
    <button class="btn primary wide" id="a-auto">Auto-detect: I'll insert it now</button>
    <p class="muted small">Or pick the slot it's already in:</p>
    <div class="grid2">${m.gate_status.map((st, i) => `<button class="btn" data-g="${i}">Slot ${i + 1}${st ? "" : " (empty)"}</button>`).join("")}</div>
    <div class="row gap end" style="margin-top:12px"><button class="btn" id="a-cancel">Cancel</button></div>`);
  $("#a-cancel", d).onclick = () => d.close();
  d.querySelectorAll("[data-g]").forEach((b) => b.onclick = async () => {
    d.close();
    try { await assignGate(+b.dataset.g, s.id); toast(`Slot ${+b.dataset.g + 1} → spool #${s.id}`, "ok"); }
    catch (e) { toast(e.message, "err"); }
  });
  $("#a-auto", d).onclick = () => { d.close(); autoDetectGate(s); };
}

// Watch for a slot that goes from empty to loaded and assign the spool to it.
async function autoDetectGate(s, timeoutS = 90) {
  let before;
  try { before = (await gateStatus()).gate_status.slice(); } catch (e) { toast(e.message, "err"); return; }
  let cancelled = false;
  showNfcSheet(`Insert spool #${s.id} into an empty ACE slot now…`);
  const cancelBtn = $("#nfc-cancel");
  const prev = cancelBtn.onclick;
  cancelBtn.onclick = () => { cancelled = true; };
  try {
    const end = Date.now() + timeoutS * 1000;
    while (!cancelled && Date.now() < end) {
      await new Promise((res) => setTimeout(res, 1500));
      const now = (await gateStatus().catch(() => null))?.gate_status;
      if (!now) continue;
      const g = now.findIndex((st, i) => st && !before[i]);
      if (g >= 0) {
        await assignGate(g, s.id);
        toast(`Slot ${g + 1} → spool #${s.id}`, "ok");
        return;
      }
      before = now.map((st, i) => st && before[i]); // a slot emptied meanwhile counts as empty
    }
    if (!cancelled) toast("No slot was loaded — pick the slot by hand", "err");
  } finally {
    cancelBtn.onclick = prev;
    hideNfcSheet();
  }
}

// ---------- Scan (passive tap or Scan button) ----------
async function openScanned(r) {
  const d = ace.decode(r.pages || {});
  const spools = await loadSpools(true);
  let s = d?.spoolId ? spools.find((x) => x.id === d.spoolId) : null;
  if (!s) s = spools.find((x) => uidsOf(x).includes(String(r.uid).toUpperCase()));
  if (s) { toast(`Spool #${s.id}: ${s.filament.name}`, "ok"); location.hash = `#/spool/${s.id}`; if (location.hash === `#/spool/${s.id}`) route(); return; }
  // unknown tag
  const sheet = document.createElement("dialog");
  sheet.className = "dlg";
  sheet.innerHTML = `
    <h3>Unknown tag</h3>
    <p class="muted">UID <code>${esc(r.uid)}</code>${d?.isAce ? ` · ACE tag: ${esc(d.brand)} ${esc(d.material)} ${d.colorHex ? swatch(d.colorHex) : ""} SKU <code>${esc(d.sku || "–")}</code>` : " · not an ACE tag yet"}</p>
    <div class="actions">
      ${d?.isAce && d.sku ? `<button class="btn primary wide" id="u-factory">Add as Anycubic factory spool</button>` : ""}
      <a class="btn ${d?.isAce && d.sku ? "" : "primary"} wide" href="#/new">New spool (write this tag)</a>
      <button class="btn wide" id="u-link">Link to an existing spool</button>
      <a class="btn wide" href="#/tools">Show raw data</a>
      <button class="btn wide" id="u-close">Close</button>
    </div>`;
  document.body.append(sheet);
  sheet.showModal();
  const close = () => { sheet.close(); sheet.remove(); };
  sheet.querySelectorAll("a").forEach((a) => a.addEventListener("click", close));
  LS.set("lastScan", r);
  $("#u-close", sheet).onclick = close;
  $("#u-link", sheet).onclick = async () => {
    close();
    const target = await pickSpool("Link this tag to which spool?");
    if (!target) return;
    await addUid(target.id, r.uid);
    toast(`Tag linked to spool #${target.id}`, "ok");
    location.hash = `#/spool/${target.id}`;
  };
  $("#u-factory", sheet)?.addEventListener("click", () => { close(); factorySpoolDialog(r, d); });
}
$("#scan").onclick = async () => {
  try { openScanned(await nfc.request("read", null, "Hold a spool's tag to the back of your phone")); }
  catch (e) { if (e.message !== "cancelled") toast(e.message, "err"); }
};

// ---------- New spool ----------
async function renderNew() {
  view.innerHTML = `<div class="loading">Loading…</div>`;
  const [filaments, vendors] = await Promise.all([loadFilaments(true), loadVendors(true)]);
  // Brands for the Brand dropdown: every Spoolman vendor, sorted by how many filaments
  // use it (the brands you buy most come first), then by name.
  const useCount = {};
  for (const f of filaments) if (f.vendor?.id) useCount[f.vendor.id] = (useCount[f.vendor.id] || 0) + 1;
  const brands = [...vendors].sort((a, b) => (useCount[b.id] || 0) - (useCount[a.id] || 0) || a.name.localeCompare(b.name));
  view.innerHTML = `
    <a class="back" href="#/spools">‹ Spools</a>
    <h2>New spool</h2>
    <div class="seg"><button id="m-ex" class="on">Existing filament</button><button id="m-nf">New filament</button></div>
    <div id="ex" class="card">
      <div class="list compact">${filaments.map((f) => `
        <label class="item pick"><input type="radio" name="fil" value="${f.id}">
          ${swatch(f.color_hex)}<div class="grow"><div class="t">${esc(`${f.vendor?.name || ""} ${f.name || ""}`.trim() || `Filament #${f.id}`)}</div>
          <div class="s">${esc(f.material || "")} · ${f.weight || "?"} g</div></div></label>`).join("") || `<div class="empty">No filaments yet — add one.</div>`}
      </div>
    </div>
    <div id="nf" class="card" hidden>
      <!-- Brand: a real <select> of the brands (Spoolman vendors) already in Spoolman,
           most-used first, plus "+ New brand…" which reveals a text box. This replaced an
           <input list> + <datalist>, whose suggestions Android's WebView never drops down. -->
      <label>Brand<select id="n-vendor-pick">
        <option value="">No brand (generic)</option>
        ${brands.map((v) => `<option value="${v.id}">${esc(v.name)}</option>`).join("")}
        <option value="new">+ New brand…</option>
      </select></label>
      <!-- Wrapped in a div because the stylesheet's label{display:block} would override [hidden]. -->
      <div id="n-vendor-new" hidden><label>New brand name<input id="n-vendor" placeholder="e.g. Deeplee"></label></div>
      <label>Name / colour name<input id="n-name" placeholder="e.g. Black"></label>
      <label>Material<select id="n-mat">${ace.ACE_MATERIALS.map((m) => `<option ${m === "PLA+" ? "selected" : ""}>${m}</option>`).join("")}</select></label>
      <div class="grid2">
        <label>Colour<input id="n-color" type="color" value="#000000"></label>
        <label>Net weight (g)<input id="n-weight" type="number" value="1000"></label>
        <label>Empty spool (g)<input id="n-spw" type="number" value="140"></label>
        <label>Density<input id="n-dens" type="number" step="0.01" value="1.24"></label>
        <!-- Filled from the material's generic temperatures (ace.genericTemps); editable. -->
        <label>Nozzle °C<input id="n-noz" type="number" value="${ace.genericTemps("PLA+").nozzle}"></label>
        <label>Bed °C<input id="n-bed" type="number" value="${ace.genericTemps("PLA+").bed}"></label>
      </div>
    </div>
    <div class="card">
      <label>How many spools?<input id="count" type="number" min="1" max="20" value="1"></label>
      <label>Location<input id="loc" placeholder="optional"></label>
      <label class="chk"><input id="wt" type="checkbox" ${nfc.native ? "checked" : "disabled"}> Write tags right after creating</label>
      <button id="create" class="btn primary wide">Create</button>
    </div>`;
  let mode = "ex";
  const setMode = (m) => { mode = m; $("#ex").hidden = m !== "ex"; $("#nf").hidden = m !== "nf"; $("#m-ex").classList.toggle("on", m === "ex"); $("#m-nf").classList.toggle("on", m === "nf"); };
  $("#m-ex").onclick = () => setMode("ex"); $("#m-nf").onclick = () => setMode("nf");
  if (!filaments.length) setMode("nf");

  // Brand dropdown: "+ New brand…" shows the text box for a brand Spoolman doesn't have yet.
  // With no brands in Spoolman at all, start on "+ New brand…" so the box is already open.
  const vPick = $("#n-vendor-pick");
  const syncBrand = () => { $("#n-vendor-new").hidden = vPick.value !== "new"; if (vPick.value === "new") $("#n-vendor").focus(); };
  if (!brands.length) vPick.value = "new";
  vPick.onchange = syncBrand;
  $("#n-vendor-new").hidden = vPick.value !== "new";

  // Material -> generic temperatures. Each time a material is picked, the Nozzle °C and
  // Bed °C boxes are filled with that material's generic values (ace.GENERIC_TEMPS).
  // They stay editable, and the typed values are what gets saved to Spoolman.
  $("#n-mat").onchange = () => {
    const t = ace.genericTemps($("#n-mat").value);
    $("#n-noz").value = t.nozzle;
    $("#n-bed").value = t.bed;
  };

  $("#create").onclick = async () => {
    const btn = $("#create"); btn.disabled = true;
    try {
      let filamentId;
      if (mode === "ex") {
        filamentId = Number(document.querySelector("input[name=fil]:checked")?.value);
        if (!filamentId) throw new Error("Pick a filament");
      } else {
        const name = $("#n-name").value.trim();
        if (!name) throw new Error("Give the filament a name");
        // Brand: an existing vendor picked from the dropdown, a new one typed in, or none.
        let vendor = null;
        if (vPick.value === "new") {
          const vname = $("#n-vendor").value.trim();
          if (!vname) throw new Error("Type the new brand's name, or pick one from the list");
          // A typed name that matches an existing brand (any case) reuses it instead of making a duplicate.
          vendor = vendors.find((v) => v.name.toLowerCase() === vname.toLowerCase())
            || await sm("/vendor", { method: "POST", body: { name: vname } });
          cache.vendors = null;
        } else if (vPick.value) {
          vendor = vendors.find((v) => v.id === Number(vPick.value)) || null;
        }
        const fil = await sm("/filament", { method: "POST", body: {
          name, vendor_id: vendor?.id, material: $("#n-mat").value, color_hex: $("#n-color").value.slice(1).toUpperCase(),
          weight: +$("#n-weight").value, spool_weight: +$("#n-spw").value, density: +$("#n-dens").value, diameter: 1.75,
          settings_extruder_temp: +$("#n-noz").value, settings_bed_temp: +$("#n-bed").value } });
        filamentId = fil.id;
        cache.filaments = null;
      }
      const n = Math.max(1, Math.min(20, +$("#count").value || 1));
      const created = [];
      for (let i = 0; i < n; i++) created.push(await sm("/spool", { method: "POST", body: { filament_id: filamentId, location: $("#loc").value || null } }));
      cache.spools = null;
      toast(`Created spool${n > 1 ? "s" : ""} ${created.map((s) => "#" + s.id).join(", ")}`, "ok");
      if ($("#wt").checked) {
        for (const s of created) await writeTagFlow(s, { navigate: false });
      }
      location.hash = `#/spool/${created[0].id}`;
    } catch (e) { toast(e.message, "err"); } finally { btn.disabled = false; }
  };
}

// ---------- ACE ----------
async function renderAce() {
  view.innerHTML = `<div class="loading">Contacting printer…</div>`;
  const draw = async () => {
    const [q, sp, spools] = await Promise.all([
      mr("/printer/objects/query?mmu&mmu_machine&print_stats"),
      mr("/server/spoolman/status").catch(() => null),
      loadSpools(),
    ]);
    const m = q.result.status.mmu, unit = q.result.status.mmu_machine?.unit_0 || {}, ps = q.result.status.print_stats || {};
    const active = sp?.result?.spool_id;
    const gates = m.gate_status.map((st, i) => {
      const id = m.gate_spool_id?.[i] > 0 ? m.gate_spool_id[i] : null;
      const s = id ? spools.find((x) => x.id === id) : null;
      const color = (m.gate_color[i] || "").slice(0, 6);
      return `
        <div class="gate ${m.gate === i ? "live" : ""} ${st ? "" : "emptyg"}">
          <div class="gh"><b>Slot ${i + 1}</b>${m.gate === i ? `<span class="pill">feeding</span>` : ""}</div>
          ${st ? `${swatch(color)}<div class="t">${esc(m.gate_material[i])}</div>
            <div class="s">${esc(m.gate_vendor[i] || "")} ${esc(m.gate_filament_name[i] || "")}</div>
            ${s ? `<a class="link" href="#/spool/${s.id}">Spool #${s.id} · ${fmtG(s.remaining_weight)}</a>${remainingBar(s)}` : `<div class="warn sm">No Spoolman spool linked</div>`}
            <div class="row gap"><button class="btn sm" data-assign="${i}">Assign</button>${s ? `<button class="btn sm" data-clear="${i}">Clear</button>` : ""}</div>`
          : `<div class="s muted">empty</div>`}
        </div>`;
    }).join("");
    const activeSpool = active ? spools.find((x) => x.id === active) : null;
    view.innerHTML = `
      <div class="card">
        <div class="kv"><span>${esc(unit.name || "ACE")}</span><span>${esc(ps.state || "")}</span></div>
        <div class="kv"><span>Active spool</span><span>${activeSpool ? `<a class="link" href="#/spool/${active}">#${active} ${spoolTitle(activeSpool)}</a>` : "none"}</span></div>
        ${unit.dryer_status ? `<div class="kv"><span>Dryer</span><span>${esc(unit.dryer_status)} · ${unit.dryer_temp ?? "–"}°C · ${unit.dryer_humidity ?? "–"}% RH</span></div>` : ""}
      </div>
      <div class="gates">${gates}</div>
      <p class="muted small">Slots link to spools automatically when the ACE reads a tag written by this app (SKU <code>SM&lt;id&gt;</code>). Spools with factory Anycubic tags: use <b>Assign</b>, or open the spool → <b>Put in ACE</b>.</p>`;
    view.querySelectorAll("[data-assign]").forEach((b) => b.onclick = async () => {
      const g = +b.dataset.assign;
      const sp = await pickSpool(`Which spool is in slot ${g + 1}?`);
      if (sp) { await assignGate(g, sp.id); toast(`Slot ${g + 1} → spool #${sp.id}`, "ok"); draw().catch(() => {}); }
    });
    view.querySelectorAll("[data-clear]").forEach((b) => b.onclick = async () => {
      const g = +b.dataset.clear;
      await assignGate(g, -1); toast(`Slot ${g + 1} cleared`, "ok"); draw().catch(() => {});
    });
  };
  await draw();
  pollTimer = setInterval(() => { if (!document.hidden && location.hash.startsWith("#/ace")) draw().catch(() => {}); }, 4000);
}

// ---------- Tools (raw tag reader / colour order check) ----------
async function renderTools() {
  const last = LS.get("lastScan", null);
  view.innerHTML = `
    <h2>Tag tools</h2>
    <div class="card">
      <p class="muted">Read a tag and show everything on it — use this to check a tag before writing.</p>
      <button id="t-read" class="btn primary wide" ${nfc.native ? "" : "disabled"}>Read tag</button>
      <div id="t-out"></div>
    </div>
    <div class="card small muted">
      NFC: ${nfc.native ? (nfc.info().enabled ? "ready" : "turned off in Android settings") : "not available — open this page in the SpoolTag app"}
      ${nfc.native ? ` · <a class="link" href="#" id="t-settings">App settings</a>` : ""}
    </div>`;
  $("#t-settings")?.addEventListener("click", (e) => { e.preventDefault(); window.SpoolTagNative.openSettings(); });
  const show = (r) => {
    const d = ace.decode(r.pages || {});
    $("#t-out").innerHTML = `
      <div class="kv"><span>UID</span><code>${esc(r.uid)}</code></div>
      <div class="kv"><span>Chip</span><span>${esc(r.type || "?")}</span></div>
      ${d ? `<div class="kv"><span>ACE format</span><span>${d.isAce ? "yes" : "no"}</span></div>
      <div class="kv"><span>SKU</span><code>${esc(d.sku)}</code>${d.spoolId ? ` → spool #${d.spoolId}` : ""}</div>
      <div class="kv"><span>Brand / type</span><span>${esc(d.brand)} / ${esc(d.material)}</span></div>
      <div class="kv"><span>Colour</span><span>${d.colorHex ? swatch(d.colorHex) + " #" + d.colorHex : "–"} <span class="muted">(raw ${esc(d.colorRaw || "")})</span></span></div>
      <div class="kv"><span>Nozzle / bed</span><span>${d.nozzleMin}–${d.nozzleMax} / ${d.bedMin}–${d.bedMax} °C</span></div>
      <div class="kv"><span>Ø / length / weight</span><span>${d.diameterMm} mm / ${d.lengthM} m / ${d.weightG} g</span></div>` : ""}
      <pre class="raw">${Object.entries(r.pages || {}).sort((a, b) => a[0] - b[0]).map(([p, h]) => `${String(p).padStart(2, " ")}  ${h.match(/../g).join(" ")}`).join("\n")}</pre>`;
  };
  if (last) show(last);
  $("#t-read").onclick = async () => {
    try { const r = await nfc.request("read", null, "Hold the tag to the back of your phone"); LS.set("lastScan", r); show(r); }
    catch (e) { if (e.message !== "cancelled") toast(e.message, "err"); }
  };
}

// ---------- boot ----------
$("#scan").hidden = !nfc.native;
fetch("config.json").then((r) => r.json()).then((c) => { CONFIG = { ...CONFIG, ...c }; CONFIG.spoolmanUiUrl = (CONFIG.spoolmanUiUrl || "").replace(/\/+$/, ""); }).catch(() => {});
(async () => {
  const st = $("#status");
  const [a, b] = await Promise.allSettled([sm("/health"), mr("/server/info")]);
  // First run: create the Spoolman extra field that stores each spool's tag UIDs.
  if (a.status === "fulfilled") {
    try {
      const fields = await sm("/field/spool");
      if (!fields.some((f) => f.key === "nfc_uid")) await sm("/field/spool/nfc_uid", { method: "POST", body: { name: "NFC tag UID", field_type: "text" } });
    } catch (e) { console.warn("Could not create Spoolman field nfc_uid:", e); }
  }
  st.innerHTML = `<span class="dot ${a.status === "fulfilled" ? "ok" : "bad"}"></span>Spoolman <span class="dot ${b.status === "fulfilled" ? "ok" : "bad"}"></span>Printer`;
})();
route();
