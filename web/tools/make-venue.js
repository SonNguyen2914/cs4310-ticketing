#!/usr/bin/env node
// Generates web/public/venue.json: Sphere (Las Vegas) in its concert layout
// with a general-admission floor: 17,600 reserved seats + 2,400 standing
// floor tickets + 23 suites of 12 = 20,276 tickets.
//   node web/tools/make-venue.js
//
// What follows the published layout (seating guides, checked Dec 2026):
//   100 Level  sections 101-110, rows 12-37 (rows 1-11 make way for the GA floor)
//   200 Level  sections 201-211, 21 rows
//   300 Level  sections 301-311, 20 rows
//   23 suites; a stage along the straight edge of the floor; a mix position at the back of it
//   400 Level  sections 401-411, 25 rows
//   17,600 seats; 20,000 with the standing floor
// Ours, not published: 12 seats to a suite, which seats are wheelchair and companion spaces (the top
// row of 15 sections), which are held by the production, and every price.
// What does not: seats per row are not published, so the 17,600 are spread
// over the rows by arc length, and the drawing is ours (levels that are
// stacked in the building are drawn as rings, one outside the other).
//
// Seat id = index = the C server's seat number. Ids 0..17599 are seats;
// 17600..19999 are floor tickets (no assigned spot); 20000..20275 are suite seats, 12 to a suite.
//
// File format (compact; the page and the gateway expand it):
//   cx, cy         centre of the bowl
//   tiers[]        {price, name}; a section's `tier` is an index into this
//   sections[]     {id, name, level, tier, ga?, poly:[[x,y]...], lx, ly, rows:[...]}
//   rows[]         {label, first, count, g}   first = id of seat 1
//                  g = [r, a0, da]         arc row: seat i at angle a0 + i*da,
//                                          x = cx - r*cos(a), y = cy + r*sin(a)
//                  g = [x0, y0, dx, dy]    straight row: seat i at (x0 + i*dx, y0 + i*dy)
//   acc[]          ids of accessible seats: wheelchair spaces and the companion seats beside them
//   comp[]         the companion seats among them (sold only together with a wheelchair space)
//   kill[]         seats never sold: sightline kills behind the mix position, a camera position
//   rows[].p       all-in price of a seat in that row (front rows cost more, the back less)
//   rows[].lv      1 = limited view (the last rows of the 100 Level sit under the overhang)
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const SEATS = 17600, GA = 2400, SUITES = 23, SUITE_SEATS = 12;   // 23 suites is published; 12 seats each is our number
const P = 5.6;            // seat pitch along a row
const RP = P * 0.7;       // row pitch (the bowl is steep: rows sit closer than seats)
const AISLE = 9;
const EXTRA = (5 * Math.PI) / 180;   // the bowl wraps a little past a half circle
const LEVELS = [
  { name: '100 Level', base: 100, sections: 10, rows: 26, firstRow: 12, gap: 0 },
  { name: '200 Level', base: 200, sections: 11, rows: 21, firstRow: 1, gap: 12 },
  { name: '300 Level', base: 300, sections: 11, rows: 20, firstRow: 1, gap: 34 },   // the wide gap below it is the suite ring
  { name: '400 Level', base: 400, sections: 11, rows: 25, firstRow: 1, gap: 6 },
];
const TIERS = [
  { price: 275, name: '200 Level, center' },
  { price: 245, name: '100 Level, center' },
  { price: 225, name: 'GA Floor, standing' },
  { price: 195, name: '100 and 200 Level, sides' },
  { price: 145, name: '300 Level' },
  { price: 89, name: '400 Level' },
  { price: 450, name: 'Suite, 12 seats, sold whole' },
];
const tierOf = (level, n) => {
  if (level.base === 100) return n >= 4 && n <= 7 ? 1 : 3;
  if (level.base === 200) return n >= 4 && n <= 8 ? 0 : 3;
  return level.base === 300 ? 4 : 5;
};

