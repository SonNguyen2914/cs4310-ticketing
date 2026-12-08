// Canvas seat map: pan, pinch/wheel zoom, section overview that turns into
// individual seats as you zoom in, mouse/touch/keyboard selection.
// Used twice: the live sale (mode 'sale') and the on-sale rush (mode 'rush').
// A general-admission section (ga: true) has tickets but no assigned spots: in
// the sale it is one clickable area; the rush draws its tickets as dots.

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const probe = document.createElement('canvas').getContext('2d');
const rgb = (color) => { probe.fillStyle = '#000'; probe.fillStyle = color; const h = probe.fillStyle; return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)); };
const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
// Black or white, whichever reads better on `fill` painted at `alpha` over `under`. One of the two is always at least 4.5 to 1.
const labelOn = (fill, alpha, under) => { const a = rgb(fill), b = rgb(under), l = lum(a.map((v, i) => v * alpha + b[i] * (1 - alpha))); return (1.05) / (l + 0.05) >= (l + 0.05) / 0.05 ? '#ffffff' : '#0c0d10'; };

export class SeatMap {
  constructor(canvas, venue, opts = {}) {
    this.c = canvas; this.g = canvas.getContext('2d'); this.v = venue; this.o = opts;
    this.mode = opts.mode || 'sale';
    this.inset = opts.inset || [0, 0];     // room kept clear at the top and bottom of the box for what is laid over the map
    this.R = venue.seatR;                  // seat radius in map units
    const n = this.n = venue.total;
    this.x = new Float32Array(n); this.y = new Float32Array(n);
    this.secOf = new Uint8Array(n); this.rowOf = new Uint16Array(n); this.numOf = new Uint8Array(n);
    this.acc = new Uint8Array(n); this.gaSeat = new Uint8Array(n);
    this.rows = [];
    venue.sections.forEach((s, si) => s.rows.forEach((r) => {
      const ri = this.rows.length, g = r.g; this.rows.push({ ...r, sec: si, ga: !!(s.ga || s.suite) });
      for (let i = 0; i < r.count; i++) {
        const id = r.first + i;
        this.secOf[id] = si; this.rowOf[id] = ri; this.numOf[id] = i + 1; this.gaSeat[id] = s.ga || s.suite ? 1 : 0;   // tickets with no spot of their own on the map: the floor, and suites
        if (g.length === 3) { const a = g[1] + i * g[2]; this.x[id] = venue.cx - g[0] * Math.cos(a); this.y[id] = venue.cy + g[0] * Math.sin(a); }
        else { this.x[id] = g[0] + i * g[2]; this.y[id] = g[1] + i * g[3]; }
      }
    }));
    for (const id of venue.acc) this.acc[id] = 1;
    this.comp = new Uint8Array(n); for (const id of venue.comp || []) this.comp[id] = 1;   // companion seats
    this.kill = new Uint8Array(n); for (const id of venue.kill || []) this.kill[id] = 1;   // never sold
    this.resale = new Map();               // seat -> asking price, for tickets listed for resale
    this.state = new Uint8Array(n);        // sale: 0 free, 1 held, 2 sold. rush: 0 unsold, 1 sold, 2 held twice, 3 sold twice
    this.shown = null;                     // rush: seats revealed so far (null = all)
    this.mine = new Set(); this.pending = new Set();
    this.pulses = new Map(); this.secPulse = new Map();   // seat or section -> when it last changed hands
    this.still = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.accOnly = false; this.accAvail = new Uint16Array(venue.sections.length);
    this.tiersOn = null;                   // Set of tier indexes, or null for all
    this.avail = new Uint16Array(venue.sections.length);
    this.total = venue.sections.map((s) => s.rows.reduce((a, r) => a + r.count, 0));
    this.cursor = -1; this.hover = -1; this.hoverSec = -1;
    this.focusY = 0.5;                     // where zoomToSeats puts the seats, as a share of the box height
    this.view = { k: 1, x: 0, y: 0 }; this.atFit = true; this.W = 0; this.H = 0;
    this.readTheme();
    this.bind();
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    this.resize();
  }

