// Live inventory gateway: one long-running C ticket server (the CAS build),
// shared by every visitor. The gateway is the only thing that talks to it.
//
//   browser --HTTP/SSE--> gateway --line protocol over TCP--> server-cas
//
// Every seat state a visitor sees comes from the C server: holds are RESERVE
// (one seat) or GROUP (several, all or nothing), buying is CONFIRM, letting go
// is CANCEL, the map is MAP, and holds run out when the server's own hold
// timer frees them. On top of that the gateway keeps who-holds-what, limits,
// the bot buyers that keep the sale moving (they use the same commands), and
// the box-office rules a seller adds around the inventory: the waiting room,
// the lone-seat rule, companion seats, suites sold whole, production holds,
// and who owns each ticket after a transfer or a resale.
// Visitors can never send a raw command, and RESET is internal.
//
// Endpoints (all under /live/):
//   POST session            -> {token}          anonymous visitor, no personal data
//   GET  state              -> {round, map, counts}
//   GET  stream             -> SSE: snap, diff, round, resale, release
//   GET  me                 -> {held, expired, alone, companions, queue}   (Bearer token)
//   POST hold {seats} | {suite}   -> {ok, held} | {ok:false, reason}
//   POST best {n, tiers?, section?, split?}
//   POST release {seats}
//   POST checkout           -> {tickets, lost}
//   POST tickets {tickets}  -> each ticket's state and its barcode for this 15-second slot
//   POST transfer | cancel | resell {seat, code, price?}
//   POST claim {claim}      -> the other end of a transfer
//   POST buy {seat}         -> a ticket listed for resale
'use strict';
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (n) => Math.floor(Math.random() * n);

/* ---- one TCP connection to the C server; requests are pipelined, replies come back in order ---- */
class Conn {
  constructor(port) {
    this.q = [];
    this.buf = '';
    this.dead = false;
    this.s = net.connect(port, '127.0.0.1');
    this.s.setNoDelay(true);
    this.s.on('data', (d) => {
      this.buf += d;
      let k;
      while ((k = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, k);
        this.buf = this.buf.slice(k + 1);
        const w = this.q.shift();
        if (w) w.resolve(line);
      }
    });
    const fail = () => { this.dead = true; for (const w of this.q.splice(0)) w.reject(new Error('server connection lost')); };
    this.s.on('error', fail);
    this.s.on('close', fail);
  }
  send(line) {
    if (this.dead) return Promise.reject(new Error('server connection lost'));
    return new Promise((resolve, reject) => { this.q.push({ resolve, reject }); this.s.write(line + '\n'); });
  }
  close() { this.s.destroy(); }
}