// Rows of every level for a given floor radius r0: [{level, k, row, r, a0, da, n}]
function layout(r0) {
  const out = [];
  let r = r0;
  for (const L of LEVELS) {
    r += L.gap;
    L.r0 = r;
    const span = (Math.PI + 2 * EXTRA) / L.sections;
    for (let i = 0; i < L.rows; i++, r += RP) {
      for (let k = 0; k < L.sections; k++) {
        const a0 = -EXTRA + k * span + AISLE / 2 / r, a1 = -EXTRA + (k + 1) * span - AISLE / 2 / r;
        const n = Math.floor(((a1 - a0) * r) / P) + 1, da = P / r;
        out.push({ L, k, i, r, a0: (a0 + a1) / 2 - ((n - 1) / 2) * da, da, n });
      }
    }
    r -= RP;
    L.r1 = r;
  }
  return out;
}
const count = (rows) => rows.reduce((a, x) => a + x.n, 0);

// smallest floor radius that fits 17,600 seats, then take the few extra seats off the top rows
let lo = 60, hi = 600;
while (hi - lo > 0.01) { const mid = (lo + hi) / 2; if (count(layout(mid)) >= SEATS) hi = mid; else lo = mid; }
const R0 = Math.ceil(hi * 10) / 10;
const rows = layout(R0);
let extra = count(rows) - SEATS;
const top = LEVELS[3];
for (let pass = 0; extra > 0 && pass < 6; pass++) {
  for (let back = 0; back < 3 && extra > 0; back++) {
    for (const x of rows) {
      if (extra > 0 && x.L === top && x.i === top.rows - 1 - back && x.n > 8) { x.n--; x.a0 += x.da / 2; extra--; }
    }
  }
}
if (extra !== 0) throw new Error('could not reach ' + SEATS);

const R_OUT = top.r1 + 14;
const CX = Math.ceil(R_OUT + 20), CY = Math.ceil(0.3 * R0 + 40);   // the floor is a half circle, so little is needed above the centre
const r1 = (v) => Math.round(v * 10) / 10, r5 = (v) => Math.round(v * 1e5) / 1e5;
const at = (r, a) => [r1(CX - r * Math.cos(a)), r1(CY + r * Math.sin(a))];

const sections = [], acc = [], comp = [], kill = [];
const five = (v) => Math.round(v / 5) * 5;
let nextId = 0;
for (const L of LEVELS) {
  const span = (Math.PI + 2 * EXTRA) / L.sections;
  for (let k = 0; k < L.sections; k++) {
    const id = String(L.base + k + 1);
    const mine = rows.filter((x) => x.L === L && x.k === k);
    const srows = mine.map((x) => {
      const row = { label: String(L.firstRow + x.i), first: nextId, count: x.n, g: [r1(x.r), r5(x.a0), r5(x.da)] };
      const frac = x.i / (L.rows - 1), lv = L.base === 100 && frac > 0.7;          // price band by how far back the row is
      row.p = five(TIERS[tierOf(L, k + 1)].price * (lv ? 0.75 : frac < 0.34 ? 1.15 : frac < 0.67 ? 1 : 0.9));
      if (lv) row.lv = 1;
      nextId += x.n;
      return row;
    });
    if (['102', '104', '107', '109', '203', '206', '209', '302', '304', '306', '308', '310', '403', '406', '409'].includes(id)) { // wheelchair and companion spaces at the top of these sections, on every level
      const t = srows[srows.length - 1];
      for (let i = 0; i < 4; i++) {
        acc.push(t.first + i, t.first + t.count - 1 - i);
        if (i % 2) comp.push(t.first + i, t.first + t.count - 1 - i);   // wheelchair, companion, wheelchair, companion from each aisle
      }
    }
    if (id === '105') { for (const r of srows.slice(0, 2)) for (let i = 1; i <= 3; i++) kill.push(r.first + r.count - i); }   // behind the mix position
    if (id === '106') { for (const r of srows.slice(0, 2)) for (let i = 0; i < 3; i++) kill.push(r.first + i); }
    if (id === '206') { const r = srows[0], m = Math.floor(r.count / 2) - 2; for (let i = 0; i < 4; i++) kill.push(r.first + m + i);   // camera position
    }
    const b0 = -EXTRA + k * span, b1 = b0 + span, g = AISLE / 2 - 2.5;
    const edge = (r) => Array.from({ length: 9 }, (_, j) => at(r, b0 + g / r + ((span - (2 * g) / r) * j) / 8));
    const [lx, ly] = at((L.r0 + L.r1) / 2, (b0 + b1) / 2);
    sections.push({ id, name: 'Section ' + id, level: L.name, tier: tierOf(L, k + 1), poly: [...edge(L.r0 - 4), ...edge(L.r1 + 4).reverse()], lx, ly, rows: srows });
  }
}
if (nextId !== SEATS) throw new Error('seat ids ' + nextId);

