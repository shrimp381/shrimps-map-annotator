/**
 * Shrimps Map Annotator (Foundry VTT v13)
 *
 * Numbered, colour-coded pins that renumber themselves, an automatic legend and
 * drawn zones, kept per scene in scene flags. Pin and zone positions are stored
 * as fractions (0-1) of the scene's map rectangle, so swapping the background
 * image for a cleaner version keeps everything in place.
 *
 * Rendering is an SVG overlay that sits between the game canvas and the UI and
 * follows the canvas pan/zoom (canvasPan hook).
 */

const MOD = "shrimps-map-annotator";
const CONTROL = "shrimpsMap";
const DEFAULT_CONFIG = {
  cats: [
    { id: "landmark", name: "Landmarks", color: "#f5a623", shape: "circle" },
    { id: "bar", name: "Bars", color: "#f4f1ea", shape: "circle" },
    { id: "club", name: "Clubs", color: "#d9633d", shape: "circle" }
  ],
  ztypes: [
    { id: "exclusion", name: "Exclusion Zone", color: "#3ddc5a", style: "hatch", op: 0.35 },
    { id: "dark", name: "Dark Zone", color: "#a3173f", style: "solid", op: 0.4 },
    { id: "executive", name: "Executive Ward", color: "#ffffff", style: "outline", op: 0.12 },
    { id: "industrial", name: "Industrial Area", color: "#d39be0", style: "cross", op: 0.25 },
    { id: "residential", name: "Dense Residential", color: "#8ee36a", style: "outline", op: 0.1 }
  ],
  opt: { pinSize: 1, labels: true, skipHidden: false, legendPlayers: true, title: "Map Legend" }
};

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => foundry.utils.randomID(10);
const sing = (n) => String(n).replace(/ies$/, "y").replace(/s$/, "");
const r4 = (v) => Math.round(v * 10000) / 10000;
const clone = (o) => foundry.utils.deepClone(o);
const isGM = () => game.user.isGM;

function inkFor(hex) {
  const v = parseInt(String(hex).replace("#", "").padEnd(6, "0").slice(0, 6), 16);
  const r = v >> 16, g = (v >> 8) & 255, b = v & 255;
  return r * 0.299 + g * 0.587 + b * 0.114 > 150 ? "#14131a" : "#ffffff";
}

function centroid(pts) {
  let a = 0, x = 0, y = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i], [x1, y1] = pts[(i + 1) % pts.length], c = x0 * y1 - x1 * y0;
    a += c; x += (x0 + x1) * c; y += (y0 + y1) * c;
  }
  a *= 3;
  return a ? [x / a, y / a] : pts[0];
}

function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
  let t = l ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

function swatchCSS(t) {
  if (t.style === "hatch") return `background:repeating-linear-gradient(45deg,${t.color} 0 3px,transparent 3px 6px);border:1px solid ${t.color}`;
  if (t.style === "cross") return `background:repeating-linear-gradient(45deg,${t.color}99 0 1px,transparent 1px 5px),repeating-linear-gradient(-45deg,${t.color}99 0 1px,transparent 1px 5px);border:1px solid ${t.color}`;
  if (t.style === "outline") return `border:2px solid ${t.color}`;
  return `background:${t.color};opacity:.85`;
}

function shapeSVG(shape, r) {
  if (shape === "square") return `<rect class="body" x="${-r}" y="${-r}" width="${2 * r}" height="${2 * r}" rx="${r * 0.25}"/>`;
  if (shape === "diamond") return `<polygon class="body" points="0,${-r * 1.25} ${r * 1.25},0 0,${r * 1.25} ${-r * 1.25},0"/>`;
  if (shape === "hex") {
    const p = [...Array(6)].map((_, i) => { const a = (Math.PI / 3) * i; return `${(Math.cos(a) * r * 1.12).toFixed(1)},${(Math.sin(a) * r * 1.12).toFixed(1)}`; }).join(" ");
    return `<polygon class="body" points="${p}"/>`;
  }
  return `<circle class="body" r="${r}"/>`;
}

/* ------------------------------------------------------------------ */
/* Data                                                                */
/* ------------------------------------------------------------------ */

const Data = {
  config() {
    const c = game.settings.get(MOD, "config");
    const base = clone(DEFAULT_CONFIG);
    if (!c || !Array.isArray(c.cats)) return base;
    return { cats: c.cats, ztypes: c.ztypes ?? base.ztypes, opt: { ...base.opt, ...(c.opt ?? {}) } };
  },
  async setConfig(cfg) { await game.settings.set(MOD, "config", cfg); },
  scene() {
    const d = canvas?.scene?.getFlag(MOD, "data");
    return { pins: Array.isArray(d?.pins) ? d.pins : [], zones: Array.isArray(d?.zones) ? d.zones : [] };
  },
  async save(data, { pushUndo = true } = {}) {
    const scene = canvas?.scene;
    if (!scene || !isGM()) return;
    if (pushUndo) State.pushUndo();
    State.local = clone(data);
    Overlay.render();
    await scene.update({ [`flags.${MOD}.data`]: { pins: data.pins, zones: data.zones } });
  },
  /** Category numbering: list order within each category, optionally skipping hidden pins. */
  numbers(pins, cfg) {
    const n = {}, cnt = {};
    for (const p of pins) {
      if (cfg.opt.skipHidden && p.hidden) { n[p.id] = null; continue; }
      cnt[p.cat] = (cnt[p.cat] ?? 0) + 1;
      n[p.id] = cnt[p.cat];
    }
    return n;
  }
};

/* ------------------------------------------------------------------ */
/* Local state                                                         */
/* ------------------------------------------------------------------ */

const State = {
  active: false,          // our scene control is the active one
  tool: "select",
  activeCat: null,
  activeZ: null,
  playerPreview: false,   // GM previewing what players see
  draft: null,            // zone being drawn {pts:[[x,y]], cursor}
  selZone: null,
  hover: null,
  flash: new Set(),
  local: null,            // working copy of scene data while dragging
  undo: [],
  pushUndo() {
    this.undo.push(JSON.stringify(Data.scene()));
    if (this.undo.length > 60) this.undo.shift();
  },
  data() { return this.local ?? Data.scene(); },
  gmView() { return isGM() && !this.playerPreview; }
};

/* ------------------------------------------------------------------ */
/* Overlay                                                             */
/* ------------------------------------------------------------------ */