  /* ---------- data ---------- */
  info(id) {
    const s = this.v.sections[this.secOf[id]], t = this.v.tiers[s.tier], row = this.rows[this.rowOf[id]], base = row.p || t.price;
    return {
      id, section: s.id, sectionName: s.name, level: s.level, ga: !!s.ga, suite: !!s.suite, row: row.label, num: this.numOf[id], tier: s.tier,
      base, price: this.o.price ? this.o.price(base, this.secOf[id]) : base,   // list price of the row; what it costs right now
      acc: !!this.acc[id], comp: !!this.comp[id], kill: !!this.kill[id], lv: !!row.lv,
    };
  }
  setStates(str) { // 'F' | 'H' | 'S' per seat
    for (let i = 0; i < this.n; i++) this.state[i] = str.charCodeAt(i) === 70 ? 0 : str.charCodeAt(i) === 72 ? 1 : 2;
    this.recount(); this.draw();
  }
  setState(id, ch) { this.state[id] = ch === 'F' ? 0 : ch === 'H' ? 1 : 2; }
  recount() {
    this.avail.fill(0); this.accAvail.fill(0); this.heldNow = 0;
    for (let i = 0; i < this.n; i++) if (this.state[i] === 1) this.heldNow++; else if (this.state[i] === 0) { this.avail[this.secOf[i]]++; if (this.acc[i]) this.accAvail[this.secOf[i]]++; }
  }
  readTheme() {
    this.col = {
      tiers: this.v.tiers.map((_, i) => css('--t' + i)), ink: css('--ink'), bg: css('--surface'), off: css('--seat-off'),
      shell: css('--map-shell'), line: css('--line'), muted: css('--muted'), accent: css('--accent'),
      ok: css('--ok'), bad: css('--bad'), warn: css('--warn'), font: css('--font') || 'system-ui',
    };
    this.draw();
  }

