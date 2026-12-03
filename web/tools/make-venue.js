#!/usr/bin/env node
// Generates web/public/venue.json: Harborlight Arena, exactly 5,000 seats.
//   node web/tools/make-venue.js
//
// End-stage arena: stage at the top, floor blocks in front of it, a lower
// bowl (100s) and an upper bowl (200s) in a horseshoe around the floor.
// Seat id = index = the C server's seat number (0..4999).
//
// File format (compact; the page and the gateway expand it):
//   w, h           drawing size in map units
//   stage, mix     rectangles {x, y, w, h}
//   tiers[]        {price, name}; a section's `tier` is an index into this
//   sections[]     {id, name, level, tier, poly:[[x,y]...], lx, ly,
//                   rows:[{label, first, count}]}   first = id of seat 1
//   xy[]           x0, y0, x1, y1, ... in tenths of a map unit
//   acc[]          ids of accessible seats
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const TOTAL = 5000;
const P = 7.4;      // seat pitch along a row
const RP = 8.0;     // row pitch
const AISLE = 15;
const CX = 500;
const CY = 318;     // centre of the horseshoe's curved end
const TIERS = [
  { price: 189, name: 'Floor front' },
  { price: 149, name: 'Floor' },
  { price: 119, name: 'Lower bowl, side' },
  { price: 89, name: 'Lower bowl, end' },
  { price: 59, name: 'Upper bowl, side' },
  { price: 39, name: 'Upper bowl, end' },
];
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'.split(''); // no I or O, as on real tickets

const sections = [];
const xy = [];
const acc = [];
let nextId = 0;

function addSection(sec, rows) { // rows: [{label, seats:[[x,y]...]}]
  sec.rows = rows.map((r) => {
    const first = nextId;
    for (const [x, y] of r.seats) { xy.push(Math.round(x * 10), Math.round(y * 10)); nextId++; }
    return { label: r.label, first, count: r.seats.length };
  });
  sections.push(sec);
  return sec;
}
const pad = (pts) => pts.map(([x, y]) => [Math.round(x * 10) / 10, Math.round(y * 10) / 10]);

/* ---- floor: rectangular blocks, rows numbered from the stage ---- */
function floorBlock(id, x0, y0, cols, nrows, tier) {
  const rows = [];
  for (let r = 0; r < nrows; r++) {
    const seats = [];
    for (let c = 0; c < cols; c++) seats.push([x0 + c * P, y0 + r * RP]);
    rows.push({ label: String(r + 1), seats });
  }
  const w = (cols - 1) * P, h = (nrows - 1) * RP, m = 6;
  addSection({
    id, name: 'Floor ' + id, level: 'Floor', tier,
    poly: pad([[x0 - m, y0 - m], [x0 + w + m, y0 - m], [x0 + w + m, y0 + h + m], [x0 - m, y0 + h + m]]),
    lx: x0 + w / 2, ly: y0 + h / 2,
  }, rows);
}
const FCOLS = 13, FW = (FCOLS - 1) * P, FGAP = 20;
const fx = [CX - FW / 2 - FGAP - FW, CX - FW / 2, CX + FW / 2 + FGAP];
const FY1 = 150, FR1 = 9, FY2 = FY1 + (FR1 - 1) * RP + 24, FR2 = 9, FY3 = FY2 + (FR2 - 1) * RP + 24, FR3 = 6;
['A', 'B', 'C'].forEach((id, i) => floorBlock(id, fx[i], FY1, FCOLS, FR1, 0));
['D', 'E', 'F'].forEach((id, i) => floorBlock(id, fx[i], FY2, FCOLS, FR2, 1));
floorBlock('G', fx[0], FY3, FCOLS, FR3, 1);
floorBlock('H', fx[2], FY3, FCOLS, FR3, 1);
const mix = { x: CX - 34, y: FY3 + 6, w: 68, h: 30 };

/* ---- bowls: straight side sections, then wedges around the curved end ---- */
// Side section: rows step outward in x, seats run along y.
function sideSection(id, level, tier, side, r0, nrows, yTop, nseats) {
  const rows = [];
  for (let r = 0; r < nrows; r++) {
    const x = CX + side * (r0 + r * RP);
    const seats = [];
    for (let s = 0; s < nseats; s++) seats.push([x, yTop + s * P]);
    rows.push({ label: LETTERS[r], seats });
  }
  const xa = CX + side * (r0 - 6), xb = CX + side * (r0 + (nrows - 1) * RP + 6);
  const ya = yTop - 6, yb = yTop + (nseats - 1) * P + 6;
  addSection({
    id, name: 'Section ' + id, level, tier,
    poly: pad([[xa, ya], [xb, ya], [xb, yb], [xa, yb]]),
    lx: (xa + xb) / 2, ly: (ya + yb) / 2,
  }, rows);
}
// Wedge k of K on the curved end. phi runs 0 (left) .. PI (right) through the bottom.
const at = (r, phi) => [CX - r * Math.cos(phi), CY + r * Math.sin(phi)];
function wedge(id, level, tier, k, K, r0, nrows) {
  const rows = [];
  for (let i = 0; i < nrows; i++) {
    const r = r0 + i * RP;
    const a0 = (k * Math.PI) / K + AISLE / 2 / r, a1 = ((k + 1) * Math.PI) / K - AISLE / 2 / r;
    const n = Math.floor(((a1 - a0) * r) / P) + 1;
    const mid = (a0 + a1) / 2, step = P / r;
    const seats = [];
    for (let s = 0; s < n; s++) seats.push(at(r, mid + (s - (n - 1) / 2) * step));
    rows.push({ label: LETTERS[i], seats });
  }
  const ri = r0 - 6, ro = r0 + (nrows - 1) * RP + 6;
  const b0 = (k * Math.PI) / K, b1 = ((k + 1) * Math.PI) / K;
  const edge = (r, g) => { const out = []; for (let j = 0; j <= 8; j++) out.push(at(r, b0 + g / r + ((b1 - b0 - (2 * g) / r) * j) / 8)); return out; };
  const g = AISLE / 2 - 4;
  const [lx, ly] = at((ri + ro) / 2, (b0 + b1) / 2);
  addSection({ id, name: 'Section ' + id, level, tier, poly: pad([...edge(ri, g), ...edge(ro, g).reverse()]), lx, ly }, rows);
}