const Overlay = {
  el: null, svg: null, root: null, tip: null, drag: null,

  mount() {
    if (this.el) return;
    const el = document.createElement("div");
    el.id = "sma-overlay";
    el.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg"><g class="sma-root"></g></svg>`;
    const board = document.getElementById("board");
    if (board) board.after(el); else document.body.prepend(el);
    // Keep the overlay under the UI even if #interface isn't positioned.
    const ui = document.getElementById("interface");
    if (ui) {
      const cs = getComputedStyle(ui);
      if (cs.position === "static") ui.style.position = "relative";
      if (cs.zIndex === "auto") ui.style.zIndex = "1";
    }
    this.el = el;
    this.svg = el.querySelector("svg");
    this.root = el.querySelector(".sma-root");
    this.tip = document.createElement("div");
    this.tip.id = "sma-tip";
    document.body.append(this.tip);
    this.bind();
  },

  /** Map rectangle in canvas coordinates. */
  rect() {
    const r = canvas.dimensions?.sceneRect;
    return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : { x: 0, y: 0, w: 1000, h: 1000 };
  },

  syncTransform() {
    if (!this.el || !canvas?.ready) return;
    const m = canvas.stage.worldTransform;
    const vr = canvas.app.view.getBoundingClientRect();
    this.root.setAttribute("transform", `translate(${vr.left},${vr.top}) matrix(${m.a},${m.b},${m.c},${m.d},${m.tx},${m.ty})`);
  },

  toScene(ev) {
    const m = canvas.stage.worldTransform, vr = canvas.app.view.getBoundingClientRect();
    const x = (ev.clientX - vr.left - m.tx) / m.a, y = (ev.clientY - vr.top - m.ty) / m.d;
    const R = this.rect();
    return { x, y, nx: (x - R.x) / R.w, ny: (y - R.y) / R.h };
  },

  render({ legend = true } = {}) {
    if (!this.el) return;
    if (!canvas?.ready || !canvas.scene) { this.root.innerHTML = ""; return; }
    const cfg = Data.config(), data = State.data(), R = this.rect(), gmv = State.gmView();
    const W = R.w, H = R.h, X = (v) => R.x + v * W, Y = (v) => R.y + v * H;
    const nums = Data.numbers(data.pins, cfg);
    const r = W * 0.0062 * cfg.opt.pinSize, sw = W * 0.0009;
    const zt = (id) => cfg.ztypes.find((t) => t.id === id) ?? { id, name: "?", color: "#888888", style: "outline", op: 0.2 };
    const ct = (id) => cfg.cats.find((c) => c.id === id) ?? { id, name: "?", color: "#888888", shape: "circle" };

    const defs = cfg.ztypes.map((t) => {
      const s = W * 0.006;
      if (t.style === "hatch") return `<pattern id="sma-p-${t.id}" width="${s}" height="${s}" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="${s}" height="${s}" fill="${t.color}" fill-opacity="${t.op * 0.35}"/><line x1="0" y1="0" x2="0" y2="${s}" stroke="${t.color}" stroke-width="${s * 0.35}" stroke-opacity="${Math.min(1, t.op * 1.6)}"/></pattern>`;
      if (t.style === "cross") return `<pattern id="sma-p-${t.id}" width="${s}" height="${s}" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><path d="M0 0V${s}M0 0H${s}" stroke="${t.color}" stroke-width="${s * 0.18}" stroke-opacity="${Math.min(1, t.op * 2)}"/></pattern>`;
      return "";
    }).join("");

    const zones = data.zones.filter((z) => gmv || !z.hidden).map((z) => {
      const t = zt(z.type), pts = z.pts.map(([x, y]) => `${X(x).toFixed(1)},${Y(y).toFixed(1)}`).join(" ");
      const patterned = t.style === "hatch" || t.style === "cross";
      const fill = patterned ? `url(#sma-p-${t.id})` : t.color;
      const fo = patterned ? 1 : t.op;
      return `<g class="sma-zone${z.hidden ? " hid" : ""}${State.selZone === z.id ? " sel" : ""}" data-zone="${z.id}"><polygon points="${pts}" fill="${fill}" fill-opacity="${fo}" stroke="${t.color}" stroke-width="${sw * (t.style === "outline" ? 3 : 2.2)}" stroke-linejoin="round" style="--dash:${sw * 8} ${sw * 5}"/></g>`;
    }).join("");

    const labels = cfg.opt.labels ? data.zones.filter((z) => z.label && (gmv || !z.hidden)).map((z) => {
      const [cx, cy] = centroid(z.pts), t = zt(z.type);
      return `<text class="sma-zl" x="${X(cx)}" y="${Y(cy)}" font-size="${W * 0.0085}" fill="${t.color}" stroke-width="${W * 0.0016}">${esc(String(z.name).split(":")[0])}</text>`;
    }).join("") : "";

    const pins = data.pins.filter((p) => gmv || !p.hidden).map((p) => {
      const c = ct(p.cat), n = nums[p.id];
      const cls = `sma-pin${p.hidden ? " hid" : ""}${State.hover === p.id ? " hl" : ""}${State.flash.has(p.id) ? " flash" : ""}`;
      return `<g class="${cls}" data-pin="${p.id}" transform="translate(${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)})" style="--hw:${sw * 2}px"><g fill="${c.color}" stroke="#0b0b12" stroke-width="${sw * 1.6}">${shapeSVG(c.shape, r)}</g><text font-size="${r * (n > 9 ? 1.05 : 1.25)}" fill="${inkFor(c.color)}">${n ?? "•"}</text></g>`;
    }).join("");

    let draft = "";
    if (State.draft?.pts.length) {
      const t = zt(State.activeZ), pts = State.draft.pts.map(([x, y]) => `${X(x)},${Y(y)}`);
      const live = State.draft.cursor ? [...pts, `${X(State.draft.cursor[0])},${Y(State.draft.cursor[1])}`] : pts;
      draft = `<polygon points="${live.join(" ")}" fill="${t.color}" fill-opacity=".18" stroke="${t.color}" stroke-width="${sw * 2}" stroke-dasharray="${sw * 6} ${sw * 4}" pointer-events="none"/>` +
        State.draft.pts.map(([x, y], i) => `<circle cx="${X(x)}" cy="${Y(y)}" r="${r * (i ? 0.35 : 0.6)}" fill="${i ? "#fff" : t.color}" stroke="#000" stroke-width="${sw}" pointer-events="none"/>`).join("");
    }

    let handles = "";
    if (State.selZone && gmv && State.active) {
      const z = data.zones.find((z) => z.id === State.selZone);
      if (z) handles = z.pts.map(([x, y], i) => `<circle class="sma-vtx" data-vtx="${i}" cx="${X(x)}" cy="${Y(y)}" r="${r * 0.45}" stroke-width="${sw * 1.5}"/>`).join("");
    }

    this.root.innerHTML = `<defs>${defs}</defs><g class="sma-zones">${zones}</g>${labels}${pins}${draft}${handles}`;
    this.el.classList.toggle("sma-active", State.active);
    this.el.classList.toggle("sma-hidden", !game.settings.get(MOD, "show"));
    this.el.dataset.tool = State.active ? State.tool : "";
    this.syncTransform();
    if (legend) Legend.refresh();
  },

  bind() {
    const el = this.el;
    el.addEventListener("contextmenu", (e) => { if (State.active || e.target.closest("[data-pin]")) e.preventDefault(); });
    el.addEventListener("pointerdown", (e) => this.onDown(e));
    el.addEventListener("pointermove", (e) => this.onMove(e));
    el.addEventListener("pointerup", (e) => this.onUp(e));
    el.addEventListener("dblclick", (e) => this.onDbl(e));
    el.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    el.addEventListener("pointerover", (e) => this.onOver(e));
    el.addEventListener("pointerout", (e) => { if (!e.relatedTarget?.closest?.("[data-pin],[data-zone]")) this.hideTip(); });
    window.addEventListener("keydown", (e) => this.onKey(e), true);
  },

  showTip(e, text) { const t = this.tip; t.textContent = text; t.style.display = "block"; t.style.left = `${e.clientX + 14}px`; t.style.top = `${e.clientY + 14}px`; },
  hideTip() { this.tip.style.display = "none"; },

  onOver(e) {
    const cfg = Data.config(), data = State.data();
    const p = e.target.closest?.("[data-pin]"), z = e.target.closest?.("[data-zone]");
    if (p) {
      const pin = data.pins.find((x) => x.id === p.dataset.pin); if (!pin) return;
      const c = cfg.cats.find((c) => c.id === pin.cat);
      const n = Data.numbers(data.pins, cfg)[pin.id];
      this.showTip(e, `${sing(c?.name ?? "Pin")} ${n ?? ""}: ${pin.name}`);
      Legend.highlight(pin.id);
    } else if (z && State.active) {
      const zone = data.zones.find((x) => x.id === z.dataset.zone); if (!zone) return;
      const t = cfg.ztypes.find((t) => t.id === zone.type);
      this.showTip(e, `${t?.name ?? "Zone"}: ${zone.name}`);
    }
  },

  onDown(e) {
    hideCtx();
    const s = this.toScene(e);
    const pinEl = e.target.closest("[data-pin]"), zoneEl = e.target.closest("[data-zone]"), vtx = e.target.closest("[data-vtx]");
    this.drag = { sx: e.clientX, sy: e.clientY, moved: false, btn: e.button, pin: pinEl?.dataset.pin, zone: zoneEl?.dataset.zone, vtx: vtx ? Number(vtx.dataset.vtx) : null, center: { ...canvas.stage.pivot }, scale: canvas.stage.scale.x };
    if (!State.active) {
      // Only pins are interactive outside the control: click = info.
      return;
    }
    this.el.setPointerCapture(e.pointerId);
    if (e.button !== 0 || !State.gmView()) return;
    const data = State.data();
    if (State.tool === "zone") {
      this.drag.noPan = true;
      if (!State.draft) State.draft = { pts: [] };
      const f = State.draft.pts[0], R = this.rect(), k = canvas.stage.scale.x;
      if (f && State.draft.pts.length >= 3 && Math.hypot((f[0] - s.nx) * R.w, (f[1] - s.ny) * R.h) * k < 14) { finishZone(); return; }
      State.draft.pts.push([r4(s.nx), r4(s.ny)]);
      this.render(); Toolbar.refreshHint(); return;
    }
    if (State.tool === "pin" && !pinEl) {
      this.drag.noPan = true;
      if (s.nx < 0 || s.ny < 0 || s.nx > 1 || s.ny > 1) return;
      if (Date.now() - (this._lastPin ?? 0) < 450) return;
      this._lastPin = Date.now();
      placePin(s.nx, s.ny);
      return;
    }
    if (pinEl || vtx) { State.local = clone(data); this.drag.ownsLocal = true; }
  },

  onMove(e) {
    if (State.active && State.draft && State.tool === "zone") {
      const s = this.toScene(e); State.draft.cursor = [s.nx, s.ny]; this.render({ legend: false });
    }
    const d = this.drag; if (!d || !State.active) return;
    const dx = e.clientX - d.sx, dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    d.moved = true; this.hideTip();
    const s = this.toScene(e);
    if (d.btn === 0 && State.gmView() && d.vtx != null && State.selZone && State.local) {
      const z = State.local.zones.find((z) => z.id === State.selZone);
      if (z) { z.pts[d.vtx] = [r4(s.nx), r4(s.ny)]; this.render({ legend: false }); }
      return;
    }
    if (d.btn === 0 && State.gmView() && d.pin && State.local && State.tool !== "zone") {
      const p = State.local.pins.find((p) => p.id === d.pin);
      if (p) { p.x = r4(s.nx); p.y = r4(s.ny); this.render({ legend: false }); }
      return;
    }
    if (d.noPan) return;
    this.el.classList.add("panning");
    canvas.pan({ x: d.center.x - dx / d.scale, y: d.center.y - dy / d.scale });
  },

  async onUp(e) {
    const d = this.drag; this.drag = null; this.el.classList.remove("panning");
    if (!d) return;
    try { this.el.releasePointerCapture(e.pointerId); } catch (err) { /* not captured */ }
    if (!State.active) {
      if (d.btn === 0 && d.pin) openPinInfo(d.pin);
      return;
    }
    if (d.moved) {
      if ((d.pin || d.vtx != null) && State.local) { const next = State.local; State.local = null; await Data.save(next); }
      return;
    }
    if (d.ownsLocal) State.local = null;
    if (d.btn === 2) { if (d.pin || d.zone || d.vtx != null) openCtx(e, d); return; }
    if (d.btn === 0 && State.tool === "select") {
      if (d.pin) { if (!State.gmView()) openPinInfo(d.pin); return; }
      if (d.zone && State.gmView()) { State.selZone = d.zone; this.render(); return; }
      if (State.selZone && d.vtx == null) { State.selZone = null; this.render(); }
    }
  },

  async onDbl(e) {
    if (!State.active) return;
    if (State.tool === "zone") {
      if (State.draft?.pts.length >= 4) { State.draft.pts.pop(); finishZone(); }
      return;
    }
    if (!State.gmView()) return;
    const p = e.target.closest("[data-pin]"), z = e.target.closest("[data-zone]");
    if (p) return editPin(p.dataset.pin);
    if (z && State.selZone === z.dataset.zone && e.altKey === false) {
      // Double-click an edge of the selected zone to add a corner.
      const data = clone(Data.scene()), zone = data.zones.find((x) => x.id === State.selZone);
      const s = this.toScene(e), P = [s.nx, s.ny];
      const R = this.rect(), k = canvas.stage.scale.x;
      let best = 0, bd = Infinity;
      zone.pts.forEach((a, i) => { const dd = segDist(P, a, zone.pts[(i + 1) % zone.pts.length]); if (dd < bd) { bd = dd; best = i; } });
      if (bd * R.w * k < 18) { zone.pts.splice(best + 1, 0, [r4(P[0]), r4(P[1])]); return Data.save(data); }
      return editZone(zone.id);
    }
    if (z) return editZone(z.dataset.zone);
  },

  onWheel(e) {
    if (!State.active) return;
    e.preventDefault();
    const s = this.toScene(e), k0 = canvas.stage.scale.x;
    const k1 = Math.min(CONFIG.Canvas.maxZoom ?? 3, Math.max(CONFIG.Canvas.minZoom ?? 0.1, k0 * Math.exp(-e.deltaY * 0.0015)));
    const c = canvas.stage.pivot;
    canvas.pan({ x: s.x - (s.x - c.x) * (k0 / k1), y: s.y - (s.y - c.y) * (k0 / k1), scale: k1 });
  },

  onKey(e) {
    if (!State.active || !isGM()) return;
    if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    const stop = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    if (e.key === "Enter" && State.draft) { stop(); finishZone(); }
    else if (e.key === "Escape" && (State.draft || State.selZone)) { stop(); State.draft = null; State.selZone = null; this.render(); Toolbar.refreshHint(); }
    else if ((e.key === "Delete" || e.key === "Backspace") && State.selZone) { stop(); deleteZone(State.selZone); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { stop(); undo(); }
  }
};

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

async function placePin(nx, ny) {
  const cfg = Data.config(), data = clone(Data.scene());
  const catId = State.activeCat ?? cfg.cats[0]?.id;
  const c = cfg.cats.find((c) => c.id === catId);
  if (!c) return ui.notifications.warn("Add a pin category first (palette button).");
  const n = data.pins.filter((p) => p.cat === catId).length + 1;
  const pin = { id: uid(), cat: catId, name: `New ${sing(c.name).toLowerCase()} ${n}`, notes: "", journal: "", x: r4(nx), y: r4(ny), hidden: false };
  data.pins.push(pin);
  await Data.save(data);
  editPin(pin.id, true);
}

async function deletePin(id) {
  const cfg = Data.config(), data = clone(Data.scene());
  const p = data.pins.find((x) => x.id === id); if (!p) return;
  const before = Data.numbers(data.pins, cfg), n = before[id], c = cfg.cats.find((c) => c.id === p.cat);
  data.pins = data.pins.filter((x) => x.id !== id);
  const after = Data.numbers(data.pins, cfg);
  const moved = data.pins.filter((x) => x.cat === p.cat && before[x.id] !== after[x.id]);
  flash(moved.map((x) => x.id));
  await Data.save(data);
  const label = `${sing(c?.name ?? "Pin")} ${n ?? ""}`.trim();
  ui.notifications.info(moved.length
    ? `${label} removed. ${moved.length} later pin${moved.length > 1 ? "s" : ""} renumbered.`
    : `${label} removed.`);
}

async function deleteZone(id) {
  const data = clone(Data.scene());
  data.zones = data.zones.filter((z) => z.id !== id);
  State.selZone = null;
  await Data.save(data);
}

async function toggleHidden(kind, id) {
  const data = clone(Data.scene());
  const o = (kind === "pin" ? data.pins : data.zones).find((x) => x.id === id); if (!o) return;
  o.hidden = !o.hidden;
  await Data.save(data);
  ui.notifications.info(`${o.name} is now ${o.hidden ? "hidden from" : "shown to"} players.`);
}

async function finishZone() {
  const d = State.draft;
  if (!d || d.pts.length < 3) return ui.notifications.warn("A zone needs at least 3 corners.");
  const cfg = Data.config(), data = clone(Data.scene());
  const typeId = State.activeZ ?? cfg.ztypes[0]?.id;
  const t = cfg.ztypes.find((t) => t.id === typeId);
  if (!t) return ui.notifications.warn("Add a zone type first (palette button).");
  const n = data.zones.filter((z) => z.type === typeId).length + 1;
  const zone = { id: uid(), type: typeId, name: `${t.name} ${n}`, pts: d.pts, hidden: false, label: true };
  data.zones.push(zone);
  State.draft = null;
  await Data.save(data);
  Toolbar.refreshHint();
  editZone(zone.id, true);
}

function flash(ids) {
  State.flash = new Set(ids);
  setTimeout(() => { State.flash = new Set(); Overlay.render(); }, 2500);
}

async function undo() {
  const prev = State.undo.pop();
  if (!prev) return ui.notifications.info("Nothing to undo.");
  await Data.save(JSON.parse(prev), { pushUndo: false });
}

/* ------------------------------------------------------------------ */
/* Context menu                                                        */
/* ------------------------------------------------------------------ */

let ctxEl = null;
function hideCtx() { if (ctxEl) ctxEl.style.display = "none"; }
function openCtx(e, d) {
  if (!State.gmView()) { if (d.pin) openPinInfo(d.pin); return; }
  const data = Data.scene();
  let items = [];
  if (d.vtx != null && State.selZone) {
    items = [["fa-circle-minus", "Remove this corner", async () => {
      const dd = clone(data), z = dd.zones.find((z) => z.id === State.selZone);
      if (!z || z.pts.length <= 3) return ui.notifications.warn("A zone needs at least 3 corners.");
      z.pts.splice(d.vtx, 1); await Data.save(dd);
    }]];
  } else if (d.pin) {
    const p = data.pins.find((x) => x.id === d.pin); if (!p) return;
    items = [
      ["fa-pen", "Edit pin", () => editPin(p.id)],
      [p.hidden ? "fa-eye" : "fa-eye-slash", p.hidden ? "Show to players" : "Hide from players", () => toggleHidden("pin", p.id)],
      ["fa-trash", "Delete pin", () => deletePin(p.id)]
    ];
  } else if (d.zone) {
    const z = data.zones.find((x) => x.id === d.zone); if (!z) return;
    items = [
      ["fa-pen", "Edit zone", () => editZone(z.id)],
      ["fa-vector-square", "Edit corners", () => { State.selZone = z.id; Overlay.render(); ui.notifications.info("Drag the white handles. Right-click a handle to remove it. Double-click an edge to add one."); }],
      [z.hidden ? "fa-eye" : "fa-eye-slash", z.hidden ? "Show to players" : "Hide from players", () => toggleHidden("zone", z.id)],
      ["fa-layer-group", "Send to back", async () => { const dd = clone(data); const i = dd.zones.findIndex((x) => x.id === z.id); dd.zones.unshift(...dd.zones.splice(i, 1)); await Data.save(dd); }],
      ["fa-trash", "Delete zone", () => deleteZone(z.id)]
    ];
  }
  if (!ctxEl) {
    ctxEl = document.createElement("nav");
    ctxEl.id = "sma-ctx";
    document.body.append(ctxEl);
    ctxEl.addEventListener("click", (ev) => { const b = ev.target.closest("button"); if (!b) return; const f = ctxEl._items[Number(b.dataset.i)][2]; hideCtx(); f(); });
    document.addEventListener("pointerdown", (ev) => { if (!ev.target.closest("#sma-ctx")) hideCtx(); });
  }
  ctxEl._items = items;
  ctxEl.innerHTML = items.map((it, i) => `<button type="button" data-i="${i}"><i class="fa-solid ${it[0]}"></i>${it[1]}</button>`).join("");
  ctxEl.style.display = "block";
  ctxEl.style.left = `${Math.min(e.clientX, window.innerWidth - 200)}px`;
  ctxEl.style.top = `${Math.min(e.clientY, window.innerHeight - items.length * 36 - 10)}px`;
}

/* ------------------------------------------------------------------ */
/* Dialogs                                                             */
/* ------------------------------------------------------------------ */

const DialogV2 = () => foundry.applications.api.DialogV2;

function journalOptions(sel) {
  const opts = game.journal.contents.filter((j) => j.testUserPermission(game.user, "OBSERVER")).sort((a, b) => a.name.localeCompare(b.name));
  return `<option value="">None</option>` + opts.map((j) => `<option value="${j.uuid}" ${j.uuid === sel ? "selected" : ""}>${esc(j.name)}</option>`).join("");
}

async function editPin(id, fresh = false) {
  const cfg = Data.config(), data = Data.scene();
  const p = data.pins.find((x) => x.id === id); if (!p) return;
  if (!State.gmView()) return openPinInfo(id);
  const n = Data.numbers(data.pins, cfg)[p.id], c = cfg.cats.find((c) => c.id === p.cat);
  const content = `
    <div class="sma-form">
      <div class="form-group"><label>Name</label><input type="text" name="name" value="${esc(p.name)}" autofocus></div>
      <div class="form-group"><label>Category</label><select name="cat">${cfg.cats.map((k) => `<option value="${k.id}" ${k.id === p.cat ? "selected" : ""}>${esc(k.name)}</option>`).join("")}</select></div>
      <div class="form-group"><label>Journal</label><select name="journal">${journalOptions(p.journal)}</select></div>
      <div class="form-group stacked"><label>Notes (players see these when they click the pin)</label><textarea name="notes" rows="4">${esc(p.notes)}</textarea></div>
      <div class="form-group"><label>Hidden from players</label><input type="checkbox" name="hidden" ${p.hidden ? "checked" : ""}></div>
    </div>`;
  const res = await DialogV2().wait({
    window: { title: `${fresh ? "New pin" : "Edit pin"}: ${sing(c?.name ?? "Pin")} ${n ?? ""}`, icon: "fa-solid fa-location-dot" },
    position: { width: 420 },
    content,
    rejectClose: false,
    buttons: [
      { action: "delete", label: "Delete", icon: "fa-solid fa-trash" },
      { action: "save", label: "Save", icon: "fa-solid fa-floppy-disk", default: true, callback: (ev, btn) => {
        const f = btn.form.elements;
        return { name: f.name.value.trim(), cat: f.cat.value, journal: f.journal.value, notes: f.notes.value, hidden: f.hidden.checked };
      } }
    ]
  });
  if (res === "delete") return deletePin(id);
  if (!res || typeof res !== "object") return;
  const dd = clone(Data.scene()), pin = dd.pins.find((x) => x.id === id); if (!pin) return;
  const before = Data.numbers(dd.pins, cfg);
  pin.name = res.name || pin.name; pin.journal = res.journal; pin.notes = res.notes; pin.hidden = res.hidden;
  if (res.cat !== pin.cat) {
    dd.pins.splice(dd.pins.indexOf(pin), 1); pin.cat = res.cat; dd.pins.push(pin);
    const after = Data.numbers(dd.pins, cfg);
    flash(dd.pins.filter((x) => before[x.id] !== after[x.id]).map((x) => x.id));
    ui.notifications.info(`Moved to ${cfg.cats.find((k) => k.id === pin.cat)?.name} as number ${after[pin.id]}.`);
  }
  await Data.save(dd);
}

async function editZone(id, fresh = false) {
  const cfg = Data.config(), data = Data.scene();
  const z = data.zones.find((x) => x.id === id); if (!z) return;
  const content = `
    <div class="sma-form">
      <div class="form-group"><label>Name</label><input type="text" name="name" value="${esc(z.name)}" autofocus></div>
      <div class="form-group"><label>Zone type</label><select name="type">${cfg.ztypes.map((t) => `<option value="${t.id}" ${t.id === z.type ? "selected" : ""}>${esc(t.name)}</option>`).join("")}</select></div>
      <div class="form-group"><label>Show name on the map</label><input type="checkbox" name="label" ${z.label ? "checked" : ""}></div>
      <div class="form-group"><label>Hidden from players</label><input type="checkbox" name="hidden" ${z.hidden ? "checked" : ""}></div>
      <p class="hint">Text before a colon is used as the map label, so "Dark Zone: Inwood" shows as "Dark Zone".</p>
    </div>`;
  const res = await DialogV2().wait({
    window: { title: fresh ? "New zone" : "Edit zone", icon: "fa-solid fa-draw-polygon" },
    position: { width: 420 },
    content,
    rejectClose: false,
    buttons: [
      { action: "delete", label: "Delete", icon: "fa-solid fa-trash" },
      { action: "corners", label: "Edit corners", icon: "fa-solid fa-vector-square" },
      { action: "save", label: "Save", icon: "fa-solid fa-floppy-disk", default: true, callback: (ev, btn) => {
        const f = btn.form.elements;
        return { name: f.name.value.trim(), type: f.type.value, label: f.label.checked, hidden: f.hidden.checked };
      } }
    ]
  });
  if (res === "delete") return deleteZone(id);
  if (res === "corners") { State.selZone = id; if (!State.active) activateControl(); Overlay.render(); return; }
  if (!res || typeof res !== "object") return;
  const dd = clone(Data.scene()), zone = dd.zones.find((x) => x.id === id); if (!zone) return;
  Object.assign(zone, { name: res.name || zone.name, type: res.type, label: res.label, hidden: res.hidden });
  await Data.save(dd);
}

async function openPinInfo(id) {
  const cfg = Data.config(), data = Data.scene();
  const p = data.pins.find((x) => x.id === id); if (!p) return;
  if (p.hidden && !isGM()) return;
  const n = Data.numbers(data.pins, cfg)[p.id], c = cfg.cats.find((c) => c.id === p.cat);
  const journal = p.journal ? await fromUuid(p.journal) : null;
  const canOpen = journal?.testUserPermission?.(game.user, "OBSERVER");
  const buttons = [{ action: "ok", label: "Close", icon: "fa-solid fa-check", default: true }];
  if (canOpen) buttons.unshift({ action: "journal", label: `Open ${journal.name}`, icon: "fa-solid fa-book-open" });
  const res = await DialogV2().wait({
    window: { title: `${sing(c?.name ?? "Pin")} ${n ?? ""}: ${p.name}`, icon: "fa-solid fa-location-dot" },
    position: { width: 380 },
    content: `<p class="sma-notes">${esc(p.notes || "No notes yet.")}</p>`,
    rejectClose: false,
    buttons
  });
  if (res === "journal") journal.sheet.render(true);
}

/* ------------------------------------------------------------------ */
/* Legend window                                                       */
/* ------------------------------------------------------------------ */

class LegendApp extends foundry.applications.api.ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "sma-legend",
    classes: ["sma-legend"],
    window: { title: "Map Legend", icon: "fa-solid fa-list-ol", resizable: true, minimizable: true },
    position: { width: 300, height: 560, top: 70, left: 120 }
  };

  get title() { return Data.config().opt.title || "Map Legend"; }

  async _renderHTML() {
    const cfg = Data.config(), data = State.data(), gmv = State.gmView();
    const nums = Data.numbers(data.pins, cfg), shut = game.user.getFlag(MOD, "shut") ?? {};
    if (!canvas?.scene) return `<p class="hint">No scene is being viewed.</p>`;
    const types = cfg.ztypes.filter((t) => data.zones.some((z) => z.type === t.id && (gmv || !z.hidden)));
    let html = "";
    if (types.length) {
      html += `<section class="sec${shut.__zones ? " shut" : ""}" data-sec="__zones"><header class="sec-h"><i class="fa-solid fa-chevron-down chev"></i>Zones<span class="cnt">${types.length}</span></header><ul>`;
      for (const t of types) {
        const zs = data.zones.filter((z) => z.type === t.id && (gmv || !z.hidden)), open = shut[`zo:${t.id}`];
        html += `<li data-zt="${t.id}"><span class="sw" style="${swatchCSS(t)}"></span><span class="nm">${esc(t.name)}</span><span class="cnt">${zs.length}</span><i class="fa-solid ${open ? "fa-chevron-up" : "fa-chevron-down"} sub"></i></li>`;
        if (open) html += zs.map((z) => `<li class="zl${z.hidden ? " hid" : ""}" data-zl="${z.id}"><span class="nm">${esc(z.name)}</span>${gmv ? `<i class="fa-solid ${z.hidden ? "fa-eye-slash" : "fa-eye"} ic" data-act="zvis" data-tooltip="Show or hide for players"></i>` : ""}</li>`).join("");
      }
      html += `</ul></section>`;
    }
    for (const c of cfg.cats) {
      const ps = data.pins.filter((p) => p.cat === c.id && (gmv || !p.hidden));
      if (!ps.length && !gmv) continue;
      html += `<section class="sec${shut[c.id] ? " shut" : ""}" data-sec="${c.id}"><header class="sec-h"><i class="fa-solid fa-chevron-down chev"></i><span class="badge ${c.shape} mini" style="background:${c.color}"></span>${esc(c.name)}<span class="cnt">${ps.length}</span></header><ul>`;
      html += ps.map((p) => `<li draggable="${gmv}" data-pl="${p.id}" class="${p.hidden ? "hid" : ""}"><span class="badge ${c.shape}" style="background:${c.color};color:${inkFor(c.color)}"><b>${nums[p.id] ?? "•"}</b></span><span class="nm">${esc(p.name)}</span>${gmv ? `<i class="fa-solid ${p.hidden ? "fa-eye-slash" : "fa-eye"} ic" data-act="vis" data-tooltip="Show or hide for players"></i><i class="fa-solid fa-grip-vertical ic grip"></i>` : ""}</li>`).join("") || `<li class="empty">No pins yet</li>`;
      html += `</ul></section>`;
    }
    return html || `<p class="hint">No pins or zones on this scene yet.</p>`;
  }

  _replaceHTML(result, content) {
    content.innerHTML = result;
    content.classList.add("sma-legend-body");
  }

  _onRender() {
    const el = this.element.querySelector(".window-content");
    if (el.dataset.bound) return;
    el.dataset.bound = "1";
    el.addEventListener("click", (e) => this.#onClick(e));
    el.addEventListener("dblclick", (e) => {
      if (!State.gmView()) return;
      const li = e.target.closest("li[data-pl]"); if (li) return editPin(li.dataset.pl);
      const zl = e.target.closest("li[data-zl]"); if (zl) return editZone(zl.dataset.zl);
    });
    el.addEventListener("pointerover", (e) => { const li = e.target.closest("li[data-pl]"); Legend.highlight(li?.dataset.pl ?? null); });
    let dragLi = null;
    el.addEventListener("dragstart", (e) => { dragLi = e.target.closest("li[data-pl]"); if (!dragLi) return; dragLi.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", dragLi.dataset.pl); });
    el.addEventListener("dragover", (e) => { const li = e.target.closest("li[data-pl]"); if (!dragLi || !li) return; e.preventDefault(); el.querySelectorAll("li.drop").forEach((n) => n.classList.remove("drop")); li.classList.add("drop"); });
    el.addEventListener("dragend", () => { dragLi = null; el.querySelectorAll("li.drop,li.dragging").forEach((n) => n.classList.remove("drop", "dragging")); });
    el.addEventListener("drop", async (e) => {
      const li = e.target.closest("li[data-pl]"); if (!dragLi || !li || li === dragLi || !State.gmView()) return;
      e.preventDefault(); e.stopPropagation();
      const cfg = Data.config(), dd = clone(Data.scene());
      const a = dd.pins.find((p) => p.id === dragLi.dataset.pl), b = dd.pins.find((p) => p.id === li.dataset.pl);
      if (!a || !b) return;
      const before = Data.numbers(dd.pins, cfg);
      a.cat = b.cat;
      dd.pins.splice(dd.pins.indexOf(a), 1); dd.pins.splice(dd.pins.indexOf(b), 0, a);
      const after = Data.numbers(dd.pins, cfg);
      flash(dd.pins.filter((p) => before[p.id] !== after[p.id]).map((p) => p.id));
      await Data.save(dd);
    });
  }

  async #onClick(e) {
    const h = e.target.closest(".sec-h");
    const shut = foundry.utils.deepClone(game.user.getFlag(MOD, "shut") ?? {});
    if (h) { const id = h.parentElement.dataset.sec; shut[id] = !shut[id]; await game.user.setFlag(MOD, "shut", shut); return this.render(); }
    const li = e.target.closest("li"); if (!li) return;
    const act = e.target.dataset.act;
    if (act === "vis") return toggleHidden("pin", li.dataset.pl);
    if (act === "zvis") return toggleHidden("zone", li.dataset.zl);
    if (li.dataset.zt) { const k = `zo:${li.dataset.zt}`; shut[k] = !shut[k]; await game.user.setFlag(MOD, "shut", shut); return this.render(); }
    const R = Overlay.rect(), data = Data.scene();
    if (li.dataset.pl) {
      const p = data.pins.find((x) => x.id === li.dataset.pl); if (!p) return;
      canvas.animatePan({ x: R.x + p.x * R.w, y: R.y + p.y * R.h, scale: Math.max(canvas.stage.scale.x, 0.8), duration: 400 });
      flash([p.id]); Overlay.render();
    }
    if (li.dataset.zl) {
      const z = data.zones.find((x) => x.id === li.dataset.zl); if (!z) return;
      const [cx, cy] = centroid(z.pts);
      canvas.animatePan({ x: R.x + cx * R.w, y: R.y + cy * R.h, duration: 400 });
      if (State.gmView() && State.active) { State.selZone = z.id; Overlay.render(); }
    }
  }
}

const Legend = {
  app: null,
  get() { return (this.app ??= new LegendApp()); },
  open() { if (!this.allowed()) return ui.notifications.info("The GM has hidden the legend from players."); this.get().render({ force: true }); },
  close() { this.app?.close(); },
  toggle() { if (this.app?.rendered) this.close(); else this.open(); },
  allowed() { return isGM() || Data.config().opt.legendPlayers; },
  refresh() { if (this.app?.rendered) { if (!this.allowed()) this.close(); else this.app.render(); } },
  highlight(id) {
    if (State.hover === id) return;
    State.hover = id;
    document.querySelectorAll("#sma-overlay .sma-pin.hl, #sma-legend li.hl").forEach((n) => n.classList.remove("hl"));
    if (!id) return;
    document.querySelector(`#sma-overlay [data-pin="${id}"]`)?.classList.add("hl");
    document.querySelector(`#sma-legend [data-pl="${id}"]`)?.classList.add("hl");
  }
};

/* ------------------------------------------------------------------ */
/* Configure window                                                    */
/* ------------------------------------------------------------------ */

class ConfigApp extends foundry.applications.api.ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "sma-config",
    classes: ["sma-config"],
    window: { title: "Map Annotations: Configure", icon: "fa-solid fa-palette", resizable: true },
    position: { width: 560, height: "auto" }
  };
  tab = "cats";
  cfg = null;

  async _renderHTML() {
    this.cfg ??= Data.config();
    const cfg = this.cfg, t = this.tab;
    const shapes = ["circle", "square", "diamond", "hex"];
    const styles = [["solid", "Solid fill"], ["hatch", "Hatched"], ["cross", "Cross-hatch"], ["outline", "Outline"]];
    let h = `<nav class="sma-tabs">${[["cats", "Pin categories"], ["zones", "Zone types"], ["disp", "Display"]].map(([k, l]) => `<button type="button" data-tab="${k}" class="${t === k ? "active" : ""}">${l}</button>`).join("")}</nav>`;
    if (t === "cats") {
      h += `<div class="rows">${cfg.cats.map((c, i) => `<div class="row" data-i="${i}"><input type="color" data-k="color" value="${c.color}"><input type="text" data-k="name" value="${esc(c.name)}"><select data-k="shape">${shapes.map((s) => `<option ${s === c.shape ? "selected" : ""}>${s}</option>`).join("")}</select><button type="button" data-del="${i}" data-tooltip="Delete category"><i class="fa-solid fa-trash"></i></button></div>`).join("")}</div>
        <button type="button" data-add="cat"><i class="fa-solid fa-plus"></i> Add category</button>
        <p class="hint">Each category numbers its own pins from 1. The legend lists categories in this order.</p>`;
    } else if (t === "zones") {
      h += `<div class="rows">${cfg.ztypes.map((z, i) => `<div class="row z" data-i="${i}"><input type="color" data-k="color" value="${z.color}"><input type="text" data-k="name" value="${esc(z.name)}"><select data-k="style">${styles.map(([v, l]) => `<option value="${v}" ${v === z.style ? "selected" : ""}>${l}</option>`).join("")}</select><input type="range" min="0.05" max="0.9" step="0.05" data-k="op" value="${z.op}" data-tooltip="Opacity"><button type="button" data-del="${i}" data-tooltip="Delete zone type"><i class="fa-solid fa-trash"></i></button></div>`).join("")}</div>
        <button type="button" data-add="zone"><i class="fa-solid fa-plus"></i> Add zone type</button>`;
    } else {
      const o = cfg.opt;
      h += `<div class="form-group"><label>Legend title</label><input type="text" data-o="title" value="${esc(o.title)}"></div>
        <div class="form-group"><label>Pin size</label><input type="range" min="0.5" max="2.5" step="0.1" data-o="pinSize" value="${o.pinSize}"></div>
        <div class="form-group"><label>Show zone names on the map</label><input type="checkbox" data-o="labels" ${o.labels ? "checked" : ""}></div>
        <div class="form-group"><label>Players can open the legend</label><input type="checkbox" data-o="legendPlayers" ${o.legendPlayers ? "checked" : ""}></div>
        <div class="form-group"><label>Leave hidden pins out of the numbering</label><input type="checkbox" data-o="skipHidden" ${o.skipHidden ? "checked" : ""}></div>
        <p class="hint">With that last option on, a hidden pin has no number, so players never see a gap. Revealing it slots it in and shifts the numbers after it.</p>
        <hr><button type="button" data-seed><i class="fa-solid fa-city"></i> Load the NY2045 pins and zones into this scene</button>
        <p class="hint">Adds the 56 landmarks, bars and clubs and 19 zones traced from NY2045 (V4). Use it on a scene whose background is the NY2045 map (any resolution).</p>`;
    }
    return `<div class="sma-cfg">${h}</div>`;
  }

  _replaceHTML(result, content) { content.innerHTML = result; }

  _onRender() {
    const el = this.element.querySelector(".window-content");
    if (el.dataset.bound) return;
    el.dataset.bound = "1";
    const commit = foundry.utils.debounce(() => Data.setConfig(this.cfg), 300);
    el.addEventListener("click", async (e) => {
      const tab = e.target.closest("[data-tab]");
      if (tab) { this.tab = tab.dataset.tab; return this.render(); }
      if (e.target.closest("[data-seed]")) return importNY2045();
      const add = e.target.closest("[data-add]");
      if (add) {
        if (add.dataset.add === "cat") this.cfg.cats.push({ id: uid(), name: "Fixers", color: "#4aa3ff", shape: "square" });
        else this.cfg.ztypes.push({ id: uid(), name: "Hot Zone", color: "#ff3b3b", style: "hatch", op: 0.35 });
        await Data.setConfig(this.cfg); return this.render();
      }
      const del = e.target.closest("[data-del]");
      if (del) {
        const list = this.tab === "cats" ? this.cfg.cats : this.cfg.ztypes, it = list[Number(del.dataset.del)];
        const used = game.scenes.contents.reduce((n, s) => { const d = s.getFlag(MOD, "data"); return n + ((this.tab === "cats" ? d?.pins?.filter((p) => p.cat === it.id) : d?.zones?.filter((z) => z.type === it.id))?.length ?? 0); }, 0);
        const ok = await DialogV2().confirm({ window: { title: `Delete ${it.name}?` }, content: `<p>${used ? `${used} ${this.tab === "cats" ? "pins use" : "zones use"} this across your scenes. They stay in the scene data but won't show until you add a ${this.tab === "cats" ? "category" : "type"} with the same id back, so it's safer to rename it instead.` : "Nothing uses it yet."}</p>`, rejectClose: false });
        if (!ok) return;
        list.splice(Number(del.dataset.del), 1);
        await Data.setConfig(this.cfg); return this.render();
      }
    });
    el.addEventListener("input", (e) => {
      const row = e.target.closest(".row");
      if (row) {
        const list = this.tab === "cats" ? this.cfg.cats : this.cfg.ztypes, it = list[Number(row.dataset.i)], k = e.target.dataset.k;
        it[k] = k === "op" ? Number(e.target.value) : e.target.value;
      } else if (e.target.dataset.o) {
        const k = e.target.dataset.o;
        this.cfg.opt[k] = e.target.type === "checkbox" ? e.target.checked : (k === "pinSize" ? Number(e.target.value) : e.target.value);
      } else return;
      commit();
    });
    el.addEventListener("change", (e) => { if (e.target.type === "checkbox" || e.target.tagName === "SELECT") Data.setConfig(this.cfg); });
  }

  _onClose() { this.cfg = null; }
}
let configApp = null;