/* ---- stage, standing floor and mix position ----
 * Stage and floor share the half circle inside the first row. The stage runs along its straight
 * edge, with the middle of its front swelling out into the floor; the floor is the rest. The mix
 * position is a notch at the back of the floor, against the middle of the 100 Level. */
const FR = R0 - 9, YC = r1(CY - FR * Math.sin(EXTRA));          // floor radius; the straight edge, level with the ends of the bowl
const HW = Math.sqrt(FR * FR - (YC - CY) ** 2), SW = 0.74 * HW; // half the straight edge; half the stage's width
const front = (t) => YC + 30 + 17 * Math.exp(-((t / 0.24) ** 2)) - 3 * Math.cos(2 * Math.PI * t) - 9 * t ** 8;   // stage front, t = -1 (left end) .. 1 (right end)
const NS = 48, stagePoly = [[r1(CX - SW), YC], [r1(CX + SW), YC]], frontEdge = [];
for (let j = NS; j >= 0; j--) { const t = -1 + (2 * j) / NS; stagePoly.push([r1(CX + SW * t), r1(front(t))]); frontEdge.push([r1(CX + (SW + 6) * t), r1(front(t) + 6)]); }
const sy = stagePoly.map((q) => q[1]);
const stage = { x: r1(CX - SW), y: YC, w: r1(2 * SW), h: r1(Math.max(...sy) - YC), poly: stagePoly, lx: CX, ly: r1(YC + 16) };
const MB = (20 * Math.PI) / 180, MW = FR * 0.15, MY = r1(CY + FR * 0.855);   // mix notch: wide and shallow, 20 degrees each side at the wall, slanting in to a shorter flat front
const mixArc = Array.from({ length: 9 }, (_, j) => at(FR, Math.PI / 2 - MB + (2 * MB * j) / 8));
const mix = { poly: [...mixArc, [r1(CX + MW), MY], [r1(CX - MW), MY]], box: { x: r1(CX - MW * 0.62), y: r1(MY + 2.5), w: r1(MW * 1.24), h: r1(FR * 0.105) } };
const floorPoly = [];
const arc = (a0, a1, n) => { for (let j = 0; j <= n; j++) floorPoly.push(at(FR, a0 + ((a1 - a0) * j) / n)); };
arc(-EXTRA, Math.PI / 2 - MB - 0.02, 26);                              // from the left end of the straight edge, down the left side
floorPoly.push([r1(CX - MW - 3), r1(MY - 3)], [r1(CX + MW + 3), r1(MY - 3)]);   // round the mix notch
arc(Math.PI / 2 + MB + 0.02, Math.PI + EXTRA, 26);                     // up the right side to the right end
floorPoly.push([r1(CX + SW + 6), YC], ...frontEdge, [r1(CX - SW - 6), YC]);   // along the straight edge, round the stage, right to left