function createGateway(opts = {}) {
  const env = process.env;
  const BIN = opts.bin || env.TICKET_SERVER_BIN;
  const PORT = Number(opts.serverPort || env.TICKET_SERVER_PORT || 5555);
  const HOLD_MS = Number(opts.holdMs || env.HOLD_MS || 300000);
  const ROUND_MAX_MS = Number(env.ROUND_MAX_MS || 12 * 3600e3);   // a sale that never sells out still restarts
  const SOLDOUT_WAIT_MS = Number(env.SOLDOUT_WAIT_MS || 15000);   // a sold-out show stays on screen this long, counting down, then the next one opens
  const QUEUE_RUSH_MS = Number(env.QUEUE_RUSH_MS || 90e3);   // the waiting room is open for this long after doors
  const QUEUE_RATE = 250;                // people let in from the waiting room each second: the longest wait is 10 s
  const MAX_SEATS = 8;                   // per visitor, held at once
  const MAX_HELD_PER_IP = 400;           // a whole class behind one campus address still fits
  const ORIGINS = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const TRUST_PROXY = env.TRUST_PROXY === '1';
  const SECRET = crypto.randomBytes(32);
  const venue = JSON.parse(fs.readFileSync(opts.venue || env.VENUE_JSON || path.join(__dirname, '..', 'public', 'venue.json'), 'utf8'));
  const N = venue.total;

  // Seat positions from the venue file (see web/tools/make-venue.js), then rows of
  // adjacent seats for "best available" and the bots. Floor (GA) tickets have no
  // assigned spot, so any free one will do.
  const stageX = venue.stage.x + venue.stage.w / 2, stageY = venue.stage.y + venue.stage.h;
  const dist = new Float32Array(N);
  const rows = [];
  let ga = null;                                  // {first, count, tier, section}
  const suites = [], suiteOf = new Int16Array(N).fill(-1);   // suites are sold whole: {id, first, count}
  for (const sec of venue.sections) {
    if (sec.suite) { const r = sec.rows[0]; for (let i = 0; i < r.count; i++) suiteOf[r.first + i] = suites.length; suites.push({ id: sec.id, first: r.first, count: r.count }); continue; }
    if (sec.ga) { const f = sec.rows[0].first; ga = { first: f, count: sec.rows.reduce((a, r) => a + r.count, 0), tier: sec.tier, section: sec.id }; continue; }
    for (const [ri, r] of sec.rows.entries()) {
      for (let i = 0; i < r.count; i++) {
        const g = r.g, a = g[1] + i * g[2];
        const x = g.length === 3 ? venue.cx - g[0] * Math.cos(a) : g[0] + i * g[2];
        const y = g.length === 3 ? venue.cy + g[0] * Math.sin(a) : g[1] + i * g[3];
        dist[r.first + i] = Math.hypot(x - stageX, y - stageY);
      }
      rows.push({ first: r.first, count: r.count, tier: sec.tier, section: sec.id, frac: sec.rows.length > 1 ? ri / (sec.rows.length - 1) : 0 });   // frac: 0 front row, 1 back row
    }
  }
  const seatDist = (id) => dist[id];
  const compSet = new Set(venue.comp || []), killSet = new Set(venue.kill || []);
  const priceOf = new Uint16Array(N);          // all-in price of each seat, for the resale cap
  for (const sec of venue.sections) for (const r of sec.rows) for (let i = 0; i < r.count; i++) priceOf[r.first + i] = r.p || venue.tiers[sec.tier].price;
  const rowOf = new Int32Array(N).fill(-1);
  rows.forEach((r, ri) => { for (let i = 0; i < r.count; i++) rowOf[r.first + i] = ri; });
  const accSet = new Set(venue.acc || []);   // accessible spaces: never handed out by "best available" or taken by bot shoppers

  let proc = null, pool = [], mapConn = null, botConn = null, rr = 0;
  let ready = false, closed = false;
  let round = Math.floor(Date.now() / 1000), roundStart = 0, phase = 'starting';   // starting | onsale | soldout. Show numbers start from the clock, so a restart never reuses one and old tickets read as a past show
  let resetAt = 0;
  let cur = 'F'.repeat(N);
  let counts = { free: N, held: 0, sold: 0, doubleGrants: 0, doubleSales: 0 };
  let inflight = 0, lastActivity = 0, nextBot = 0;
  let prodHolds = [];             // blocks the production is holding back: {ids, section, at}
  let rushAt = 0, watched = false, botDebt = 0;   // when the current rush began; whether anyone is watching; shoppers owed
  let secRate = {};               // section -> share sold before doors this show (1 = sold out)
  const sessions = new Map();     // token -> session
  const holds = new Map();        // seat -> {sess, at, expiresAt}
  const streams = new Set();
  const ipBuckets = new Map();
  let nextCid = 1000;             // 1..999 are the bot buyers

  const counted = (pick) => async (line) => { // RESET waits until none of these is in flight
    if (phase === 'starting') throw new Error('resetting');
    inflight++;
    try { return await pick().send(line); } finally { inflight--; }
  };
  const cmd = counted(() => pool[rr++ % pool.length]);   // visitors: next pooled connection
  const botCmd = counted(() => botConn);                 // bot buyers during the sale

  /* ---- C server lifecycle ---- */
  async function startServer() {
    ready = false; phase = 'starting';
    proc = spawn(BIN, ['-p', String(PORT), '-n', String(N), '-T', String(HOLD_MS)], { stdio: ['ignore', 'inherit', 'inherit'] });
    proc.on('exit', (code) => {
      if (closed) return;
      console.error(`ticket server exited (${code}); restarting`);
      for (const c of [...pool, mapConn, botConn]) if (c) c.close();
      pool = []; ready = false;
      setTimeout(() => startServer().catch((e) => console.error(e)), 1000);
    });
    for (let i = 0; i < 100; i++) {
      await sleep(50);
      const ok = await new Promise((res) => { const s = net.connect(PORT, '127.0.0.1', () => { s.end('QUIT\n'); res(true); }); s.on('error', () => res(false)); });
      if (ok) break;
      if (i === 99) throw new Error('ticket server did not start');
    }
    pool = [new Conn(PORT), new Conn(PORT), new Conn(PORT), new Conn(PORT)];
    mapConn = new Conn(PORT); botConn = new Conn(PORT);
    await newRound(false);
    ready = true;
  }

  /* ---- rounds: a fresh sale, with part of the house already sold ---- */
  async function newRound(reset) {
    phase = 'starting';
    while (inflight > 0) await sleep(10);        // RESET only when nothing is in flight
    if (reset) await botConn.send('RESET');
    holds.clear();
    for (const s of sessions.values()) { if (s.held.size) s.expired.push(...s.held.keys()); s.held.clear(); }
    round++; roundStart = Date.now(); tix.clear(); claims.clear();
    // Bot buyers take part of the house before doors. Each section gets its own story for this
    // show: sold out, nearly gone, selling steadily, or wide open. Better tiers sell out more often.
    // How wanted a section is: the 200s and 300s face the screen best, the back of the 100s sits
    // under the overhang, the 400s are far and steep, and the middle of each level beats its ends.
    const LEVEL = { 1: 0.8, 2: 1, 3: 0.9, 4: 0.62 }, perLevel = {};
    for (const r of rows) { const L = Math.floor(r.section / 100); perLevel[L] = Math.max(perLevel[L] || 0, r.section % 100); }
    const rate = secRate = {};
    for (const r of rows) {
      if (r.section in rate) continue;
      const L = Math.floor(r.section / 100), k = r.section % 100, n = perLevel[L];
      const centre = 1 - Math.abs(k - (n + 1) / 2) / ((n - 1) / 2);            // 1 in the middle, 0 at the ends
      const want = 0.2 + 0.8 * (LEVEL[L] || 0.7) * (0.5 + 0.5 * centre) + (Math.random() - 0.5) * 0.24;
      rate[r.section] = want >= 0.85 ? (Math.random() < 0.7 ? 1 : 0.92 + Math.random() * 0.06) : Math.max(0.15, want);
    }
    const jobs = [];
    let bot = 1;
    const sell = (ids) => jobs.push(buyAs((l) => botConn.send(l), 1 + (bot++ % 999), ids));
    for (const r of rows) {
      // inside a section the front rows go first; the last rows of the 100s (under the overhang) go last
      const sr = rate[r.section], under = r.section < 200 && r.frac > 0.7 ? 0.2 : 0;
      const want = sr >= 1 ? 1 : Math.min(0.98, Math.max(0.05, sr + (0.5 - r.frac) * 0.4 - under));
      let i = 0;
      while (i < r.count) {
        let run = want >= 1 ? 8 : 1 + rnd(6);
        if (r.count - i - run === 1) run++;                        // never leave the last seat of a row on its own
        let sellIt = want >= 1 || Math.random() < want;
        if (!sellIt && run === 1) { if (i + 2 <= r.count) run = 2; else sellIt = true; }   // an unsold gap is at least two seats
        if (sellIt) {
          const ids = [];
          for (let k = i; k < Math.min(r.count, i + run); k++) if (want >= 1 || !accSet.has(r.first + k) || Math.random() < 0.35) ids.push(r.first + k);
          if (ids.length) sell(ids);
        }
        i += run;
      }
    }
    if (ga) { // most of the floor is gone before doors
      const gone = ga.count * (0.7 + Math.random() * 0.25);
      for (let i = 0; i < gone; i += 8) sell(Array.from({ length: Math.min(8, ga.count - i) }, (_, k) => ga.first + i + k));
    }
    // Kills are sold to the house and stay sold. Production holds are real holds by the house
    // (client 997): some are cancelled two and three and a half minutes in, and the server's own
    // hold timer frees the rest, so they come back on sale while people are watching.
    for (const id of killSet) jobs.push(buyAs((l) => botConn.send(l), 998, [id]));
    for (const q of suites) if (Math.random() < 0.35) sell(suiteIds(q));   // about a third of the suites are gone before doors
    await Promise.all(jobs);
    prodHolds = [];
    const m0 = (await mapConn.send('MAP')).slice(7);
    for (const r of rows) {
      if (prodHolds.length >= 14 || r.frac > 0.2 || rate[r.section] >= 1 || Math.random() > 0.35) continue;
      const mid = r.first + Math.floor(r.count / 2) - 3, ids = [];
      for (let id = mid; id < mid + 6 && id < r.first + r.count; id++) if (m0[id] === 'F' && !accSet.has(id) && !killSet.has(id)) ids.push(id);
      if (ids.length >= 4 && (await botConn.send(`GROUP 997 ${ids.join(' ')}`)).startsWith('OK')) prodHolds.push({ ids, section: r.section, at: Date.now() + (prodHolds.length % 2 ? 120e3 : 210e3) });
    }
    cur = (await mapConn.send('MAP')).slice(7);
    await refreshCounts();
    phase = 'onsale'; resetAt = 0;
    nextBot = Date.now() + 2000; rushAt = Date.now(); botDebt = 0;
    broadcast('snap', snapshot());
  }
  async function buyAs(send, cid, ids) { // RESERVE or GROUP, then CONFIRM each: the same commands a visitor's purchase uses
    const r = ids.length === 1 ? await send(`RESERVE ${ids[0]} ${cid}`) : await send(`GROUP ${cid} ${ids.join(' ')}`);
    if (!r.startsWith('OK')) return false;
    await Promise.all(ids.map((id) => send(`CONFIRM ${id} ${cid}`)));
    return true;
  }
  async function refreshCounts() {
    const s = await mapConn.send('STATUS');
    const g = (k) => Number((s.match(new RegExp(k + '=(\\d+)')) || [])[1] || 0);
    counts = { free: g('free'), held: g('held'), sold: g('sold'), doubleGrants: g('double_grants'), doubleSales: g('double_sales') };
  }
  const snapshot = () => ({ round, phase, map: cur, counts, resetAt, now: Date.now(), holdMs: HOLD_MS, resale: resaleList() });

  /* ---- the poller: MAP is the single source of truth for what everyone sees ---- */
  let ticking = false, tickN = 0;
  async function tick() {
    if (ticking || !ready || phase === 'starting') return;
    ticking = true;
    try {
      const sentAt = Date.now();
      const m = (await mapConn.send('MAP')).slice(7);
      if (m.length === N && m !== cur) {
        const d = [];
        for (let i = 0; i < N; i++) {
          if (m[i] === cur[i]) continue;
          d.push(i + m[i]);
          const h = holds.get(i);
          if (h && m[i] === 'F' && h.at < sentAt) {   // the server's hold timer freed it
            holds.delete(i); h.sess.held.delete(i); h.sess.expired.push(i);
          }
        }
        cur = m;
        broadcast('diff', { round, d: d.join(',') });
      }
      if (++tickN % 5 === 0) await refreshCounts();
      const now = Date.now();
      const watching = streams.size > 0 || now - lastActivity < 10 * 60e3;
      for (const h of prodHolds) { // production release
        if (h.done || now < h.at || phase !== 'onsale') continue;
        h.done = true;
        Promise.all(h.ids.map((id) => botCmd(`CANCEL ${id} 997`))).then((rs) => { const n = rs.filter((r) => r.startsWith('OK')).length; if (n) broadcast('release', { section: h.section, n }); }).catch(() => {});
      }
      if (phase === 'onsale' && cur.indexOf('F') < 0 && cur.indexOf('H') < 0) {
        phase = 'soldout'; resetAt = now + SOLDOUT_WAIT_MS;   // every ticket is sold: count down, then open the next show
        await refreshCounts();
        broadcast('round', snapshotLite());
      } else if (phase === 'soldout' ? now >= resetAt : (now - roundStart > ROUND_MAX_MS && holds.size === 0 && !watching)) {
        await newRound(true);
      } else if (phase === 'onsale' && now >= nextBot) {
        // An on-sale rush: about a dozen shoppers a second when doors open (or when the first
        // visitor shows up), easing over a few minutes to a steady two or three a second.
        const active = streams.size > 0 || now - lastActivity < 15 * 60e3;
        if (active && !watched) rushAt = now;
        watched = active;
        if (active) {
          const age = (now - rushAt) / 1000, perSec = 2.5 + 10 * Math.exp(-age / 90);
          botDebt = Math.min(10, botDebt + perSec * 0.4 * (0.5 + Math.random()));
          const taken = new Set();                         // so shoppers in the same instant do not all reach for one block
          while (botDebt >= 1) { botDebt--; botShop(taken, age < 240).catch(() => {}); }
          if (Math.random() < 0.02) { // now and then a bot buys a ticket someone listed, if it has been up for 20 seconds
            for (const [seat, t] of tix) if (t.state === 'listed' && now - (t.listedAt || 0) > 20000) { t.code = freshCode(seat); t.state = 'valid'; t.price = undefined; broadcast('resale', { round, resale: resaleList() }); break; }
          }
        }
      }
    } catch (e) { /* the exit handler restarts the server */ } finally { ticking = false; }
  }
  const snapshotLite = () => ({ round, phase, counts, resetAt, now: Date.now() });
  const suiteIds = (q) => Array.from({ length: q.count }, (_, k) => q.first + k);
  const suiteFree = (q) => { for (let k = 0; k < q.count; k++) if (cur[q.first + k] !== 'F') return false; return true; };
  // One bot shopper: hold seats, think at checkout, then buy, or change their mind and let go.
  // Same commands a visitor uses, so everyone watching sees the seats go on hold, sell or come back.
  async function botShop(taken, rush) {
    let n = [1, 2, 2, 2, 3, 4, 4, 6][rnd(8)];
    const r = round;
    let pick = null;
    const openSuites = suites.filter((q) => suiteFree(q) && !taken.has(q.first));
    if (openSuites.length && Math.random() < 0.002) pick = suiteIds(openSuites[rnd(openSuites.length)]);   // now and then a party takes a whole suite
    else if (ga && Math.random() < 0.12) pick = pickBlock(n, null, ga.section, 1, taken);
    else {
      const open = Object.keys(secRate).filter((k) => secRate[k] < 1);   // busier sections draw more shoppers
      let x = Math.random() * open.reduce((t, k) => t + secRate[k], 0), sec = null;
      for (const k of open) { x -= secRate[k]; if (x <= 0) { sec = k; break; } }
      pick = (sec && pickBlock(n, null, sec, 6, taken)) || pickBlock(n, null, null, 40, taken);
      while (!pick && n > 1) pick = pickBlock(--n, null, null, 40, taken);   // no block that size left: settle for fewer together
    }
    if (!pick) { // the very last tickets, wherever they are (accessible spaces are released to everyone at the end)
      for (let id = 0; id < N; id++) if (cur[id] === 'F' && !taken.has(id) && suiteOf[id] < 0) { pick = [id]; break; }
      if (!pick && openSuites.length) pick = suiteIds(openSuites[0]);
    }
    if (!pick) return;
    for (const id of pick) taken.add(id);
    const cid = 1 + rnd(999);
    const got = pick.length === 1 ? await botCmd(`RESERVE ${pick[0]} ${cid}`) : await botCmd(`GROUP ${cid} ${pick.join(' ')}`);
    if (!got.startsWith('OK')) return;
    await sleep(rush ? 1500 + rnd(6000) : 2500 + rnd(12000));   // in the rush people check out fast
    if (round !== r || phase === 'starting') return;
    const verb = Math.random() < 0.82 ? 'CONFIRM' : 'CANCEL';
    await Promise.all(pick.map((id) => botCmd(`${verb} ${id} ${cid}`)));
  }
  // The lone-seat rule. Taking `taken` (a Set of seat ids, this buyer's whole order) must not leave a
  // single free seat stranded beside it, with a taken seat or the aisle on its other side, when the
  // same number of seats could have been taken from that stretch without stranding one. A stretch
  // exactly one seat longer than the order has no such choice, so it is allowed. Returns the seats
  // that would be left alone. Accessible spaces and the floor are outside the rule.
  function loneSeats(taken) {
    const out = [];
    for (const id of taken) {
      const ri = rowOf[id];
      if (ri < 0) continue;
      const lo = rows[ri].first, hi = lo + rows[ri].count - 1;
      const open = (x) => x >= lo && x <= hi && cur[x] === 'F' && !accSet.has(x) && !taken.has(x);
      const wasOpen = (x) => x >= lo && x <= hi && !accSet.has(x) && (cur[x] === 'F' || taken.has(x));
      for (const nb of [id - 1, id + 1]) {
        if (!open(nb) || open(nb + (nb - id)) || out.includes(nb)) continue;
        let a = nb, b = nb, n = 0;
        while (wasOpen(a - 1)) a--;
        while (wasOpen(b + 1)) b++;
        for (let x = a; x <= b; x++) if (taken.has(x)) n++;
        if (b - a + 1 - n !== 1) out.push(nb);
      }
    }
    return out;
  }
  // A companion seat is sold only with a wheelchair space of its own group (the accessible seats
  // that touch it). Returns the companion seats in `taken` that have none.
  function loneCompanions(taken) {
    const out = [];
    for (const id of taken) {
      if (!compSet.has(id)) continue;
      let ok = false;
      for (const step of [-1, 1]) for (let x = id + step; accSet.has(x) && rowOf[x] === rowOf[id]; x += step) if (!compSet.has(x) && taken.has(x)) ok = true;
      if (!ok) out.push(id);
    }
    return out;
  }
  // Best block of n neighbours that MAP says are free. `spread` > 1 picks at random among the best few.
  function pickBlock(n, tiers, section, spread = 1, skip = null) {
    if (ga && (section === ga.section || (!section && tiers && tiers.length === 1 && tiers[0] === ga.tier))) {
      const ids = [];                              // the floor: any n free tickets
      for (let id = ga.first; id < ga.first + ga.count && ids.length < n; id++) if (cur[id] === 'F' && !(skip && skip.has(id))) ids.push(id);
      return ids.length === n ? ids : null;
    }
    const cands = [];
    for (const r of rows) {
      if (tiers && !tiers.includes(r.tier)) continue;
      if (section && r.section !== section) continue;
      for (let i = 0; i + n <= r.count; i++) {
        let ok = true, d = 0;
        for (let k = 0; k < n; k++) {
          const id = r.first + i + k;
          if (cur[id] !== 'F' || accSet.has(id) || (skip && skip.has(id))) { ok = false; i += k; break; }   // (kills are sold, so never free)
          d += seatDist(id);
        }
        if (!ok) continue;
        const s0 = r.first + i, lo = r.first, hi = r.first + r.count - 1;
        const open = (x) => x >= lo && x <= hi && cur[x] === 'F' && !accSet.has(x) && !(skip && skip.has(x));
        const L1 = open(s0 - 1), R1 = open(s0 + n);
        let strand = (L1 && !open(s0 - 2)) || (R1 && !open(s0 + n + 1));
        if (strand) { // unless this stretch is exactly one seat longer than the block: then one is left whatever we do
          let a = s0, b = s0 + n - 1;
          while (open(a - 1)) a--;
          while (open(b + 1)) b++;
          if (b - a + 1 - n === 1) strand = false;
        }
        cands.push({ first: s0, score: d / n - (L1 && R1 ? 0 : 3), strand });
      }
    }
    if (!cands.length) return null;
    const tidy = cands.filter((c) => !c.strand), pool = tidy.length ? tidy : cands;   // strand a seat only when nothing else is left
    pool.sort((a, b) => a.score - b.score);
    const c = pool[rnd(Math.min(spread, pool.length))];
    return Array.from({ length: n }, (_, k) => c.first + k);
  }

  /* ---- SSE ---- */
  function broadcast(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of streams) res.write(msg);
  }

  /* ---- limits ---- */
  let shapeLogs = 4;
  function ipOf(req) {
    if (TRUST_PROXY) {
      const real = String(req.headers['x-real-ip'] || '').trim();
      const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (shapeLogs > 0) { // header shape only (no addresses), to confirm how the host's proxy reports clients
        shapeLogs--;
        console.log(`proxy headers: x-forwarded-for entries=${xff.length} x-real-ip=${!real ? 'none' : real === xff[0] ? 'first' : real === xff[xff.length - 1] ? 'last' : 'other'} test-address: real=${real === '203.0.113.9'} xff=${xff.map((x) => (x === '203.0.113.9' ? 'T' : '.')).join('')}`);
      }
      if (real) return real;                        // set by the host's proxy
      if (xff.length) return xff[xff.length - 1];   // the entry the nearest proxy added
    }
    return req.socket.remoteAddress || '?';
  }
  function allow(map, key, perMin, burst) { // token bucket
    const now = Date.now();
    let b = map.get(key);
    if (!b) { b = { t: burst, at: now }; map.set(key, b); }
    b.t = Math.min(burst, b.t + ((now - b.at) / 60000) * perMin); b.at = now;
    if (b.t < 1) return false;
    b.t -= 1; return true;
  }
  const sessBuckets = new Map();
  // The waiting room. Whoever arrives while the doors rush is on gets a random place in a line of
  // (simulated) buyers, and the line is let in at QUEUE_RATE a second: 4 to 10 seconds. Until
  // then they can watch the sale but not hold or buy. After the rush, visitors walk straight in.
  function seen() { // a visitor is here: if the house was empty, doors open again with a new rush
    const now = Date.now();
    if (!watched && phase === 'onsale') { rushAt = now; watched = true; }
    lastActivity = now;
  }
  function queueOf(s) {
    const now = Date.now();
    if (!s.q || s.q.round !== round || s.q.rush !== rushAt) {
      const inRush = phase === 'onsale' && now - rushAt < QUEUE_RUSH_MS;
      s.q = { round, rush: rushAt, at: now, ahead: inRush ? 1000 + rnd(1500) : 0 };
    }
    const ahead = Math.max(0, s.q.ahead - Math.floor(((now - s.q.at) / 1000) * QUEUE_RATE));
    return { ahead, of: s.q.ahead, etaMs: Math.ceil((ahead / QUEUE_RATE) * 1000) };
  }
  const heldByIp = (ip) => { let n = 0; for (const h of holds.values()) if (h.sess.ip === ip) n++; return n; };

  /* ---- HTTP ---- */
  function send(res, status, body) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(body));
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let b = '';
      let over = false;
      req.on('data', (d) => { if (over) return; b += d; if (b.length > 8192) { over = true; b = ''; reject(new Error('too large')); } });   // keep draining so the reply gets through
      req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { reject(new Error('bad json')); } });
      req.on('error', reject);
    });
  }
  const seatList = (v) => {
    if (!Array.isArray(v) || v.length < 1 || v.length > MAX_SEATS) return null;
    const out = [...new Set(v)];
    if (out.length !== v.length || !out.every((s) => Number.isInteger(s) && s >= 0 && s < N)) return null;
    return out;
  };
  const mine = (s) => ({
    held: [...s.held].map(([seat, expiresAt]) => ({ seat, expiresAt })),
    expired: s.expired.splice(0), round, now: Date.now(),
    alone: loneSeats(new Set(s.held.keys())), companions: loneCompanions(new Set(s.held.keys())), queue: queueOf(s),
  });
  // Tickets issued this show. Whoever presents a ticket's current code owns it; a transfer or a
  // resale gives the seat a new code, so the old one stops working. The seat stays SOLD on the C
  // server throughout: the ticket changes hands, the seat does not go back on sale.
  const tix = new Map();          // seat -> {code, state: 'valid' | 'offered' | 'listed', claim, price}
  const claims = new Map();       // transfer code -> seat
  const resaleList = () => { const out = []; for (const [seat, t] of tix) if (t.state === 'listed') out.push([seat, t.price]); return out; };
  const code = (seat, cid) => codeFrom(`${round}:${seat}:${cid}`);
  const freshCode = (seat) => codeFrom(`${round}:${seat}:${crypto.randomBytes(8).toString('hex')}`);
  const codeFrom = (text) => {
    const h = crypto.createHmac('sha256', SECRET).update(text).digest();
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let out = '';
    for (let i = 0; i < 10; i++) out += A[h[i] % 32] + (i === 4 ? '-' : '');
    return out;
  };

  async function holdSeats(s, seats) { // RESERVE one seat, GROUP several (all or nothing)
    const r = seats.length === 1 ? await cmd(`RESERVE ${seats[0]} ${s.cid}`) : await cmd(`GROUP ${s.cid} ${seats.join(' ')}`);
    if (!r.startsWith('OK')) return false;
    const at = Date.now();
    for (const seat of seats) { s.held.set(seat, at + HOLD_MS); holds.set(seat, { sess: s, at, expiresAt: at + HOLD_MS }); }
    return true;
  }

  async function handle(req, res) {
    const u = new URL(req.url, 'http://x');
    if (!u.pathname.startsWith('/live/')) return false;
    const route = u.pathname.slice(6);
    const origin = req.headers.origin;
    if (origin && ORIGINS.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return true; }
    const ip = ipOf(req);
    try {
      if (route === 'health') { send(res, ready ? 200 : 503, { ok: ready }); return true; }
      if (!allow(ipBuckets, ip, 600, 300)) { send(res, 429, { ok: false, reason: 'slow_down' }); return true; }
      if (route === 'stream' && req.method === 'GET') {
        if (streams.size >= 3000) { send(res, 503, { ok: false, reason: 'busy' }); return true; }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write(`retry: 2000\nevent: snap\ndata: ${JSON.stringify(snapshot())}\n\n`);
        streams.add(res); seen();
        req.on('close', () => streams.delete(res));
        return true;
      }
      if (route === 'state' && req.method === 'GET') { seen(); send(res, 200, snapshot()); return true; }
      if (!ready || phase === 'starting') { send(res, 503, { ok: false, reason: 'starting' }); return true; }

      if (route === 'session' && req.method === 'POST') {
        if (!allow(ipBuckets, 'new:' + ip, 4, 240)) { send(res, 429, { ok: false, reason: 'slow_down' }); return true; }
        if (sessions.size > 50000) gc(true);
        const token = crypto.randomBytes(18).toString('base64url');
        if (nextCid >= (1 << 28) - 1) nextCid = 1000;
        sessions.set(token, { cid: nextCid++, ip, held: new Map(), expired: [], last: Date.now() });
        send(res, 200, { ok: true, token, holdMs: HOLD_MS, maxSeats: MAX_SEATS, round });
        return true;
      }

      const TICKET_ROUTES = ['tickets', 'transfer', 'cancel', 'claim', 'resell', 'buy'];
      if (!['me', 'hold', 'best', 'release', 'checkout', ...TICKET_ROUTES].includes(route)) { send(res, 404, { ok: false }); return true; }
      const auth = String(req.headers.authorization || '');
      const s = auth.startsWith('Bearer ') ? sessions.get(auth.slice(7)) : null;
      if (!s) { send(res, 200, { ok: false, reason: 'session' }); return true; }   // unknown or forgotten visitor: the page asks for a new session
      seen(); s.last = lastActivity;

      if (route === 'me' && req.method === 'GET') { send(res, 200, { ok: true, ...mine(s) }); return true; }
      if (req.method !== 'POST') { send(res, 405, { ok: false }); return true; }
      if (!allow(sessBuckets, s.cid, 60, 40)) { send(res, 429, { ok: false, reason: 'slow_down' }); return true; }
      const body = await readBody(req);
      if (['hold', 'best', 'buy'].includes(route) && queueOf(s).ahead > 0) { send(res, 200, { ok: false, reason: 'queue', ...mine(s) }); return true; }   // still in the waiting room

      if (TICKET_ROUTES.includes(route)) {
        const no = (reason, extra) => { send(res, 200, { ok: false, reason, ...extra }); return true; };
        if (route === 'tickets') { // what each of this visitor's tickets is now, with the barcode value for this 15-second slot
          const list = Array.isArray(body.tickets) ? body.tickets.slice(0, 60) : [], slot = Math.floor(Date.now() / 15000);
          send(res, 200, { ok: true, round, nextIn: 15000 - (Date.now() % 15000), tickets: list.map((q) => {
            if (!q || !Number.isInteger(q.seat) || q.round !== round) return { seat: q && q.seat, state: 'past' };
            const t = tix.get(q.seat);
            if (!t || t.code !== String(q.code)) return { seat: q.seat, state: 'gone' };
            return { seat: q.seat, state: t.state, claim: t.claim, price: t.price, rot: codeFrom(`${t.code}:${slot}`) };
          }) });
          return true;
        }
        if (route === 'claim') { // the other end of a transfer
          const key = String(body.claim || '').toUpperCase().replace(/[^A-Z0-9]/g, ''), seat = claims.get(key), t = seat === undefined ? null : tix.get(seat);
          if (!t || t.state !== 'offered') return no('no_ticket');
          claims.delete(key); t.code = freshCode(seat); t.state = 'valid'; t.claim = undefined;
          send(res, 200, { ok: true, ticket: { seat, code: t.code, round } });
          return true;
        }
        if (route === 'buy') { // a ticket someone listed for resale
          const t = Number.isInteger(body.seat) ? tix.get(body.seat) : null;
          if (!t || t.state !== 'listed') return no('taken');
          const price = t.price;
          t.code = freshCode(body.seat); t.state = 'valid'; t.price = undefined;
          broadcast('resale', { round, resale: resaleList() });
          send(res, 200, { ok: true, ticket: { seat: body.seat, code: t.code, round }, price });
          return true;
        }
        const t = Number.isInteger(body.seat) ? tix.get(body.seat) : null;
        if (!t || t.code !== String(body.code)) return no('no_ticket');
        if (route === 'cancel') { // take back an offer or a listing
          if (t.claim) claims.delete(t.claim);
          const was = t.state; t.state = 'valid'; t.claim = undefined; t.price = undefined;
          if (was === 'listed') broadcast('resale', { round, resale: resaleList() });
          send(res, 200, { ok: true });
          return true;
        }
        if (t.state !== 'valid') return no('busy');
        if (route === 'transfer') {
          const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', rb = crypto.randomBytes(8);
          t.claim = Array.from(rb, (b) => A[b % 32]).join(''); t.state = 'offered'; claims.set(t.claim, body.seat);
          send(res, 200, { ok: true, claim: t.claim });
          return true;
        }
        const cap = Math.round(priceOf[body.seat] * 1.1);   // resell: no more than 10% over the seat's list price
        if (!Number.isInteger(body.price) || body.price < 1 || body.price > cap) return no('cap', { cap });
        t.state = 'listed'; t.price = body.price; t.listedAt = Date.now();
        broadcast('resale', { round, resale: resaleList() });
        send(res, 200, { ok: true, cap });
        return true;
      }
      if (route === 'hold' || route === 'best') {
        if (route === 'hold' && typeof body.suite === 'string') { // the whole suite or nothing, and nothing else in the same order
          const q = suites.find((x) => x.id === body.suite);
          if (!q) { send(res, 400, { ok: false, reason: 'bad_request' }); return true; }
          if (s.held.size) { send(res, 200, { ok: false, reason: 'suite_only', ...mine(s) }); return true; }
          const ok = await holdSeats(s, suiteIds(q));
          send(res, 200, { ok, reason: ok ? undefined : 'taken', seats: ok ? suiteIds(q) : [], ...mine(s) });
          return true;
        }
        const n = route === 'hold' ? (Array.isArray(body.seats) ? body.seats.length : 0) : body.n;
        if (!Number.isInteger(n) || n < 1 || n > MAX_SEATS) { send(res, 400, { ok: false, reason: 'bad_request' }); return true; }
        if ([...s.held.keys()].some((x) => suiteOf[x] >= 0)) { send(res, 200, { ok: false, reason: 'suite_only', ...mine(s) }); return true; }
        if (s.held.size + n > MAX_SEATS) { send(res, 200, { ok: false, reason: 'limit', max: MAX_SEATS, ...mine(s) }); return true; }
        if (heldByIp(ip) + n > MAX_HELD_PER_IP) { send(res, 429, { ok: false, reason: 'slow_down' }); return true; }
        if (route === 'hold') {
          const seats = seatList(body.seats);
          if (!seats || seats.some((x) => s.held.has(x) || suiteOf[x] >= 0)) { send(res, 400, { ok: false, reason: 'bad_request' }); return true; }
          const ok = await holdSeats(s, seats);
          send(res, 200, { ok, reason: ok ? undefined : 'taken', seats, ...mine(s) });
          return true;
        }
        const tiersOk = Array.isArray(body.tiers) && body.tiers.length > 0 && body.tiers.length <= venue.tiers.length && body.tiers.every((t) => Number.isInteger(t) && t >= 0 && t < venue.tiers.length);
        if (body.tiers !== undefined && body.tiers !== null && !tiersOk) { send(res, 400, { ok: false, reason: 'bad_request' }); return true; }
        const tiers = tiersOk ? body.tiers : null;
        const section = body.section === undefined || body.section === null ? null : body.section;
        if (section !== null && !venue.sections.some((x) => x.id === section)) { send(res, 400, { ok: false, reason: 'bad_request' }); return true; }
        const tried = new Set();
        if (body.split === true && n > 1) { // the party agreed to sit apart: the fewest, largest blocks, kept in one section when it can be
          const got = [], used = new Set();
          let sec = section, left = n;
          while (left > 0) {
            let blk = null;
            for (let size = Math.min(left, n - 1); size >= 1 && !blk; size--) blk = pickBlock(size, tiers, sec, 1, used) || (sec !== section ? pickBlock(size, tiers, section, 1, used) : null);
            if (!blk) break;
            blk.forEach((x) => { got.push(x); used.add(x); });
            left -= blk.length;
            if (sec === null && !(ga && blk[0] >= ga.first)) sec = rows[rowOf[blk[0]]].section;
          }
          if (left === 0 && await holdSeats(s, got)) { send(res, 200, { ok: true, seats: got, split: true, ...mine(s) }); return true; }
          send(res, 200, { ok: false, reason: 'none', ...mine(s) });
          return true;
        }
        for (let attempt = 0; attempt < 6; attempt++) { // someone may take the block first: try the next best
          const seats = pickBlock(n, tiers, section, 1, tried);
          if (!seats) break;
          if (await holdSeats(s, seats)) { send(res, 200, { ok: true, seats, ...mine(s) }); return true; }
          seats.forEach((x) => tried.add(x));
        }
        send(res, 200, { ok: false, reason: 'none', ...mine(s) });
        return true;
      }
      if (route === 'release') {
        const first = seatList(body.seats);
        if (!first) { send(res, 400, { ok: false, reason: 'bad_request' }); return true; }
        const seats = new Set(first);                       // letting go of one suite seat lets go of the suite
        for (const x of first) if (suiteOf[x] >= 0) suiteIds(suites[suiteOf[x]]).forEach((y) => seats.add(y));
        for (const seat of seats) {
          if (!s.held.has(seat)) continue;
          holds.delete(seat); s.held.delete(seat);
          await cmd(`CANCEL ${seat} ${s.cid}`);
        }
        send(res, 200, { ok: true, ...mine(s) });
        return true;
      }
      if (route === 'checkout') {
        const alone = loneSeats(new Set(s.held.keys()));
        if (alone.length) { send(res, 200, { ok: false, reason: 'alone', ...mine(s) }); return true; }
        if (loneCompanions(new Set(s.held.keys())).length) { send(res, 200, { ok: false, reason: 'companion', ...mine(s) }); return true; }
        const tickets = [], lost = [];
        for (const seat of [...s.held.keys()]) {
          const r = await cmd(`CONFIRM ${seat} ${s.cid}`);
          holds.delete(seat); s.held.delete(seat);
          if (r.startsWith('OK SOLD')) { const c = code(seat, s.cid); tix.set(seat, { code: c, state: 'valid' }); tickets.push({ seat, code: c, round }); }
          else lost.push(seat);                    // the hold timer got there first
        }
        send(res, 200, { ok: true, tickets, lost, ...mine(s) });
        return true;
      }
      send(res, 404, { ok: false });
    } catch (e) {
      if (!res.headersSent) send(res, /large/.test(e.message) ? 413 : /json/.test(e.message) ? 400 : 503, { ok: false, reason: /large|json/.test(e.message) ? 'bad_request' : 'unavailable' });
    }
    return true;
  }

  function gc(hard) { // forget idle visitors with nothing held
    const cut = Date.now() - (hard ? 10 * 60e3 : 3 * 3600e3);
    for (const [t, s] of sessions) if (s.held.size === 0 && s.last < cut) { sessions.delete(t); sessBuckets.delete(s.cid); }
    if (ipBuckets.size > 20000) ipBuckets.clear();
  }

  const timers = [setInterval(tick, 400), setInterval(() => gc(false), 10 * 60e3),
    setInterval(() => { for (const res of streams) res.write(': hb\n\n'); }, 15000)];
  const started = startServer();
  started.catch((e) => console.error('gateway:', e.message));
  return {
    handle, started,
    close() { closed = true; timers.forEach(clearInterval); for (const r of streams) r.end(); if (proc) proc.kill('SIGKILL'); },
  };
}

module.exports = { createGateway };