/* ------------------------------------------------------------------ */
/* Map image + export + clear                                          */
/* ------------------------------------------------------------------ */

async function changeMap() {
  const FP = foundry.applications.apps.FilePicker.implementation;
  new FP({
    type: "image",
    current: canvas.scene.background?.src ?? "",
    callback: async (path) => {
      const img = new Image();
      img.src = path;
      try { await img.decode(); } catch (err) { return ui.notifications.error(`Couldn't load ${path}`); }
      await canvas.scene.update({ "background.src": path, width: img.naturalWidth, height: img.naturalHeight });
      ui.notifications.info("Map image changed. Pins and zones kept their places.");
    }
  }).render(true);
}

async function exportImage() {
  const src = canvas.scene?.background?.src;
  if (!src) return ui.notifications.warn("This scene has no background image to export.");
  ui.notifications.info("Building the annotated image…");
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.src = src;
  try { await img.decode(); } catch (err) { return ui.notifications.error("Couldn't load the scene background."); }
  const cfg = Data.config(), data = Data.scene(), gmv = State.gmView();
  const W = img.naturalWidth, H = img.naturalHeight, sc = Math.min(1, 8192 / Math.max(W, H));
  const cw = Math.round(W * sc), ch = Math.round(H * sc);
  const cv = document.createElement("canvas"); cv.width = cw; cv.height = ch;
  const g = cv.getContext("2d");
  g.drawImage(img, 0, 0, cw, ch);
  const nums = Data.numbers(data.pins, cfg), sw = cw * 0.0009;
  const vis = (o) => gmv || !o.hidden;
  const pat = (t) => {
    if (t.style !== "hatch" && t.style !== "cross") return null;
    const s = Math.max(6, Math.round(cw * 0.006)), pc = document.createElement("canvas"); pc.width = pc.height = s;
    const q = pc.getContext("2d");
    q.strokeStyle = t.color; q.globalAlpha = Math.min(1, t.op * (t.style === "hatch" ? 1.6 : 2)); q.lineWidth = s * (t.style === "hatch" ? 0.25 : 0.12);
    q.beginPath(); q.moveTo(0, s); q.lineTo(s, 0); if (t.style === "cross") { q.moveTo(0, 0); q.lineTo(s, s); } q.stroke();
    return g.createPattern(pc, "repeat");
  };
  for (const z of data.zones.filter(vis)) {
    const t = cfg.ztypes.find((t) => t.id === z.type); if (!t) continue;
    g.beginPath(); z.pts.forEach(([x, y], i) => g[i ? "lineTo" : "moveTo"](x * cw, y * ch)); g.closePath();
    const p = pat(t); g.save();
    if (p) { g.fillStyle = p; g.fill(); } else { g.globalAlpha = t.op; g.fillStyle = t.color; g.fill(); }
    g.restore(); g.lineWidth = sw * (t.style === "outline" ? 3 : 2.2); g.strokeStyle = t.color; g.lineJoin = "round"; g.stroke();
    if (cfg.opt.labels && z.label) {
      const [cx, cy] = centroid(z.pts), txt = String(z.name).split(":")[0];
      g.font = `700 ${cw * 0.0085}px Oswald, "Modesto Condensed", sans-serif`; g.textAlign = "center"; g.textBaseline = "middle";
      g.lineWidth = cw * 0.0016; g.strokeStyle = "#0b0b12"; g.strokeText(txt, cx * cw, cy * ch); g.fillStyle = t.color; g.fillText(txt, cx * cw, cy * ch);
    }
  }
  const r = cw * 0.0062 * cfg.opt.pinSize;
  for (const p of data.pins.filter(vis)) {
    const c = cfg.cats.find((c) => c.id === p.cat); if (!c) continue;
    const x = p.x * cw, y = p.y * ch; g.beginPath();
    if (c.shape === "square") g.roundRect(x - r, y - r, 2 * r, 2 * r, r * 0.25);
    else if (c.shape === "diamond") { g.moveTo(x, y - r * 1.25); g.lineTo(x + r * 1.25, y); g.lineTo(x, y + r * 1.25); g.lineTo(x - r * 1.25, y); g.closePath(); }
    else if (c.shape === "hex") { for (let i = 0; i < 6; i++) { const a = (Math.PI / 3) * i; g[i ? "lineTo" : "moveTo"](x + Math.cos(a) * r * 1.12, y + Math.sin(a) * r * 1.12); } g.closePath(); }
    else g.arc(x, y, r, 0, Math.PI * 2);
    g.fillStyle = c.color; g.fill(); g.lineWidth = sw * 1.6; g.strokeStyle = "#0b0b12"; g.stroke();
    const n = nums[p.id];
    g.fillStyle = inkFor(c.color); g.font = `700 ${r * (n > 9 ? 1.05 : 1.25)}px Oswald, sans-serif`; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(n ?? "•", x, y + r * 0.05);
  }
  // Legend block in the top-left corner.
  const fs = cw * 0.0085, lh = fs * 1.45, colW = cw * 0.11, lx = cw * 0.012;
  let ly = cw * 0.015, col = 0;
  g.textAlign = "left"; g.textBaseline = "top";
  g.font = `700 ${fs * 2.6}px Oswald, sans-serif`; g.fillStyle = "#d9ef74"; g.fillText(cfg.opt.title || "Map Legend", lx, ly);
  ly += fs * 3.4; const top = ly;
  const block = (title, color, rows) => {
    if (ly + (rows.length + 1.6) * lh > ch * 0.55) { col++; ly = top; }
    const X = lx + col * colW;
    g.font = `700 ${fs * 1.35}px Oswald, sans-serif`; g.fillStyle = color; g.fillText(title, X, ly); ly += lh * 1.3;
    g.font = `500 ${fs}px Oswald, sans-serif`;
    for (const [a, b, c2] of rows) { g.fillStyle = c2 || color; g.fillText(a, X, ly); g.fillStyle = "#f2ead8"; g.fillText(b, X + fs * 1.9, ly); ly += lh; }
    ly += lh * 0.5;
  };
  const zt = cfg.ztypes.filter((t) => data.zones.some((z) => z.type === t.id && vis(z)));
  if (zt.length) block("Zones", "#d9ef74", zt.map((t) => ["■", t.name, t.color]));
  for (const c of cfg.cats) {
    const ps = data.pins.filter((p) => p.cat === c.id && vis(p));
    if (ps.length) block(c.name, c.color, ps.map((p) => [String(nums[p.id] ?? "•"), p.name]));
  }
  let blob;
  try { blob = await new Promise((res) => cv.toBlob(res, "image/png")); } catch (err) { blob = null; }
  if (!blob) return ui.notifications.error("The browser refused to export the image (is the background on another server?).");
  const name = `${canvas.scene.name.slugify?.() ?? "map"}-annotated.png`;
  const choice = await DialogV2().wait({
    window: { title: "Export annotated map", icon: "fa-solid fa-file-export" },
    content: `<p>Image ready: ${cw}×${ch}px${gmv ? ", including hidden pins and zones" : ", players' view"}.</p>`,
    rejectClose: false,
    buttons: [
      { action: "download", label: "Download", icon: "fa-solid fa-download", default: true },
      ...(isGM() ? [{ action: "data", label: "Save to Data/shrimps-maps", icon: "fa-solid fa-folder" }] : [])
    ]
  });
  if (choice === "download") {
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } else if (choice === "data") {
    const FP = foundry.applications.apps.FilePicker.implementation;
    try { await FP.createDirectory("data", "shrimps-maps"); } catch (err) { /* already there */ }
    await FP.upload("data", "shrimps-maps", new File([blob], name, { type: "image/png" }), {}, { notify: true });
  }
}