  /* ---------- view ---------- */
  fitView() {
    const pad = 10, [it, ib] = this.inset, k = Math.max(0.05, Math.min((this.W - pad * 2) / this.v.w, (this.H - it - ib - pad * 2) / this.v.h));
    return { k, x: (this.W - this.v.w * k) / 2, y: it + (this.H - it - ib - this.v.h * k) / 2 };
  }
  maxK(f) { return Math.max(f.k * 16, 14 / this.R); }
  resize() {
    const r = this.c.parentElement.getBoundingClientRect();
    if (!r.width || !r.height) return;
    this.c.parentElement.style.setProperty('--fit-h', Math.round((r.width - 20) * (this.v.h / this.v.w) + this.inset[0] + this.inset[1] + 24) + 'px');   // no taller than the venue needs
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.W = r.width; this.H = r.height;
    this.c.width = Math.round(r.width * this.dpr); this.c.height = Math.round(r.height * this.dpr);
    if (this.atFit) this.view = this.fitView();
    this.clamp();
    this.draw();
  }
  legal(v) { // the nearest view that is inside the zoom limits and keeps the venue on screen
    const f = this.fitView(), k = Math.max(f.k, Math.min(this.maxK(f), v.k));
    const w = this.v.w * k, h = this.v.h * k, m = 60;
    return {
      k,
      x: w <= this.W ? (this.W - w) / 2 : Math.min(m, Math.max(this.W - w - m, v.x)),
      y: h <= this.H - this.inset[0] - this.inset[1] ? this.inset[0] + (this.H - this.inset[0] - this.inset[1] - h) / 2 : Math.min(m, Math.max(this.H - h - m, v.y)),
    };
  }
  clamp() {
    this.view = this.legal(this.view);
    const fit = Math.abs(this.view.k - this.fitView().k) < 1e-3;
    if (fit !== this.atFit || !this.touchSet) { // zoomed out: a swipe on the map scrolls the page. zoomed in: it pans the map
      this.touchSet = true; this.c.style.touchAction = fit ? 'pan-y' : 'none';
    }
    this.atFit = fit;
  }
  zoomAt(sx, sy, k) {
    const v = this.view, wx = (sx - v.x) / v.k, wy = (sy - v.y) / v.k, f = this.fitView();
    k = Math.max(f.k, Math.min(this.maxK(f), k));   // limit the zoom first, or the point under the finger slides away at either end
    this.anim = (this.anim || 0) + 1;
    v.k = k; v.x = sx - wx * k; v.y = sy - wy * k;
    this.clamp(); this.draw();
  }
  zoomBy(f) { this.animateTo(this.viewFor((this.W / 2 - this.view.x) / this.view.k, (this.H / 2 - this.view.y) / this.view.k, this.view.k * f)); }
  viewFor(wx, wy, k) {
    const f = this.fitView(); k = Math.max(f.k, Math.min(this.maxK(f), k));
    return { k, x: this.W / 2 - wx * k, y: this.H / 2 - wy * k };
  }
  reset() { this.animateTo(this.fitView()); }
  zoomToSection(si) {
    if (this.accOnly) { // go straight to that section's accessible spaces
      const ids = []; for (let i = 0; i < this.n; i++) if (this.acc[i] && this.secOf[i] === si) ids.push(i);
      if (ids.length) { // fit all of them, clear of the legend
        let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
        for (const id of ids) { x0 = Math.min(x0, this.x[id]); x1 = Math.max(x1, this.x[id]); y0 = Math.min(y0, this.y[id]); y1 = Math.max(y1, this.y[id]); }
        const k = Math.min(this.W / (x1 - x0 + this.R * 10), this.H / (y1 - y0 + this.R * 26), 9 / this.R);
        return this.animateTo(this.viewFor((x0 + x1) / 2, (y0 + y1) / 2, k));
      }
    }
    const p = this.v.sections[si].poly;
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const [x, y] of p) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    const k = Math.min(this.W / (x1 - x0 + 30), this.H / (y1 - y0 + 30), 13 / this.R);
    this.animateTo(this.viewFor((x0 + x1) / 2, (y0 + y1) / 2, Math.max(k, 6 / this.R)));
  }
  zoomToSeats(ids) {
    let x = 0, y = 0; for (const id of ids) { x += this.x[id]; y += this.y[id]; }
    const v = this.viewFor(x / ids.length, y / ids.length, Math.max(this.view.k, 7.5 / this.R));
    v.y += (this.focusY - 0.5) * this.H;                 // when a sheet covers the bottom of the map, aim higher
    this.animateTo(v);
  }
  animateTo(to, ms = 320) {
    to = this.legal(to);
    const from = { ...this.view }, t0 = performance.now(), run = this.anim = (this.anim || 0) + 1;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) ms = 0;
    const step = () => {
      if (run !== this.anim) return;                       // a newer move or a drag took over
      const t = ms ? Math.min(1, (performance.now() - t0) / ms) : 1, e = 1 - Math.pow(1 - t, 3);
      this.view = { k: from.k + (to.k - from.k) * e, x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e };
      if (t === 1) this.clamp();
      this.paint();
      if (t < 1) this.frame(step);
    };
    step();
  }
  frame(fn) { // requestAnimationFrame, with a timer in case the tab is not being painted
    let done = false; const run = () => { if (!done) { done = true; fn(); } };
    requestAnimationFrame(run); setTimeout(run, 60);
  }
  pulse(ids) { // other buyers just took or released these seats
    if (this.still || !ids.length) return;
    const t = performance.now();
    for (const id of ids) { this.pulses.set(id, t); this.secPulse.set(this.secOf[id], t); }
    this.draw();
  }
  draw() { if (this.queued) return; this.queued = true; this.frame(() => { this.queued = false; this.paint(); }); }

  /* ---------- painting ---------- */
  paint() {
    const g = this.g, { k, x: ox, y: oy } = this.view, W = this.W, H = this.H, c = this.col, v = this.v;
    if (!W) return;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const X = (wx) => wx * k + ox, Y = (wy) => wy * k + oy;
    const rp = this.R * k, rush = this.mode === 'rush', detail = rush || rp >= 2.3;
    const path = (pts) => { g.beginPath(); pts.forEach(([px, py], i) => (i ? g.lineTo(X(px), Y(py)) : g.moveTo(X(px), Y(py)))); g.closePath(); };
    const on = (s) => !this.tiersOn || this.tiersOn.has(s.tier);

    // the building, then the stage
    path(v.shell); g.fillStyle = c.shell; g.fill();
    const st = v.stage;
    g.fillStyle = c.ink;
    if (st.poly) { path(st.poly); g.fill(); }
    else { g.beginPath(); g.roundRect(X(st.x), Y(st.y), st.w * k, st.h * k, 6 * k); g.fill(); }
    g.fillStyle = c.bg; g.font = `700 ${Math.max(9, Math.min(13 * k, 24))}px ${c.font}`; g.textAlign = 'center'; g.textBaseline = 'middle';
    if (st.h * k >= 22) g.fillText('STAGE', X(st.lx !== undefined ? st.lx : st.x + st.w / 2), Y(st.ly !== undefined ? st.ly : st.y + st.h / 2));   // too small to read: the shape alone says it
    if (v.mix) { // the sound desk at the back of the floor
      const m = v.mix.box;
      path(v.mix.poly); g.fillStyle = '#fff'; g.globalAlpha = lum(rgb(c.shell)) > 0.4 ? 0.9 : 0.2; g.fill(); g.globalAlpha = 1;   // a lighter patch than the floor around it
      g.fillStyle = c.off; g.beginPath(); g.roundRect(X(m.x), Y(m.y), m.w * k, m.h * k, 2 * k); g.fill();
      if (m.w * k >= 34) { g.fillStyle = c.muted; g.font = `700 ${Math.max(7, Math.min(6.5 * k, 16))}px ${c.font}`; g.fillText('MIX', X(m.x + m.w / 2), Y(m.y + m.h / 2)); }
    }

    // sections
    const mineSecs = new Set(); for (const id of this.mine) mineSecs.add(this.secOf[id]);
    v.sections.forEach((s, si) => {
      path(s.poly);
      if (rush || (detail && !s.ga && !s.suite)) {
        g.globalAlpha = rush ? 0.05 : 0.08; g.fillStyle = rush ? c.muted : c.tiers[s.tier]; g.fill(); g.globalAlpha = 1;
      } else {
        const yours = s.suite && mineSecs.has(si);       // a suite you hold is drawn like your seats, not like a taken one
        const live = yours || (on(s) && (this.accOnly ? this.accAvail[si] > 0 : this.avail[si] > 0));
        const alpha = live ? 1 : 0.14;   // one strength per price; how many are left is in the hover tip and the list
        s._label = yours ? c.bg : live ? labelOn(c.tiers[s.tier], alpha, c.shell) : c.muted;
        g.globalAlpha = alpha;
        g.fillStyle = yours ? c.ink : live ? c.tiers[s.tier] : c.muted; g.fill(); g.globalAlpha = 1;
        if (si === this.hoverSec || (s.suite && mineSecs.has(si))) { g.lineWidth = 2; g.strokeStyle = c.ink; g.stroke(); }
      }
    });

    if (detail) this.paintSeats(X, Y, rp, rush);
    if (!rush && (this.pulses.size || this.secPulse.size)) this.paintPulses(X, Y, rp, detail, path);

    // section labels (overview), row numbers and seat numbers (close up)
    g.textAlign = 'center'; g.textBaseline = 'middle';
    v.sections.forEach((s, si) => {
      const solid = !rush && (!detail || s.ga || s.suite);
      if (!solid && rp >= 6) return;
      if (s.suite && (rush || rp < 1.5)) return;                  // suite numbers only once there is room for them
      g.font = `700 ${Math.max(8, Math.min((s.ga ? 17 : s.suite ? 7 : 15) * k, 22))}px ${c.font}`;
      if (solid) g.fillStyle = s._label || c.muted; else { g.globalAlpha = 0.7; g.fillStyle = c.ink; }
      let label = s.ga ? 'GA FLOOR' : s.suite && mineSecs.has(si) ? s.id + ' ✓' : s.id;
      if (s.ga && !rush) { let mineHere = 0; for (const id of this.mine) if (this.secOf[id] === si) mineHere++; if (mineHere) label += ` · ${mineHere} yours`; }
      g.fillText(label, X(s.lx), Y(s.ly)); g.globalAlpha = 1;
    });
    if (detail && rp >= 5.5 && !rush) {
      g.fillStyle = c.muted; g.font = `600 ${Math.max(8, Math.min(rp * 1.15, 13))}px ${c.font}`;
      for (const r of this.rows) {
        if (r.ga || r.count < 2) continue;
        const a = r.first, b = r.first + 1;
        const dx = this.x[a] - this.x[b], dy = this.y[a] - this.y[b], d = Math.hypot(dx, dy) || 1;
        const lx = X(this.x[a] + (dx / d) * this.R * 3.4), ly = Y(this.y[a] + (dy / d) * this.R * 3.4);
        if (lx > -20 && lx < W + 20 && ly > -20 && ly < H + 20) g.fillText(r.label, lx, ly);
      }
    }
  }

  paintPulses(X, Y, rp, detail, path) { // a ring around a seat that just changed hands; a soft flash on its section from far out
    const g = this.g, now = performance.now(), W = this.W, H = this.H;
    let alive = false;
    for (const [si, t] of this.secPulse) {
      const p = (now - t) / 800;
      if (p >= 1) { this.secPulse.delete(si); continue; }
      alive = true;
      const s = this.v.sections[si];
      if (detail && !s.ga && !s.suite) continue;
      path(s.poly); g.globalAlpha = (1 - p) * 0.4; g.fillStyle = '#fff'; g.fill();
    }
    g.strokeStyle = this.col.ink;
    for (const [id, t] of this.pulses) {
      const p = (now - t) / 1100;
      if (p >= 1) { this.pulses.delete(id); continue; }
      alive = true;
      if (!detail || this.gaSeat[id]) continue;
      const sx = X(this.x[id]), sy = Y(this.y[id]);
      if (sx < -20 || sx > W + 20 || sy < -20 || sy > H + 20) continue;
      g.globalAlpha = (1 - p) * 0.85; g.lineWidth = Math.max(1, rp * 0.3);
      g.beginPath(); g.arc(sx, sy, rp * (1 + p * 1.9), 0, 6.2832); g.stroke();
    }
    g.globalAlpha = 1;
    if (alive) this.draw();
  }

  paintSeats(X, Y, rp, rush) {
    const g = this.g, c = this.col, W = this.W, H = this.H, m = rp * 2 + 4;
    const dot = (id, r) => { const sx = X(this.x[id]), sy = Y(this.y[id]); g.moveTo(sx + r, sy); g.arc(sx, sy, r, 0, 6.2832); };
    const vis = [];
    for (let i = 0; i < this.n; i++) {
      if (!rush && this.gaSeat[i]) continue;
      const sx = X(this.x[i]), sy = Y(this.y[i]);
      if (sx > -m && sx < W + m && sy > -m && sy < H + m) vis.push(i);
    }
    if (rush) {
      const groups = [[], [], [], []];
      for (const i of vis) groups[this.shown && !this.shown[i] ? 0 : this.state[i]].push(i);
      g.fillStyle = c.off; g.beginPath(); for (const i of groups[0]) dot(i, Math.max(0.6, rp * 0.45)); g.fill();
      g.fillStyle = c.ok; g.beginPath(); for (const i of groups[1]) dot(i, Math.max(0.8, rp)); g.fill();
      g.fillStyle = c.warn; g.beginPath(); for (const i of groups[2]) dot(i, Math.max(2.2, rp * 1.15)); g.fill();
      g.fillStyle = c.bad; g.beginPath(); for (const i of groups[3]) dot(i, Math.max(2.8, rp * 1.3)); g.fill();
      g.strokeStyle = '#fff'; g.lineWidth = Math.max(1, rp * 0.3); g.beginPath(); // a cross on double-sold seats, so colour is not the only signal
      const q = Math.max(1.3, rp * 0.55);
      for (const i of groups[3]) { const sx = X(this.x[i]), sy = Y(this.y[i]); g.moveTo(sx - q, sy - q); g.lineTo(sx + q, sy + q); g.moveTo(sx + q, sy - q); g.lineTo(sx - q, sy + q); }
      g.stroke();
      return;
    }
    const byTier = this.v.tiers.map(() => []), dim = this.v.tiers.map(() => []), off = [], mine = [], pend = [], accFree = [], accOff = [], compFree = [], res = [];
    for (const i of vis) {
      if (this.mine.has(i)) mine.push(i);
      else if (this.pending.has(i)) pend.push(i);
      else if (this.state[i] !== 0) (this.resale.has(i) ? res : this.acc[i] ? accOff : off).push(i);
      else {
        const t = this.v.sections[this.secOf[i]].tier, lit = (!this.tiersOn || this.tiersOn.has(t)) && (!this.accOnly || this.acc[i]);
        (lit ? byTier : dim)[t].push(i);
        if (this.acc[i] && lit) (this.comp[i] ? compFree : accFree).push(i);
      }
    }
    g.fillStyle = c.off; g.beginPath(); for (const i of off) dot(i, Math.max(0.6, rp * 0.38)); g.fill();
    const sq = (i, h) => { const sx = X(this.x[i]), sy = Y(this.y[i]); g.roundRect(sx - h, sy - h, h * 2, h * 2, h * 0.3); };
    g.beginPath(); for (const i of accOff) sq(i, Math.max(0.8, rp * 0.5)); g.fill();   // a taken accessible space keeps its square
    const seats = (list) => {
      g.beginPath();
      for (const i of list) {
        if (this.acc[i]) sq(i, rp * 1.12); // accessible: a square, a little larger than a seat
        else dot(i, rp);
      }
      g.fill();
    };
    byTier.forEach((list, t) => { g.fillStyle = c.tiers[t]; seats(list); });
    g.globalAlpha = 0.22; dim.forEach((list, t) => { g.fillStyle = c.tiers[t]; seats(list); }); g.globalAlpha = 1;
    for (const i of res) { // a ticket someone is reselling: a ring in its price colour
      const sx = X(this.x[i]), sy = Y(this.y[i]), r = Math.max(2.2, rp);
      g.fillStyle = c.tiers[this.v.sections[this.secOf[i]].tier]; g.beginPath(); g.arc(sx, sy, r, 0, 6.2832); g.fill();
      g.fillStyle = c.bg; g.beginPath(); g.arc(sx, sy, r * 0.5, 0, 6.2832); g.fill();
    }
    if (rp >= 4.5 && compFree.length) { // a plus inside each free companion seat
      const h = rp * 0.5;
      g.strokeStyle = '#fff'; g.lineWidth = Math.max(1, rp * 0.2); g.lineCap = 'round'; g.beginPath();
      for (const i of compFree) { const sx = X(this.x[i]), sy = Y(this.y[i]); g.moveTo(sx - h, sy); g.lineTo(sx + h, sy); g.moveTo(sx, sy - h); g.lineTo(sx, sy + h); }
      g.stroke();
    }
    if (rp >= 4.5) { // the wheelchair symbol inside each free accessible square
      const h = rp * 0.8;
      g.strokeStyle = g.fillStyle = '#fff'; g.lineWidth = h * 0.14; g.lineCap = 'round'; g.lineJoin = 'round';
      for (const i of accFree) {
        const sx = X(this.x[i]), sy = Y(this.y[i]);
        g.beginPath(); g.arc(sx - 0.15 * h, sy - 0.62 * h, 0.17 * h, 0, 6.2832); g.fill();
        g.beginPath();
        g.moveTo(sx - 0.15 * h, sy - 0.4 * h); g.lineTo(sx - 0.15 * h, sy + 0.1 * h); g.lineTo(sx + 0.35 * h, sy + 0.1 * h); g.lineTo(sx + 0.5 * h, sy + 0.55 * h);
        g.moveTo(sx - 0.15 * h, sy - 0.15 * h); g.lineTo(sx + 0.25 * h, sy - 0.15 * h);
        g.moveTo(sx + 0.295 * h, sy + 0.444 * h); g.arc(sx - 0.1 * h, sy + 0.3 * h, 0.42 * h, 0.349, 3.491);
        g.stroke();
      }
    } else if (rp >= 3) { // too small for the symbol: a white frame inside the square
      g.strokeStyle = '#fff'; g.lineWidth = Math.max(1, rp * 0.2); g.beginPath(); for (const i of accFree) sq(i, rp * 0.62); g.stroke();
    }
    if (rp >= 11) { // seat numbers
      g.fillStyle = '#fff'; g.font = `600 ${rp * 0.9}px ${c.font}`; g.textAlign = 'center'; g.textBaseline = 'middle';
      for (const list of byTier) for (const i of list) if (!this.acc[i]) g.fillText(this.numOf[i], X(this.x[i]), Y(this.y[i]) + 0.5);   // accessible squares carry the symbol instead
    }
    // pending: ring. mine: solid ink with a tick.
    g.lineWidth = Math.max(1.5, rp * 0.3); g.strokeStyle = c.ink; g.beginPath(); for (const i of pend) dot(i, rp); g.stroke();
    const rm = Math.max(3.2, rp * 1.25);
    g.fillStyle = c.ink; g.beginPath(); for (const i of mine) dot(i, rm); g.fill();
    g.strokeStyle = c.bg; g.lineWidth = Math.max(1.2, rm * 0.24); g.lineCap = 'round'; g.lineJoin = 'round'; g.beginPath();
    for (const i of mine) { const sx = X(this.x[i]), sy = Y(this.y[i]); g.moveTo(sx - rm * 0.45, sy + rm * 0.02); g.lineTo(sx - rm * 0.12, sy + rm * 0.36); g.lineTo(sx + rm * 0.48, sy - rm * 0.32); }
    g.stroke();
    for (const [id, col] of [[this.hover, c.ink], [this.cursor, c.accent]]) {
      if (id < 0) continue;
      g.strokeStyle = col; g.lineWidth = 2.5; g.beginPath(); dot(id, Math.max(rp, 3) + 3.5); g.stroke();
    }
  }

  /* ---------- hit testing ---------- */
  seatAt(sx, sy) {
    const { k, x, y } = this.view, wx = (sx - x) / k, wy = (sy - y) / k;
    const reach = Math.max(this.R * 1.5, 13 / k);
    let best = -1, bd = reach * reach;
    for (let i = 0; i < this.n; i++) { if (this.gaSeat[i]) continue; const dx = this.x[i] - wx, dy = this.y[i] - wy, d = dx * dx + dy * dy; if (d < bd) { bd = d; best = i; } }
    return best;
  }
  sectionAt(sx, sy) {
    const { k, x, y } = this.view, wx = (sx - x) / k, wy = (sy - y) / k;
    return this.v.sections.findIndex((s) => {
      let inside = false; const p = s.poly;
      for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
        if ((p[i][1] > wy) !== (p[j][1] > wy) && wx < ((p[j][0] - p[i][0]) * (wy - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) inside = !inside;
      }
      return inside;
    });
  }
  get seatLevel() { return this.R * this.view.k >= 4.2; }
  isGa(si) { return si >= 0 && !!(this.v.sections[si].ga || this.v.sections[si].suite); }

  /* ---------- input ---------- */
  bind() {
    const c = this.c, ptrs = new Map();
    let drag = null, pinch = null;
    const pos = (e) => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    c.addEventListener('pointerdown', (e) => {
      try { c.setPointerCapture(e.pointerId); } catch { /* no capture for this pointer: gestures still work while it stays over the map */ }
      ptrs.set(e.pointerId, pos(e));
      if (ptrs.size === 1) { const [x, y] = pos(e); drag = { x, y, vx: this.view.x, vy: this.view.y, moved: false }; }
      else if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), k: this.view.k }; drag = null; }
    });
    c.addEventListener('pointermove', (e) => {
      const p = pos(e);
      if (ptrs.has(e.pointerId)) ptrs.set(e.pointerId, p);
      if (pinch && ptrs.size === 2) {
        const [a, b] = [...ptrs.values()];
        this.zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (pinch.k * Math.hypot(a[0] - b[0], a[1] - b[1])) / pinch.d);
      } else if (drag) {
        const dx = p[0] - drag.x, dy = p[1] - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) > 6) { drag.moved = true; this.setHover(-1, -1, e); }
        if (drag.moved) { this.anim = (this.anim || 0) + 1; this.view.x = drag.vx + dx; this.view.y = drag.vy + dy; this.clamp(); this.draw(); }
      } else if (e.pointerType === 'mouse') this.hoverAt(p, e);
    });
    const up = (e) => {
      const wasPinch = !!pinch;
      if (drag && !drag.moved && !wasPinch && e.type === 'pointerup') this.click(pos(e), e);
      ptrs.delete(e.pointerId); if (ptrs.size < 2) pinch = null;
      drag = ptrs.size === 1 && wasPinch ? { x: [...ptrs.values()][0][0], y: [...ptrs.values()][0][1], vx: this.view.x, vy: this.view.y, moved: true } : null;
    };
    c.addEventListener('pointerup', up); c.addEventListener('pointercancel', up);
    c.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') this.setHover(-1, -1, e); });
    c.addEventListener('wheel', (e) => {
      if (this.atFit && e.deltaY > 0 && !e.ctrlKey) return;   // nothing left to zoom out of: the page scrolls
      e.preventDefault(); const [x, y] = pos(e);
      this.zoomAt(x, y, this.view.k * Math.exp(-e.deltaY * (e.ctrlKey ? 0.012 : 0.0018)));
      this.hoverAt([x, y], e);
    }, { passive: false });
    c.addEventListener('keydown', (e) => this.key(e));
    c.addEventListener('blur', () => { this.cursor = -1; this.draw(); });
  }
  hoverAt([x, y], e) {
    if (this.mode === 'rush') return;
    const si = this.sectionAt(x, y);
    if (this.isGa(si) || !this.seatLevel) this.setHover(-1, si, e);
    else this.setHover(this.seatAt(x, y), -1, e);
  }
  setHover(seat, sec, e) {
    if (seat === this.hover && sec === this.hoverSec && seat < 0 && sec < 0) return;
    this.hover = seat; this.hoverSec = sec;
    this.c.style.cursor = seat >= 0 || sec >= 0 ? 'pointer' : 'grab';
    if (this.o.onHover) this.o.onHover(seat >= 0 ? { seat } : sec >= 0 ? { section: sec } : null, e.clientX, e.clientY);
    this.draw();
  }
  click([x, y], e) {
    if (this.mode === 'rush') return;
    const si = this.sectionAt(x, y);
    if (this.isGa(si)) { const cb = this.v.sections[si].suite ? this.o.onSuite : this.o.onGa; if (cb) cb(si, e.pointerType); return; }   // the floor: one click holds tickets, there are no spots to pick
    if (this.seatLevel) { const id = this.seatAt(x, y); if (id >= 0 && this.o.onSeat) this.o.onSeat(id, e.pointerType); return; }
    this.setHover(-1, -1, e);
    if (si >= 0) this.zoomToSection(si); else this.animateTo(this.viewFor((x - this.view.x) / this.view.k, (y - this.view.y) / this.view.k, this.view.k * 1.8));
  }
  key(e) {
    const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (dir && this.mode === 'sale') {
      e.preventDefault();
      let id = this.cursor;
      if (id < 0) { // start at the free seat nearest the middle of what is on screen
        const wx = (this.W / 2 - this.view.x) / this.view.k, wy = (this.H / 2 - this.view.y) / this.view.k;
        let bd = 1e12;
        for (let i = 0; i < this.n; i++) { if (this.state[i] || this.gaSeat[i]) continue; const d = (this.x[i] - wx) ** 2 + (this.y[i] - wy) ** 2; if (d < bd) { bd = d; id = i; } }
      } else {
        let best = -1, bs = 1e12;
        for (let i = 0; i < this.n; i++) {
          if (this.gaSeat[i]) continue;
          const dx = this.x[i] - this.x[id], dy = this.y[i] - this.y[id];
          const along = dx * dir[0] + dy * dir[1], perp = Math.abs(dx * dir[1] - dy * dir[0]);
          if (along < this.R * 0.6 || perp > along * 1.2 + this.R * 1.5) continue;
          const s = along + perp * 2.2; if (s < bs) { bs = s; best = i; }
        }
        if (best >= 0) id = best;
      }
      if (id < 0) return;
      this.cursor = id;
      const sx = this.x[id] * this.view.k + this.view.x, sy = this.y[id] * this.view.k + this.view.y;
      if (!this.seatLevel || sx < 30 || sx > this.W - 30 || sy < 30 || sy > this.H - 30) this.animateTo(this.viewFor(this.x[id], this.y[id], Math.max(this.view.k, 8 / this.R)), 180);
      else this.draw();
      if (this.o.onFocusSeat) this.o.onFocusSeat(id);
    } else if ((e.key === 'Enter' || e.key === ' ') && this.cursor >= 0) { e.preventDefault(); if (this.o.onSeat) this.o.onSeat(this.cursor, 'key'); }
    else if (e.key === '+' || e.key === '=') this.zoomBy(1.6);
    else if (e.key === '-') this.zoomBy(1 / 1.6);
    else if (e.key === '0' || e.key === 'Escape') this.reset();
  }
}