function bowl(base, level, r0, nrows, sideSeats, sideCount, K, tierSide, tierEnd, endFrom, endTo) {
  const len = (sideSeats - 1) * P;
  const yEnd = CY - AISLE / 2;                       // side sections stop where the curve starts
  const tops = [];
  for (let i = 0; i < sideCount; i++) tops.unshift(yEnd - len - i * (len + AISLE));
  let n = base + 1;
  tops.forEach((y) => sideSection(String(n++), level, tierSide, -1, r0, nrows, y, sideSeats));   // left, from the stage
  for (let k = 0; k < K; k++) wedge(String(n++), level, k >= endFrom && k <= endTo ? tierEnd : tierSide, k, K, r0, nrows);
  [...tops].reverse().forEach((y) => sideSection(String(n++), level, tierSide, 1, r0, nrows, y, sideSeats)); // right, back to the stage
}
const LOWER_R0 = 196, LOWER_ROWS = 13;
const UPPER_R0 = LOWER_R0 + (LOWER_ROWS - 1) * RP + 30, UPPER_ROWS = 12;
bowl(100, 'Lower bowl', LOWER_R0, LOWER_ROWS, 12, 2, 6, 2, 3, 1, 4);
bowl(200, 'Upper bowl', UPPER_R0, UPPER_ROWS, 13, 2, 8, 4, 5, 2, 5);

/* ---- trim to exactly TOTAL: shorten the top rows of upper-bowl sections ---- */
let total = nextId;
if (total < TOTAL) throw new Error(`only ${total} seats; raise a parameter`);
if (total > TOTAL) {
  // Rebuild ids without the trimmed seats: drop from the right-hand end of the
  // highest rows of the upper end sections, one seat per section per pass.
  const drop = new Set();
  const upper = sections.filter((s) => s.level === 'Upper bowl');
  for (let depth = 0; total - drop.size > TOTAL && depth < 4; depth++) {
    for (let take = 0; take < 3 && total - drop.size > TOTAL; take++) {
      for (const s of upper) {
        if (total - drop.size <= TOTAL) break;
        const row = s.rows[s.rows.length - 1 - depth];
        const id = row.first + row.count - 1 - take;
        if (take < row.count - 4) drop.add(id);
      }
    }
  }
  if (total - drop.size !== TOTAL) throw new Error(`cannot trim ${total} to ${TOTAL}`);
  const nxy = [];
  let id = 0;
  for (const s of sections) for (const row of s.rows) {
    const first = id;
    for (let i = 0; i < row.count; i++) {
      const old = row.first + i;
      if (drop.has(old)) continue;
      nxy.push(xy[old * 2], xy[old * 2 + 1]); id++;
    }
    row.first = first; row.count = id - first;
  }
  xy.length = 0; xy.push(...nxy); total = id;
}

/* ---- accessible seats: both ends of the top row in lower-bowl sections and floor G/H ---- */
for (const s of sections) {
  if (s.level !== 'Lower bowl' && s.id !== 'G' && s.id !== 'H') continue;
  const row = s.rows[s.rows.length - 1];
  acc.push(row.first, row.first + 1, row.first + row.count - 2, row.first + row.count - 1);
}
acc.sort((a, b) => a - b);

const R_OUT = UPPER_R0 + (UPPER_ROWS - 1) * RP + 26;
const venue = {
  name: 'Harborlight Arena', w: 1000, h: Math.ceil(CY + R_OUT + 14),
  stage: { x: CX - 120, y: 52, w: 240, h: 66 }, mix,
  bowl: { cx: CX, cy: CY, r: R_OUT, top: 30 },
  tiers: TIERS, sections, xy, acc,
};
const out = path.join(__dirname, '..', 'public', 'venue.json');
fs.writeFileSync(out, JSON.stringify(venue));
const by = {};
for (const s of sections) by[s.level] = (by[s.level] || 0) + s.rows.reduce((a, r) => a + r.count, 0);
console.log(`${total} seats, ${sections.length} sections`, by, `${(fs.statSync(out).size / 1024).toFixed(1)} KB`, `h=${venue.h}`);