async function importNY2045() {
  if (!canvas?.scene || !isGM()) return;
  const cur = Data.scene();
  let mode = "add";
  if (cur.pins.length || cur.zones.length) {
    mode = await DialogV2().wait({
      window: { title: "Load NY2045 annotations" },
      content: `<p>This scene already has ${cur.pins.length} pins and ${cur.zones.length} zones.</p>`,
      rejectClose: false,
      buttons: [{ action: "replace", label: "Replace them" }, { action: "add", label: "Add to them", default: true }]
    });
    if (!mode) return;
  }
  const seed = await (await fetch(`modules/${MOD}/data/ny2045-seed.json`)).json();
  const cfg = Data.config();
  for (const id of ["landmark", "bar", "club"]) if (!cfg.cats.some((c) => c.id === id)) cfg.cats.push(DEFAULT_CONFIG.cats.find((c) => c.id === id));
  for (const id of ["exclusion", "dark", "executive", "industrial", "residential"]) if (!cfg.ztypes.some((t) => t.id === id)) cfg.ztypes.push(DEFAULT_CONFIG.ztypes.find((t) => t.id === id));
  await Data.setConfig(cfg);
  const dd = mode === "replace" ? { pins: [], zones: [] } : clone(cur);
  dd.pins.push(...seed.pins.map((p) => ({ id: uid(), notes: "", journal: "", hidden: false, ...p })));
  dd.zones.push(...seed.zones.map((z) => ({ id: uid(), hidden: false, ...z })));
  await Data.save(dd);
  ui.notifications.info(`Loaded ${seed.pins.length} pins and ${seed.zones.length} zones.`);
  Legend.open();
}