const inside = (x, y, p) => { let in_ = false; for (let i = 0, j = p.length - 1; i < p.length; j = i++) if ((p[i][1] > y) !== (p[j][1] > y) && x < ((p[j][0] - p[i][0]) * (y - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) in_ = !in_; return in_; };
const clear = (x, y) => Math.hypot(x - CX, y - CY) < FR - 4 && [[3, 0], [-3, 0], [0, 3], [0, -3]].every(([dx, dy]) => inside(x + dx, y + dy, floorPoly));
let gp = 5.6, grid;
for (;; gp -= 0.02) { // tighten the grid until 2,400 spots fit on the floor; each run of neighbouring spots is one row
  grid = [];
  for (let y = CY - FR + (FR % gp); y < CY + FR; y += gp) {
    let run = null;
    for (let x = CX - Math.floor(FR / gp) * gp; x <= CX + FR; x += gp) {
      if (clear(x, y)) { if (run) run.n++; else grid.push(run = { y, n: 1, x0: x }); } else run = null;
    }
  }
  if (grid.reduce((t, x) => t + x.n, 0) >= GA) break;
}
let over = grid.reduce((t, x) => t + x.n, 0) - GA;
for (let i = grid.length - 1; over > 0; i = i > 0 ? i - 1 : grid.length - 1) { // trim the rows farthest from the stage
  const cut = Math.min(over, Math.max(0, grid[i].n - 2), 2);
  grid[i].n -= cut; grid[i].x0 += (cut * gp) / 2; over -= cut;
}
sections.push({
  id: 'GA', name: 'GA Floor', level: 'Floor', tier: 2, ga: true, poly: floorPoly, lx: CX, ly: r1(CY + FR * 0.42),
  rows: grid.filter((x) => x.n > 0).map((x) => { const row = { label: 'GA', first: nextId, count: x.n, g: [r1(x.x0), r1(x.y), r1(gp), 0], p: TIERS[2].price }; nextId += x.n; return row; }),
});
if (nextId !== SEATS + GA) throw new Error('ticket ids ' + nextId);

/* ---- suites: a ring of 23 boxes between the 200 and 300 Levels, each sold whole ---- */
{
  const ra = LEVELS[1].r1 + 9, rb = LEVELS[2].r0 - 9, rm = (ra + rb) / 2, span = (Math.PI + 2 * EXTRA) / SUITES;
  for (let k = 0; k < SUITES; k++) {
    const b0 = -EXTRA + k * span, b1 = b0 + span, g = 2.2;
    const edge = (r) => Array.from({ length: 5 }, (_, j) => at(r, b0 + g / r + ((span - (2 * g) / r) * j) / 4));
    const [lx, ly] = at(rm, (b0 + b1) / 2), da = (span - 14 / rm) / (SUITE_SEATS - 1);
    sections.push({
      id: 'S' + (k + 1), name: 'Suite ' + (k + 1), level: 'Suite Level', tier: 6, suite: true, poly: [...edge(ra), ...edge(rb).reverse()], lx, ly,
      rows: [{ label: 'Suite', first: nextId, count: SUITE_SEATS, g: [r1(rm), r5(b0 + 7 / rm), r5(da)], p: TIERS[6].price }],
    });
    nextId += SUITE_SEATS;
  }
}
if (nextId !== SEATS + GA + SUITES * SUITE_SEATS) throw new Error('suite ids ' + nextId);
acc.sort((a, b) => a - b); comp.sort((a, b) => a - b); kill.sort((a, b) => a - b);

// outline of the building: the bowl, closed by the screen wall behind the stage
const RS = R_OUT + 10, ye = CY - RS * Math.sin(EXTRA), ax = RS * Math.cos(EXTRA), shell = [];
for (let j = 0; j <= 48; j++) shell.push(at(RS, -EXTRA + ((Math.PI + 2 * EXTRA) * j) / 48));   // left, round the bottom, right
for (let j = 1; j < 24; j++) { const t = (Math.PI * j) / 24; shell.push([r1(CX + ax * Math.cos(t)), r1(ye - (ye - 14) * Math.sin(t))]); } // over the top

const venue = {
  name: 'Sphere', city: 'Las Vegas', w: 2 * CX, h: Math.ceil(CY + R_OUT + 24), cx: CX, cy: CY,
  seatR: r1(P * 0.3), seats: SEATS, total: SEATS + GA + SUITES * SUITE_SEATS,
  stage, mix, shell, tiers: TIERS, sections, acc, comp, kill,
};
const out = path.join(__dirname, '..', 'public', 'venue.json');
fs.writeFileSync(out, JSON.stringify(venue));
const by = {};
for (const s of sections) by[s.level] = (by[s.level] || 0) + s.rows.reduce((a, r) => a + r.count, 0);
const perRow = LEVELS.map((L) => { const m = rows.filter((x) => x.L === L); return `${L.base}: ${Math.min(...m.map((x) => x.n))}-${Math.max(...m.map((x) => x.n))}`; });
console.log(`${nextId} tickets, ${sections.length} sections`, by, 'seats per row', perRow.join(', '),
  `r0=${R0} size=${venue.w}x${venue.h} ${(fs.statSync(out).size / 1024).toFixed(1)} KB`);