async function clearAll() {
  const res = await DialogV2().wait({
    window: { title: "Clear annotations", icon: "fa-solid fa-trash" },
    content: `<p>Remove annotations from <b>${esc(canvas.scene.name)}</b>? Ctrl+Z (with the Map Annotations controls open) brings them back this session.</p>`,
    rejectClose: false,
    buttons: [{ action: "pins", label: "Pins only" }, { action: "zones", label: "Zones only" }, { action: "all", label: "Everything", icon: "fa-solid fa-trash" }]
  });
  if (!res) return;
  const dd = clone(Data.scene());
  if (res !== "zones") dd.pins = [];
  if (res !== "pins") dd.zones = [];
  State.selZone = null;
  await Data.save(dd);
}

/* ------------------------------------------------------------------ */
/* Tool option bar (category / zone type chips)                        */
/* ------------------------------------------------------------------ */

const Toolbar = {
  el: null,
  render() {
    if (!this.el) {
      this.el = document.createElement("div");
      this.el.id = "sma-opts";
      document.body.append(this.el);
      this.el.addEventListener("click", (e) => {
        const c = e.target.closest("[data-cat]"), z = e.target.closest("[data-zt]");
        if (c) State.activeCat = c.dataset.cat;
        if (z) { State.activeZ = z.dataset.zt; Overlay.render(); }
        this.render();
      });
    }
    const cfg = Data.config(), show = State.active && State.gmView() && (State.tool === "pin" || State.tool === "zone");
    this.el.classList.toggle("show", show);
    if (!show) return;
    if (!cfg.cats.some((c) => c.id === State.activeCat)) State.activeCat = cfg.cats[0]?.id;
    if (!cfg.ztypes.some((t) => t.id === State.activeZ)) State.activeZ = cfg.ztypes[0]?.id;
    if (State.tool === "pin") {
      this.el.innerHTML = `<b>Pin type</b>${cfg.cats.map((c) => `<span class="chip${c.id === State.activeCat ? " on" : ""}" data-cat="${c.id}"><i class="sw" style="background:${c.color}"></i>${esc(c.name)}</span>`).join("")}<small>Click the map to drop the next number</small>`;
    } else {
      this.el.innerHTML = `<b>Zone type</b>${cfg.ztypes.map((t) => `<span class="chip${t.id === State.activeZ ? " on" : ""}" data-zt="${t.id}"><i class="sw sq" style="${swatchCSS(t)}"></i>${esc(t.name)}</span>`).join("")}<small class="hint-live"></small>`;
      this.refreshHint();
    }
  },
  refreshHint() {
    const h = this.el?.querySelector(".hint-live"); if (!h) return;
    h.textContent = State.draft ? `${State.draft.pts.length} corners · Enter or click the first corner to finish · Esc to cancel` : "Click to place corners";
  }
};

/* ------------------------------------------------------------------ */
/* Scene controls                                                      */
/* ------------------------------------------------------------------ */

function activateControl() {
  try { ui.controls.activate({ control: CONTROL, tool: "select" }); } catch (err) { console.warn(`${MOD} | couldn't switch controls`, err); }
}

function setActive(active) {
  State.active = active;
  if (active) canvas.activeLayer?.releaseAll?.();
  if (!active) { State.draft = null; State.selZone = null; }
  Overlay.render(); Toolbar.render();
}

Hooks.on("getSceneControlButtons", (controls) => {
  const gm = isGM();
  controls[CONTROL] = {
    name: CONTROL,
    title: "SMA.Control",
    icon: "fa-solid fa-map-location-dot",
    order: Object.keys(controls).length + 1,
    visible: true,
    activeTool: "select",
    onChange: (event, active) => setActive(active),
    onToolChange: (event, tool) => {
      State.tool = tool?.name ?? "select";
      if (State.tool !== "zone") State.draft = null;
      if (State.tool !== "select") State.selZone = null;
      Overlay.render(); Toolbar.render();
    },
    tools: {
      select: { name: "select", title: "Select, move and pan (right-click a pin or zone for options)", icon: "fa-solid fa-arrow-pointer", order: 1 },
      pin: { name: "pin", title: "Place numbered pin", icon: "fa-solid fa-location-dot", order: 2, visible: gm },
      zone: { name: "zone", title: "Draw zone (click corners, Enter to finish)", icon: "fa-solid fa-draw-polygon", order: 3, visible: gm },
      legend: { name: "legend", title: "Show or hide the legend", icon: "fa-solid fa-list-ol", order: 4, button: true, onChange: () => Legend.toggle() },
      show: { name: "show", title: "Show annotations on the map", icon: "fa-solid fa-layer-group", order: 5, toggle: true, active: game.settings.get(MOD, "show"), onChange: (event, active) => game.settings.set(MOD, "show", active) },
      preview: { name: "preview", title: "Preview what players see", icon: "fa-solid fa-user-secret", order: 6, toggle: true, active: State.playerPreview, visible: gm, onChange: (event, active) => { State.playerPreview = active; State.draft = null; State.selZone = null; Overlay.render(); Toolbar.render(); } },
      config: { name: "config", title: "Configure categories and zone types", icon: "fa-solid fa-palette", order: 7, button: true, visible: gm, onChange: () => (configApp ??= new ConfigApp()).render({ force: true }) },
      map: { name: "map", title: "Change map image (keeps pins in place)", icon: "fa-solid fa-image", order: 8, button: true, visible: gm, onChange: () => changeMap() },
      export: { name: "export", title: "Export annotated map image", icon: "fa-solid fa-file-export", order: 9, button: true, onChange: () => exportImage() },
      undo: { name: "undo", title: "Undo (Ctrl+Z)", icon: "fa-solid fa-rotate-left", order: 10, button: true, visible: gm, onChange: () => undo() },
      clear: { name: "clear", title: "Clear annotations", icon: "fa-solid fa-trash", order: 11, button: true, visible: gm, onChange: () => clearAll() }
    }
  };
});

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

Hooks.once("init", () => {
  game.settings.register(MOD, "config", { scope: "world", config: false, type: Object, default: clone(DEFAULT_CONFIG), onChange: () => { Overlay.render(); Toolbar.render(); configApp?.rendered && !configApp.element.contains(document.activeElement) && configApp.render(); } });
  game.settings.register(MOD, "show", { scope: "client", config: false, type: Boolean, default: true, onChange: () => Overlay.render() });
  game.settings.register(MOD, "autoLegend", { name: "SMA.Settings.AutoLegend.Name", hint: "SMA.Settings.AutoLegend.Hint", scope: "client", config: true, type: Boolean, default: true });
});

Hooks.once("ready", () => {
  Overlay.mount();
  Overlay.render();
  game.modules.get(MOD).api = { open: () => Legend.open(), exportImage, importNY2045, data: () => Data.scene(), config: () => Data.config() };
});

Hooks.on("canvasReady", () => {
  State.undo = []; State.local = null; State.draft = null; State.selZone = null;
  Overlay.mount();
  Overlay.render();
  const d = Data.scene();
  if (game.settings.get(MOD, "autoLegend") && (d.pins.length || d.zones.length) && Legend.allowed()) Legend.open();
  else Legend.refresh();
});

Hooks.on("canvasPan", () => Overlay.syncTransform());
Hooks.on("canvasTearDown", () => { if (Overlay.root) Overlay.root.innerHTML = ""; });
Hooks.on("updateScene", (scene, changes) => {
  if (scene.id !== canvas?.scene?.id) return;
  if (foundry.utils.hasProperty(changes, `flags.${MOD}`) || foundry.utils.hasProperty(changes, `flags.-=${MOD}`)) { State.local = null; Overlay.render(); }
});
window.addEventListener("resize", () => Overlay.syncTransform());
