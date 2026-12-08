import { SeatMap } from './seatmap.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const num = (x) => Number(x || 0).toLocaleString('en-US', { maximumFractionDigits: 1 });
const LIVE = ((window.RACETIX && window.RACETIX.live) || '') + '/live/';
const EVENT = { artist: 'ILLENIUM', tour: 'ODYSSEY at Sphere', when: '2026 residency', where: 'Sphere, Las Vegas' };
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode: keep going without it */ } },
};

let venue, map, rushMap;
let token = store.get('gf-token', null);
let tickets = store.get('gf-tickets-sphere', []);
const mine = new Map();           // seat -> expiresAt (server clock)
const pending = new Set();
let alone = [], loneComp = [];    // seats this order would leave on their own; companion seats with no wheelchair space (from the server)
let skew = 0, round = 0, phase = 'starting', resetAt = 0, online = false, maxSeats = 8;
let qty = 2, tiersOn = null, accOn = false;
const five = (v) => Math.round(v / 5) * 5;
const demand = (si) => { // prices move with demand: a section costs more as it sells through
  if (!map) return 1;
  const sold = 1 - map.avail[si] / map.total[si];
  return sold >= 0.9 ? 1.25 : sold >= 0.75 ? 1.1 : 1;
};
const fees = (p) => { const face = Math.max(1, Math.round((p - 4) / 1.15)); return { face, fee: p - face }; };   // all-in price = face value + 15% service fee + $4 facility fee
let locked = store.get('gf-locked', {});     // seat -> the price it had when you put it on hold
const priceFor = (id) => (locked[id] !== undefined ? locked[id] : map.info(id).price);
const seatNote = (i) => (i.ga ? 'No assigned spot' : i.suite ? 'Suite, sold whole' : i.comp ? 'Companion seat' : i.acc ? 'Wheelchair space' : i.lv ? 'Limited view' : venue.tiers[i.tier].name);

/* ---------- small UI helpers ---------- */
function toast(msg) {
  const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg;
  $('#toasts').append(t);
  const ms = Math.min(8000, Math.max(3000, msg.length * 65));
  setTimeout(() => t.classList.add('out'), ms); setTimeout(() => t.remove(), ms + 400);
}
const say = (msg) => { $('#live').textContent = ''; setTimeout(() => { $('#live').textContent = msg; }, 30); };
const busy = (btn, on) => { btn.classList.toggle('busy', on); btn.disabled = on; };
const shortSeat = (i) => (i.ga ? 'GA Floor · Standing' : i.suite ? `${i.sectionName} · Seat ${i.num}` : `Sec ${i.section} · Row ${i.row} · Seat ${i.num}`);
const longSeat = (i) => (i.ga ? `GA Floor ticket, standing, $${i.price}` : i.suite ? `${i.sectionName}, seat ${i.num}, $${i.price}` : `${i.sectionName}, row ${i.row}, seat ${i.num}, $${i.price}`);
const plural = (n, one, many) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/* ---------- waiting room ---------- */
let queue = { ahead: 0, of: 0, until: 0 }, queuePoll = 0, queueTick = 0;
function setQueue(q) { // from the server: how many are ahead of you, and how long that is
  const was = queue.ahead > 0;
  queue = { ahead: q.ahead, of: Math.max(q.of || 0, q.ahead), until: Date.now() + (q.etaMs || 0), eta: q.etaMs || 0 };
  const box = $('#waitroom');
  box.hidden = queue.ahead <= 0;
  banner();
  clearInterval(queueTick); clearTimeout(queuePoll);
  if (queue.ahead > 0) {
    const paint = () => {
      const left = Math.max(0, queue.until - Date.now()), ahead = queue.eta ? Math.round((queue.ahead * left) / queue.eta) : 0;
      $('#wr-ahead').textContent = num(ahead);
      $('#wr-fill').style.width = (queue.of ? 100 * (1 - ahead / queue.of) : 100) + '%';
      $('#wr-eta').textContent = `About ${Math.max(1, Math.ceil(left / 1000))} s. Seats are selling while you wait.`;
    };
    paint(); queueTick = setInterval(paint, 250);
    queuePoll = setTimeout(refreshMe, Math.min(2000, (q.etaMs || 0) + 150));   // the server decides when you are in
  } else if (was) { toast('You are in. Good luck.'); say('You are out of the waiting room. You can pick seats now.'); }
}

/* ---------- live API ---------- */
async function newSession() {
  const r = await fetch(LIVE + 'session', { method: 'POST' });
  const j = await r.json();
  if (!j.token) throw new Error(j.reason || 'session');
  token = j.token; maxSeats = j.maxSeats || 8; store.set('gf-token', token);
}
async function live(route, body) {
  const go = () => fetch(LIVE + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    if (!token) await newSession();
    let j = await (await go()).json();
    if (j.reason === 'session') { await newSession(); mine.clear(); j = await (await go()).json(); }
    if (j && j.queue) setQueue(j.queue);
    return j;
  } catch { return { ok: false, reason: 'unavailable' }; }
}
function fail(j) {
  toast({
    slow_down: 'Slow down a little, then try again.',
    starting: 'A new show is going on sale. One moment.',
    limit: `${j.max || maxSeats} tickets max per order.`,
    queue: `You are in the waiting room: ${num(queue.ahead)} ahead of you.`,
    suite_only: 'A suite is its own order. Check out or release it first.',
  }[j.reason] || 'Could not reach the box office. Try again.');
}
function applyMine(j) {
  if (!Array.isArray(j.held)) return;
  mine.clear(); for (const h of j.held) mine.set(h.seat, h.expiresAt);
  alone = Array.isArray(j.alone) ? j.alone : []; loneComp = Array.isArray(j.companions) ? j.companions : [];
  const keep = {}; for (const id of mine.keys()) keep[id] = locked[id] !== undefined ? locked[id] : map.info(id).price;   // a held seat keeps the price it had
  locked = keep; store.set('gf-locked', locked);
  if (j.now) skew = j.now - Date.now();
  if (j.expired && j.expired.length) toast(j.expired.length === 1 ? 'Your hold ran out. That seat is back on sale.' : `Your hold ran out. ${j.expired.length} seats are back on sale.`);
  map.mine = new Set(mine.keys()); map.draw(); renderCart();
}
const refreshMe = async () => applyMine(await live('me'));   // also how a new visitor gets a session, and a place in the waiting room

/* ---------- live seat states ---------- */
function setOnline(on) { if (online !== on) { online = on; banner(); } }
function banner() {
  const b = $('#banner');
  const left = Math.max(0, Math.ceil((resetAt - (Date.now() + skew)) / 1000));
  let msg = '';
  if (!online) msg = 'The box office is offline right now. You can still look around.';
  else if (phase === 'soldout') msg = resetAt ? `Sold out. Every ticket for this show is gone. A new show goes on sale in 0:${String(Math.min(59, left)).padStart(2, '0')}.` : 'Sold out. Every ticket for this show is gone.';
  else if (phase === 'starting') msg = 'A new show is going on sale…';
  else if (queue.ahead > 0) msg = `You are in the waiting room: ${num(queue.ahead)} people ahead of you. You can look around while you wait.`;
  b.hidden = !msg; b.textContent = msg; b.classList.toggle('warn', !online);
  if (map) liveBar();
}
function onSnap(d) {
  const newRound = round && d.round !== round;
  round = d.round; phase = d.phase; resetAt = d.resetAt || 0;
  if (d.now) skew = d.now - Date.now();
  if (d.resale) { map.resale = new Map(d.resale); $('#lg-resale').hidden = !map.resale.size; }
  if (d.map) { map.setStates(d.map); $('#map-skel').hidden = true; listSoon(); }
  setOnline(true); banner();
  if (newRound) { toast('A new show is on sale.'); refreshMe(); }
}
function onDiff(d) {
  if (d.round !== round || !d.d) return;
  let lost = false;
  const held = [], sold = [], freed = [];          // what other buyers just did
  for (const part of d.d.split(',')) {
    const id = parseInt(part, 10), ch = part[part.length - 1], was = map.state[id];
    map.setState(id, ch);
    if (mine.has(id)) { if (ch === 'F') lost = true; continue; }
    if (map.pending.has(id)) continue;
    if (ch === 'F') freed.push(id); else if (ch === 'S') sold.push(id); else if (was === 0) held.push(id);
  }
  map.recount(); map.pulse(held.concat(freed, sold.filter((id) => !map.gaSeat[id]))); map.draw(); listSoon();
  liveNote(sold.length ? [sold, 'sold in'] : held.length ? [held, 'on hold in'] : freed.length ? [freed, 'back on sale in'] : null);
  if (lost) refreshMe();
}
/* the small "live" line on the map: tickets left, and the last thing another buyer did */
let noteTimer = 0;
function liveBar() {
  const bar = $('#livebar');
  bar.hidden = !online || phase !== 'onsale' || !map;
  if (bar.hidden) return;
  let left = 0; for (const n of map.avail) left += n;
  $('#live-left').textContent = num(left) + ' left';
  const carts = Math.max(0, (map.heldNow || 0) - mine.size);
  $('#live-carts').textContent = carts ? `${num(carts)} in carts` : '';
}
function liveNote(what) {
  liveBar();
  if (!what) return;
  const [ids, verb] = what, si = map.secOf[ids[0]], sec = venue.sections[si];
  const n = ids.filter((id) => map.secOf[id] === si).length;
  $('#live-note').textContent = `${n} ${verb} ${sec.ga ? 'the floor' : sec.suite ? sec.name : sec.id}`;
  clearTimeout(noteTimer); noteTimer = setTimeout(() => { $('#live-note').textContent = ''; }, 5000);
}
function connect() {
  let errors = 0, poll = null;
  const es = new EventSource(LIVE + 'stream');
  es.addEventListener('snap', (e) => { errors = 0; onSnap(JSON.parse(e.data)); });
  es.addEventListener('diff', (e) => onDiff(JSON.parse(e.data)));
  es.addEventListener('round', (e) => onSnap(JSON.parse(e.data)));
  es.addEventListener('resale', (e) => { const d = JSON.parse(e.data); if (d.round === round) { map.resale = new Map(d.resale); $('#lg-resale').hidden = !map.resale.size; map.draw(); } });
  es.addEventListener('release', (e) => { const d = JSON.parse(e.data); toast(`Production release: ${d.n} more seats in Sec ${d.section}`); });
  es.onerror = () => {
    if (++errors < 3 || poll) return;
    es.close();                                   // no stream through this network: poll instead
    const once = async () => {
      try { const r = await fetch(LIVE + 'state'); if (!r.ok) throw 0; onSnap(await r.json()); } catch { setOnline(false); }
    };
    once(); poll = setInterval(once, 2500);
    setTimeout(() => { clearInterval(poll); connect(); }, 60000);
  };
}

/* ---------- holding and buying ---------- */
async function onSuite(si) { // a suite is sold whole: one tap holds every seat in it, another lets it go
  const sec = venue.sections[si], r = sec.rows[0];
  if (mine.has(r.first)) { applyMine(await live('release', { seats: [r.first] })); toast(`${sec.name} released`); return; }
  if (!online || phase !== 'onsale') { toast(online && phase === 'soldout' ? 'This show is sold out.' : 'The box office is not selling right now.'); return; }
  if (!map.avail[si]) { toast(`${sec.name} is taken.`); return; }
  const j = await live('hold', { suite: sec.id });
  if (j.ok) { applyMine(j); toast(`${sec.name} held: ${r.count} seats, $${num(r.count * map.info(r.first).price)}`); }
  else if (j.reason === 'taken') toast(`Just missed it. ${sec.name} is taken.`);
  else fail(j);
}
let resaleArm = { id: -1, at: 0 };
async function buyResale(id) { // a ticket another buyer listed: first tap shows the price, the second buys it
  const info = map.info(id), price = map.resale.get(id);
  if (resaleArm.id !== id || Date.now() - resaleArm.at > 7000) { resaleArm = { id, at: Date.now() }; toast(`Resale ticket · ${shortSeat(info)} · $${price}. Tap it again to buy.`); return; }
  resaleArm = { id: -1, at: 0 };
  const j = await live('buy', { seat: id });
  if (!j.ok) { toast('Someone else just bought that resale ticket.'); return; }
  const t = { ...info, price: j.price, code: j.ticket.code, round: j.ticket.round, at: Date.now(), state: 'valid' };
  tickets = [t, ...tickets].slice(0, 60); saveTickets(); renderTickets();
  toast(`Bought: ${shortSeat(info)} · $${j.price}. It is in My tickets.`);
}
async function onSeat(id, how) {
  const info = map.info(id);
  if (map.resale.has(id) && !mine.has(id)) return buyResale(id);
  if (mine.has(id)) {
    mine.delete(id); map.mine = new Set(mine.keys()); map.draw(); renderCart();
    applyMine(await live('release', { seats: [id] }));
    say(`${longSeat(info)} released`);
    return;
  }
  if (!online || phase !== 'onsale') { banner(); toast(!online ? 'The box office is offline right now.' : phase === 'soldout' ? 'This show is sold out.' : 'Sales are paused for a moment.'); return; }
  if (map.state[id] !== 0) { if (how !== 'mouse') toast('That seat is taken.'); say(`${longSeat(info)}, taken`); return; }
  if (pending.has(id)) return;
  if ([...mine.keys()].some((x) => map.info(x).suite)) { toast('A suite is its own order. Check out or release it first.'); return; }
  if (mine.size + pending.size >= maxSeats) { toast(`${maxSeats} tickets max per order.`); return; }
  pending.add(id); map.pending = pending; map.draw();
  const j = await live('hold', { seats: [id] });
  pending.delete(id);
  if (j.ok) {
    applyMine(j);
    if (how !== 'mouse') toast(`${shortSeat(info)} · $${priceFor(id)} held${info.comp ? ' · companion seat' : info.acc ? ' · wheelchair space' : info.lv ? ' · limited view' : ''}`);
    say(`${longSeat(info)}, held for you`);
  } else if (j.reason === 'taken') { map.setState(id, 'H'); applyMine(j); map.draw(); toast('Just missed it. Someone else got that seat.'); }
  else { map.draw(); fail(j); }
}
async function bestAccessible(section, btn) { // nearest-priced run of free wheelchair spaces side by side
  const runs = [];
  for (const r of map.rows) {
    const sec = venue.sections[r.sec];
    if (r.ga || (section && sec.id !== section) || (tiersOn && !tiersOn.has(sec.tier))) continue;
    let run = [];
    for (let i = 0; i <= r.count; i++) {
      const id = r.first + i;
      if (i < r.count && map.acc[id] && map.state[id] === 0 && !mine.has(id)) run.push(id);
      else {
        if (qty === 1) { const w = run.find((x) => !map.comp[x]); if (w !== undefined) runs.push({ ids: [w], tier: sec.tier }); }
        else if (run.length >= qty) runs.push({ ids: run.slice(0, qty), tier: sec.tier });
        run = [];
      }
    }
  }
  if (!runs.length) { toast(qty > 4 ? 'Accessible spaces come in groups of up to 4. Try fewer tickets.' : `No ${plural(qty, 'accessible space', 'accessible spaces together')} left at these prices.`); return; }
  runs.sort((a, b) => a.tier - b.tier);
  const pick = runs[0].ids;
  if (mine.size + pick.length > maxSeats) { toast(`${maxSeats} tickets max per order.`); return; }
  busy(btn, true);
  const j = await live('hold', { seats: pick });
  busy(btn, false);
  if (j.ok) {
    applyMine(j);
    const i = map.info(pick[0]);
    showMap(); map.zoomToSeats(pick); toast(`${plural(pick.length, 'accessible space', 'accessible spaces')} held: Sec ${i.section}, Row ${i.row}`);
  } else if (j.reason === 'taken') { applyMine(j); toast('Just missed them. Try again.'); } else fail(j);
}
function splitWhere(ids) { // "Sec 208, rows 4, 13 and 14": each section once, its rows in order
  const by = new Map();
  for (const id of ids) { const q = map.info(id); if (!by.has(q.section)) by.set(q.section, new Set()); by.get(q.section).add(Number(q.row)); }
  return [...by].map(([sec, rows]) => { const r = [...rows].sort((x, y) => x - y); return `Sec ${sec}, ${r.length === 1 ? 'row ' + r[0] : 'rows ' + r.slice(0, -1).join(', ') + ' and ' + r[r.length - 1]}`; }).join('; ');
}
let splitArm = null, splitTimer = 0;     // {sec, until}: which "best available" button is offering to split the party
const splitOn = (sec) => !!splitArm && splitArm.sec === (sec || '') && Date.now() < splitArm.until;
function paintSplit() { $('#best').textContent = splitOn('') ? 'Sit apart?' : 'Best available'; if (!$('#listbox').hidden) renderList(); }
async function best(section, btn = $('#best')) {
  const split = splitOn(section);
  if (splitArm) { clearTimeout(splitTimer); splitArm = null; paintSplit(); }
  if (tiersOn && tiersOn.size === 1 && venue.tiers[[...tiersOn][0]].name.startsWith('Suite') && !section) { toast('Suites are sold whole. Tap a gold box on the map, or use the List.'); return; }
  if (!online || phase !== 'onsale') { toast(online && phase === 'soldout' ? 'This show is sold out.' : 'The box office is not selling right now.'); return; }
  if (accOn && section !== 'GA') return bestAccessible(section, btn);
  busy(btn, true);
  const j = await live('best', { n: qty, tiers: tiersOn ? [...tiersOn] : undefined, section, split: split || undefined });
  busy(btn, false);
  if (j.ok) {
    applyMine(j);
    const i = map.info(j.seats[0]);
    if (i.ga) toast(`${plural(j.seats.length, 'GA Floor ticket', 'GA Floor tickets')} held`);
    else { showMap(); map.zoomToSeats(j.seats); toast(j.split ? `${j.seats.length} seats held, not all together: ${splitWhere(j.seats)}` : `${plural(j.seats.length, 'seat', 'seats')} held: Sec ${i.section}, Row ${i.row}`); }
  } else if (j.reason === 'none' && qty > 1 && section !== 'GA' && !split) { // never split a party without asking
    splitArm = { sec: section || '', until: Date.now() + 7000 }; paintSplit();
    splitTimer = setTimeout(() => { splitArm = null; paintSplit(); }, 7000);
    toast(`No ${qty} seats together there. Tap "Sit apart?" to split your party, or try fewer.`);
  } else if (j.reason === 'none') toast(section === 'GA' ? 'The floor is sold out.' : qty > 1 ? `Not even apart: fewer than ${qty} seats are left there.` : 'Nothing left there. Try another price.');   // (the list already leaves accessible spaces out of its counts)
  else fail(j);
}
async function releaseAll() {
  const ids = [...mine.keys()];
  if (!ids.length) return;
  mine.clear(); map.mine = new Set(); map.draw(); renderCart();
  const once = new Set(), send = ids.filter((id) => { const i = map.info(id); if (!i.suite) return true; if (once.has(i.section)) return false; once.add(i.section); return true; });   // one seat stands for its whole suite
  applyMine(await live('release', { seats: send }));
  toast(`${plural(ids.length, 'ticket', 'tickets')} released`);
}
async function checkout() {
  const btn = $('#checkout'); busy(btn, true);
  const j = await live('checkout', {});
  busy(btn, false);
  if (!j.ok && j.reason === 'alone') { // the lone-seat rule: show which seat, and where
    applyMine(j);
    if (alone.length) { showMap(); map.zoomToSeats(alone); map.pulse(alone); }
    toast(alone.length === 1 ? `That would leave ${shortSeat(map.info(alone[0]))} on its own. Add it, or move over by one.` : `That would leave ${alone.length} single seats on their own. Add them, or move over by one.`);
    return;
  }
  if (!j.ok && j.reason === 'companion') { applyMine(j); toast('A companion seat is sold with the wheelchair space beside it.'); return; }
  if (!j.ok) return fail(j);
  const got = (j.tickets || []).map((t) => ({ ...map.info(t.seat), price: priceFor(t.seat), code: t.code, round: t.round, at: Date.now(), state: 'valid' }));
  applyMine(j);
  if (!got.length) { toast('Your hold ran out before checkout. Those seats are back on sale.'); return; }
  tickets = [...got, ...tickets].slice(0, 60); saveTickets(); renderTickets();
  $('#done-sub').textContent = `${plural(got.length, 'demo ticket', 'demo tickets')} · ${EVENT.artist} · ${EVENT.tour}` + (j.lost && j.lost.length ? `. ${j.lost.length} seat${j.lost.length > 1 ? 's' : ''} ran out before you finished.` : '');
  $('#done-tickets').innerHTML = got.map(ticketCard).join('');
  $('#cart').classList.remove('open');
  $('#done').showModal();
}

/* ---------- cart ---------- */
function renderCart() {
  const ids = [...mine.keys()].sort((a, b) => a - b), has = ids.length > 0;
  $('#cart-empty').hidden = has; $('#cart-full').hidden = !has;
  document.body.classList.toggle('has-cart', has);
  map.focusY = has && window.innerWidth < 900 ? 0.3 : 0.5;   // on a phone the cart sheet covers the lower part of the map
  if (!has) { $('#cart').classList.remove('open'); return; }
  let total = 0;
  for (const id of ids) total += priceFor(id);
  const suiteLines = new Set();
  $('#cart-list').innerHTML = ids.map((id) => {
    const i = map.info(id), pr = priceFor(id);
    if (i.suite) { // the whole suite on one line
      if (suiteLines.has(i.section)) return '';
      suiteLines.add(i.section);
      const mineHere = ids.filter((x) => map.secOf[x] === map.secOf[id]);
      return `<li><div class="where"><b>${esc(i.sectionName)}</b><small>${mineHere.length} seats · sold whole</small></div>
      <span class="price">$${num(mineHere.reduce((t, x) => t + priceFor(x), 0))}</span><button class="rm" data-rm="${id}" aria-label="Remove ${esc(i.sectionName)}">✕</button></li>`;
    }
    return `<li><div class="where"><b>${esc(shortSeat(i))}</b><small>${esc(seatNote(i))}</small></div>
      <span class="price">$${pr}</span><button class="rm" data-rm="${id}" aria-label="Remove ${esc(longSeat(i))}">✕</button></li>`;
  }).join('');
  $('#cart-count').textContent = plural(ids.length, 'ticket', 'tickets');
  const w = $('#cart-warn');
  w.hidden = !alone.length && !loneComp.length;
  if (loneComp.length && !alone.length) w.textContent = 'A companion seat is sold with the wheelchair space beside it. Add that space, or remove the companion seat.';
  if (alone.length) w.textContent = `This leaves ${alone.map((id) => { const i = map.info(id); return `Row ${i.row} seat ${i.num}`; }).join(', ')} on ${alone.length === 1 ? 'its' : 'their'} own. Add ${alone.length === 1 ? 'it' : 'them'}, or move over by one, before you check out.`;
  $('#cart-total').textContent = $('#cart-total-top').textContent = '$' + num(total);
  let face = 0; for (const id of ids) face += fees(priceFor(id)).face;
  $('#cart-face').textContent = '$' + num(face); $('#cart-fees').textContent = '$' + num(total - face);
  tickTimer();
}
let askedAtZero = 0;
function tickTimer() {
  if (phase === 'soldout') banner();
  if (!mine.size) return;
  const left = Math.min(...mine.values()) - (Date.now() + skew), s = Math.max(0, Math.ceil(left / 1000));
  const el = $('#cart-timer');
  el.textContent = `Held for ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  el.classList.toggle('low', s <= 60);
  if (left < -1200 && Date.now() - askedAtZero > 3000) { askedAtZero = Date.now(); refreshMe(); }   // the server's timer decides; ask it
}

/* ---------- tickets ---------- */
// Several tabs may be open. The saved list is shared, so before saving, take in tickets another tab
// added and drop ones cleared since; and when another tab saves, follow it. No tab can overwrite
// the list with a stale copy.
function adoptTickets() {
  const stored = store.get('gf-tickets-sphere', []), cleared = store.get('gf-cleared', 0);
  const key = (t) => `${t.round}:${t.id}`, have = new Set(tickets.map(key));
  tickets = tickets.filter((t) => (t.at || 0) > cleared);
  for (const t of stored) if (!have.has(key(t)) && (t.at || 0) > cleared) tickets.push(t);
  tickets.sort((x, y) => (y.at || 0) - (x.at || 0));
  tickets = tickets.slice(0, 60);
}
function saveTickets() { adoptTickets(); store.set('gf-tickets-sphere', tickets); }
window.addEventListener('storage', (e) => {
  if (e.key !== 'gf-tickets-sphere' && e.key !== 'gf-cleared') return;
  const before = tickets.length;
  adoptTickets();                                   // merge, never replace: a tab with an older copy must not cost a ticket
  if (store.get('gf-tickets-sphere', []).length < tickets.length) store.set('gf-tickets-sphere', tickets);
  if (tickets.length !== before && $('#tickets')) renderTickets();
});
function bars(code) { // decorative stripes derived from the code
  let x = 0; const stops = [];
  for (const ch of code.replace('-', '')) { const w = 2 + (ch.charCodeAt(0) % 4), gap = 1 + (ch.charCodeAt(0) % 3); stops.push(`var(--ink) ${x}% ${x + w}%`, `transparent ${x + w}% ${x + w + gap}%`); x += w + gap; }
  return `linear-gradient(90deg, ${stops.join(', ')}, transparent ${x}%)`;
}
const resalePrice = (t) => Math.min(t.price, Math.round((t.base || t.price) * 1.1));   // what you paid, but never more than 10% over the list price
const STATE = { offered: 'Transfer waiting', listed: 'Listed for resale', gone: 'No longer yours', past: 'Past show' };
function ticketActions(t) {
  if (t.state === 'past' || t.state === 'gone') return `<div class="tk-row"><span class="tk-state">${t.state === 'gone' ? (t.was === 'listed' ? 'Resold' : t.was === 'offered' ? 'Transferred' : STATE.gone) : STATE.past}</span></div>`;
  if (t.state === 'offered') return `<div class="tk-row"><span class="tk-state">Transfer code <code>${esc(t.claim || '')}</code></span><button class="btn sm" data-act="copy" data-seat="${t.id}">Copy link</button><button class="btn sm" data-act="cancel" data-seat="${t.id}">Cancel</button></div>`;
  if (t.state === 'listed') return `<div class="tk-row"><span class="tk-state">Listed for resale at $${t.ask}</span><button class="btn sm" data-act="cancel" data-seat="${t.id}">Take it back</button></div>`;
  if (t.state === 'valid') return `<div class="tk-row"><button class="btn sm" data-act="transfer" data-seat="${t.id}">Transfer</button><button class="btn sm" data-act="resell" data-seat="${t.id}">Resell for $${resalePrice(t)}</button></div>`;
  return '';
}
const ticketCard = (t) => `<article class="ticket${t.state === 'past' || t.state === 'gone' ? ' void' : ''}" aria-label="Demo ticket: ${esc(t.ga ? 'GA Floor, standing' : t.suite ? `${t.sectionName}, seat ${t.num}` : `${t.sectionName}, row ${t.row}, seat ${t.num}`)}">
  <div class="main"><b>${EVENT.artist}</b><small>${EVENT.tour}</small><small>${EVENT.where} · demo ticket</small>
    <div class="seatline">${t.ga ? '<div>Floor<strong>GA</strong></div><div>Spot<strong>Standing</strong></div>' : t.suite ? `<div>Suite<strong>${esc(String(t.section).slice(1))}</strong></div><div>Seat<strong>${t.num}</strong></div>` : `<div>Sec<strong>${esc(t.section)}</strong></div><div>Row<strong>${esc(t.row)}</strong></div><div>Seat<strong>${t.num}</strong></div>`}<div>Price<strong>$${t.price}</strong></div></div></div>
  <div class="stub"><div class="bars" aria-hidden="true" style="background:${bars(t.rot || t.code)}"></div><code>${esc(t.rot || t.code)}</code>${t.rot ? '<small>new every 15 s</small>' : ''}</div>${ticketActions(t)}</article>`;
function renderTickets() {
  $('#tickets').innerHTML = tickets.length ? tickets.map(ticketCard).join('')
    : '<div class="empty"><b>No tickets yet</b>Pick seats on the event page and they will show up here.</div>';
  const c = $('#tix-count'); c.hidden = !tickets.length; c.textContent = tickets.length;
  $('#clear-tickets').hidden = !tickets.length; armClear(false);
}
// Ask the box office what each ticket is now: still yours, waiting on a transfer, listed, gone, or from a past show.
// The reply carries the barcode value for this 15-second slot, so a screenshot goes stale.
let syncTimer = 0;
async function syncTickets() {
  clearTimeout(syncTimer);
  if ($('#view-tickets').hidden || !tickets.length) return;
  const j = await live('tickets', { tickets: tickets.map((t) => ({ seat: t.id, code: t.code, round: t.round })) });
  if (j.ok) {
    j.tickets.forEach((q, k) => { const t = tickets[k]; if (!t || t.id !== q.seat) return; if (q.state === 'gone' && t.state !== 'gone') t.was = t.state; t.state = q.state; t.rot = q.rot; t.claim = q.claim; t.ask = q.price; });
    saveTickets(); renderTickets();
  }
  syncTimer = setTimeout(syncTickets, j.ok ? Math.min(15000, (j.nextIn || 15000) + 300) : 15000);
}
async function ticketAct(act, seat) {
  const t = tickets.find((x) => x.id === seat && x.state !== 'gone' && x.state !== 'past');
  if (!t) return;
  const link = () => `${location.origin}${location.pathname}#/claim/${t.claim}`;
  if (act === 'copy') { try { await navigator.clipboard.writeText(link()); toast('Transfer link copied. Whoever opens it gets the ticket.'); } catch { toast(link()); } return; }
  let j = await live(act, { seat: t.id, code: t.code, price: act === 'resell' ? resalePrice(t) : undefined });
  if (act === 'resell' && j.reason === 'cap') { j = await live('resell', { seat: t.id, code: t.code, price: j.cap }); if (j.ok) toast(`Listed at $${j.cap}: resale is capped at 10% over the list price.`); }
  else if (j.ok && act === 'resell') toast('Listed for resale. It shows on the map as a ring until someone buys it.');
  else if (j.ok && act === 'transfer') toast('Transfer ready. Send the link or the code; your ticket stays valid until it is claimed.');
  else if (!j.ok) toast(j.reason === 'no_ticket' ? 'That ticket is no longer yours.' : 'Could not do that just now.');
  syncTickets();
}
async function claimTicket(codeText) {
  const j = await live('claim', { claim: codeText });
  if (!j.ok) { toast('That transfer code is not valid any more.'); return; }
  const t = { ...map.info(j.ticket.seat), code: j.ticket.code, round: j.ticket.round, at: Date.now(), state: 'valid' };
  tickets = [t, ...tickets].slice(0, 60); saveTickets(); renderTickets();
  toast(`Ticket received: ${shortSeat(t)}.`);
}
let clearTimer = 0;
function armClear(on) {
  const b = $('#clear-tickets');
  clearTimeout(clearTimer);
  b.classList.toggle('danger', on);
  b.textContent = on ? `Tap again to clear ${plural(tickets.length, 'ticket', 'tickets')}` : 'Clear tickets';
  if (on) clearTimer = setTimeout(() => armClear(false), 4000);
}
function clearTickets() {
  const b = $('#clear-tickets');
  if (!b.classList.contains('danger')) { armClear(true); return; }
  store.set('gf-cleared', Date.now()); tickets = []; store.set('gf-tickets-sphere', []); renderTickets();
  toast('Tickets cleared from this browser.');
}

/* ---------- list view ---------- */
let listTimer = 0;
const listSoon = () => { if (!listTimer) listTimer = setTimeout(() => { listTimer = 0; renderPrices(); if (!$('#listbox').hidden) renderList(); }, 400); };
let secBase = null;
function secPrice(si) { // cheapest and dearest seat in a section right now
  if (!secBase) secBase = venue.sections.map((s) => { const ps = s.rows.map((r) => r.p || venue.tiers[s.tier].price); return [Math.min(...ps), Math.max(...ps)]; });
  const m = demand(si);
  return [five(secBase[si][0] * m), five(secBase[si][1] * m)];
}
function renderPrices() { // the card beside the map, the price chips and the headline range: what is left, and what it costs right now
  const left = venue.tiers.map(() => 0), lo = venue.tiers.map(() => 1e9), hi = venue.tiers.map(() => 0);
  venue.sections.forEach((s, si) => {
    left[s.tier] += map.avail[si];
    const [a, b] = secPrice(si);
    if (map.avail[si] || !left[s.tier]) { lo[s.tier] = Math.min(lo[s.tier], a); hi[s.tier] = Math.max(hi[s.tier], b); }
  });
  const range = (i) => (lo[i] === hi[i] ? '$' + lo[i] : `$${lo[i]} to $${hi[i]}`);
  $('#price-rows').innerHTML = venue.tiers.map((t, i) => `<li class="${left[i] ? '' : 'gone'}"><i style="--c: var(--t${i})"></i><span><b>${range(i)}</b>${esc(t.name)}</span><em>${left[i] ? num(left[i]) + ' left' : 'Sold out'}</em></li>`).join('');
  $('#price-card').hidden = false;
  $$('#tiers .chip[data-tier]').forEach((c) => { const i = Number(c.dataset.tier), label = `$${lo[i]}${hi[i] > lo[i] ? '+' : ''}`; if (c.lastChild.nodeValue !== label) c.lastChild.nodeValue = label; });
  $('#price-range').textContent = `$${Math.min(...lo)} to $${Math.max(...hi)}`;
}
function renderList() {
  const rows = venue.sections.map((s, si) => ({ s, si, left: accOn ? map.avail[si] : map.avail[si] - map.accAvail[si], accLeft: map.accAvail[si] }))
    .filter((r) => !tiersOn || tiersOn.has(r.s.tier)).sort((a, b) => (a.left < qty) - (b.left < qty) || (a.left < 1) - (b.left < 1) || a.s.tier - b.s.tier || a.si - b.si);   // sections you can buy from first, sold-out ones last
  if (accOn) { // accessible spaces are picked on the map, one by one
    $('#listbox').innerHTML = rows.filter((r) => map.accAvail[r.si] > 0).map(({ s, si }) => `<div class="sec-row">
    <i style="--c: var(--t${s.tier})"></i><div><b>${esc(s.name)}</b><small>${esc(s.level)} · ${(([a, b]) => (a === b ? '$' + a : `$${a} to $${b}`))(secPrice(si))}<span class="left-sm">${map.accAvail[si]} accessible left</span></small></div>
    <span class="left">${map.accAvail[si]} accessible left</span>
    <button class="btn" data-view="${si}" aria-label="Show the accessible spaces in ${esc(s.name)} on the map">Show on map</button></div>`).join('')
      || '<div class="empty"><b>No accessible spaces left</b>They are all taken for this show.</div>';
    return;
  }
  $('#listbox').innerHTML = rows.map(({ s, si, left, accLeft }) => `<div class="sec-row${left < qty ? ' gone' : ''}">
    <i style="--c: var(--t${s.tier})"></i><div><b>${esc(s.name)}</b><small>${s.ga ? 'Standing, no assigned spot' : s.suite ? `${s.rows[0].count} seats, sold whole` : esc(s.level)} · ${(([a, b]) => (a === b ? '$' + a : `$${a} to $${b}`))(secPrice(si))}${demand(si) > 1 && left ? ' · In demand' : ''}${left >= qty ? `<span class="left-sm">${num(left)} left</span>` : ''}${!left && accLeft ? ' · accessible spaces only' : ''}</small></div>
    <span class="left">${left >= qty ? num(left) + ' left' : ''}</span>
    <button class="btn" data-sec="${esc(s.id)}" ${(s.suite ? !left : left < qty) ? 'disabled' : ''} aria-label="Hold the best ${qty} in ${esc(s.name)}, $${venue.tiers[s.tier].price} each">${s.suite ? (left ? 'Hold suite' : 'Taken') : !left ? (accLeft ? 'Accessible only' : 'Sold out') : left < qty ? `Only ${left} left` : splitOn(s.id) ? 'Sit apart?' : 'Hold ' + qty}</button></div>`).join('')
    || '<div class="empty"><b>No sections at that price</b>Turn a price back on above.</div>';
}
function showMap() { $('#listbox').hidden = true; $('#mapbox').hidden = false; $('#view-map').setAttribute('aria-pressed', 'true'); $('#view-list').setAttribute('aria-pressed', 'false'); }
function showList() { $('#mapbox').hidden = true; $('#listbox').hidden = false; $('#view-map').setAttribute('aria-pressed', 'false'); $('#view-list').setAttribute('aria-pressed', 'true'); renderList(); }

/* ---------- on-sale rush ---------- */
function setupRush() {
  if (rushMap) return;
  rushMap = new SeatMap($('#rush-map'), venue, { mode: 'rush', inset: [6, 44] });
}
async function runRush() {
  const btn = $('#rush-go'), out = $('#rush-result'), build = $('#rush-build [aria-pressed="true"]').dataset.v;
  busy(btn, true); out.className = 'rush-result';
  out.innerHTML = '<span class="muted">50,000 buyers are at the doors…</span>';
  rushMap.state.fill(0); rushMap.shown = null; rushMap.draw();
  try {
    const r = await fetch('/api/run?' + new URLSearchParams({ demo: 'rush', build, delay: 1 }));
    const j = await r.json();
    if (!r.ok || !j.seatmap) throw new Error(j.error || 'failed');
    const sm = j.seatmap, k = j.kv;
    for (let i = 0; i < rushMap.n; i++) { const ch = sm[i]; rushMap.state[i] = ch === '0' ? 0 : ch === '1' ? 1 : ch === 'h' ? 2 : 3; }
    // fill the house in over about a second
    const order = [...Array(rushMap.n).keys()].sort(() => Math.random() - 0.5);
    const shown = rushMap.shown = new Uint8Array(rushMap.n), per = Math.ceil(rushMap.n / 45);
    let at = 0;
    const step = () => {
      if (rushMap.shown !== shown) return;                 // a newer run took over
      for (let c = 0; c < per && at < order.length; c++) shown[order[at++]] = 1;
      rushMap.paint();
      if (at < order.length) rushMap.frame(step); else { rushMap.shown = null; rushMap.draw(); }
    };
    step();
    const over = k.tickets_issued > venue.total || k.oversold_seats > 0 || k.seats_sold_twice > 0;
    out.className = 'rush-result ' + (over ? 'badr' : 'good');
    out.innerHTML = over
      ? `<b>${num(k.tickets_issued)} tickets for ${num(venue.total)} places</b><small>${num(k.seats_sold_twice)} sold twice, ${num(k.oversold_seats)} promised to two buyers · ${num(k.time)} s</small>`
      : `<b>${num(k.tickets_issued)} tickets, none twice</b><small>${num(k.time)} s · ${num(k.requests_per_s)} requests/s</small>`;
  } catch { out.innerHTML = '<span class="muted">The rush is busy right now. Try again in a few seconds.</span>'; }
  busy(btn, false);
}

/* ---------- engineering drawer ---------- */
const stuck = (j) => /STUCK/.test(j.result || '');
// Two buyers on the LIVE server: two fresh visitor sessions ask for the same four free seats at
// the same instant, in opposite order, then give them back. Real requests, the real sale.
let pairTokens = null;
async function livePair() {
  const tell = (msg) => Object.assign(new Error(msg), { tell: msg });   // a reason worth showing as it is
  if (!online) throw tell('The box office is offline right now.');
  if (phase !== 'onsale') throw tell(phase === 'soldout' ? 'This show is sold out, so there are no seats to race for.' : 'A new show is going on sale. Try again in a moment.');
  const free = (id) => map.state[id] === 0 && !map.acc[id] && !mine.has(id);
  let ids = null;
  for (const r of [...map.rows].reverse()) { // four free neighbours, from the cheapest rows inward
    if (r.ga) continue;
    for (let i = 0; i + 4 <= r.count && !ids; i++) {
      const c = [0, 1, 2, 3].map((k) => r.first + i + k);
      if (c.every(free)) ids = c;
    }
    if (ids) break;
  }
  if (!ids) { // late in a sale only single seats are left: any four of them will do, a group need not sit together
    const loose = [];
    for (let id = map.n - 1; id >= 0 && loose.length < 4; id--) if (free(id) && !map.gaSeat[id]) loose.push(id);
    if (loose.length === 4) ids = loose.reverse();
  }
  if (!ids) throw tell('Fewer than four tickets are left in this show. Try again when the next one goes on sale.');
  if (!pairTokens) pairTokens = await Promise.all([0, 1].map(async () => (await (await fetch(LIVE + 'session', { method: 'POST' })).json()).token));
  const ask = async (tok, route, seats) => {
    const t0 = performance.now();
    const r = await fetch(LIVE + route, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ seats }) });
    const j = await r.json(); j.ms = Math.round(performance.now() - t0); return j;
  };
  const rev = [...ids].reverse();
  const [a, b] = await Promise.all([ask(pairTokens[0], 'hold', ids), ask(pairTokens[1], 'hold', rev)]);
  if (a.reason === 'session' || b.reason === 'session') { pairTokens = null; throw new Error('session'); }
  if (a.reason === 'queue' || b.reason === 'queue') throw tell('The two test buyers are in the waiting room, like everyone at doors. Try again in about 10 seconds.');
  await Promise.all([a.ok && ask(pairTokens[0], 'release', ids), b.ok && ask(pairTokens[1], 'release', ids)]);
  const names = ids.map((id, k) => `  ${k + 1} = ${shortSeat(map.info(id))}`).join('\n');
  const line = (n, j, order) => `Buyer ${n} asked for seats ${order.map((id) => ids.indexOf(id) + 1).join(' ')}  ->  ${j.ok ? 'held all four' : j.reason === 'taken' ? 'just missed it' : j.reason || 'no reply'}  (${j.ms} ms)`;
  const raw = `live server (compare-and-swap build)\n${names}\n\n${line('A', a, ids)}\n${line('B', b, rev)}\n\nThe winner's seats were released again straight away.`;
  const winners = (a.ok ? 1 : 0) + (b.ok ? 1 : 0), ms = Math.max(a.ms, b.ms);
  if (winners === 1) return [true, `Buyer ${a.ok ? 'A' : 'B'} got all four, buyer ${a.ok ? 'B' : 'A'} was told "just missed it". Both answered within ${ms} ms`, raw];
  if (winners === 0) return [true, `Someone else took a seat first, so both were told "just missed it" within ${ms} ms. Nobody waited`, raw];
  return [false, 'Both buyers were given the same seats', raw];
}
const ENG = [
  { title: 'Two buyers, the same four seats', line: 'Buyer A asks for seats 1 2 3 4. Buyer B asks for 4 3 2 1 at the same instant.',
    runs: [['Lock in request order', { demo: 'groups', build: 'watchdog', delay: 1, pair: 1 }], ['Lock by seat number', { demo: 'groups', build: 'lockorder', delay: 1, pair: 1 }], ['This live sale', livePair]],
    read: (j) => (stuck(j) ? [false, 'Deadlock: A holds seat 1 and waits for seat 4, B holds seat 4 and waits for seat 1. Neither is ever answered'] : [true, `${num(j.kv.groups_ok)} buyer got all four, the other was refused at once. Nobody waited`]) },
  { title: 'Hold timer', line: 'A hold that runs out must never free a seat that was just sold.',
    runs: [['Two-step timer', { demo: 'hold', build: 'holdrace', delay: 1 }], ['One compare-and-swap', { demo: 'hold', build: 'cas', delay: 1 }]],
    read: (j) => (j.kv.lost_sales || j.kv.sold_twice ? [false, `${num(j.kv.lost_sales)} buyers were told SOLD, then lost the seat`] : [true, `No sold seat was released (${num(j.kv.timer_expired)} holds ran out)`]) },
  { title: 'Group seats: deadlock', line: 'Two groups lock the same seats in opposite order and wait for each other forever.',
    runs: [['Lock in request order', { demo: 'groups', build: 'watchdog', delay: 1 }], ['Lock by seat number', { demo: 'groups', build: 'lockorder', delay: 1 }]],
    read: (j) => (stuck(j) ? [false, `Deadlock: the server stopped answering, ${num(j.stuck_cpu_ticks_2s)} CPU used`] : [true, `${num(j.kv.groups_ok)} groups seated, nobody stuck`]) },
  { title: 'Group seats: livelock', line: 'Everyone lets go and retries at the same moment, so nobody gets through.',
    runs: [['Retry at once', { demo: 'groups', build: 'livelock', delay: 1 }], ['Random backoff', { demo: 'groups', build: 'backoff', delay: 1 }]],
    read: (j) => (stuck(j) ? [false, `Livelock: no replies, yet ${num(j.stuck_cpu_ticks_2s)} CPU ticks burned in 2 s`] : [true, `${num(j.kv.groups_ok)} groups seated, ${num(j.kv.retries_per_group)} retries each`]) },
];
function setupEng() {
  $('#eng-rows').innerHTML = ENG.map((e, i) => `<section class="eng"><h3>${e.title}</h3><p>${e.line}</p>
    <div class="runs">${e.runs.map((r, k) => `<button class="btn" data-eng="${i}" data-run="${k}">${r[0]}</button>`).join('')}</div>
    <div class="out" id="eng-out-${i}" role="status"></div>
    <details hidden id="eng-raw-${i}"><summary>Raw output</summary><pre></pre></details></section>`).join('');
  $('#eng-rows').addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-eng]'); if (!b) return;
    const i = Number(b.dataset.eng), e = ENG[i], out = $('#eng-out-' + i), rawBox = $('#eng-raw-' + i);
    busy(b, true); out.className = 'out'; out.textContent = 'Running…';
    try {
      const what = e.runs[Number(b.dataset.run)][1];
      if (typeof what === 'function') { // runs against the live sale instead of a separate short-lived server
        const [good, text, raw] = await what();
        out.className = 'out ' + (good ? 'good' : 'badr'); out.textContent = (good ? '✓ ' : '✕ ') + text;
        rawBox.hidden = false; $('pre', rawBox).textContent = raw;
        busy(b, false); return;
      }
      const r = await fetch('/api/run?' + new URLSearchParams(what));
      const j = await r.json();
      if (r.status === 429) throw Object.assign(new Error('busy'), { tell: 'Two other runs are going right now. Try again in a few seconds.' });
      if (!r.ok) throw new Error(j.error);
      const [good, text] = e.read(j);
      out.className = 'out ' + (good ? 'good' : 'badr'); out.textContent = (good ? '✓ ' : '✕ ') + text;
      rawBox.hidden = false; $('pre', rawBox).textContent = `$ ${j.command}\n\n${j.output.trim()}${j.server_output && /WATCHDOG/.test(j.server_output) ? '\n\n' + j.server_output.split('\n').filter((l) => /WATCHDOG|thread LWP/.test(l)).join('\n') : ''}`;
    } catch (err) { out.textContent = (err && err.tell) || 'Could not run it just now. Try again.'; rawBox.hidden = true; }
    busy(b, false);
  });
}

/* ---------- routing, theme ---------- */
function route() {
  const claim = /^#\/claim\/([A-Za-z0-9-]{6,12})$/.exec(location.hash);
  if (claim) { history.replaceState(null, '', '#/tickets'); if (map) claimTicket(claim[1]); }
  const name = { '#/rush': 'rush', '#/tickets': 'tickets' }[location.hash] || 'event';
  for (const v of ['event', 'rush', 'tickets']) $('#view-' + v).hidden = v !== name;
  $$('.nav a').forEach((a) => (a.dataset.nav === name ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  document.title = { event: 'ILLENIUM · ODYSSEY at Sphere · RaceTix demo', rush: 'On-sale rush · RaceTix demo', tickets: 'My tickets · RaceTix demo' }[name];
  if (name === 'rush' && venue) setupRush();
  if (name === 'tickets') syncTickets();
  for (const d of ['#done', '#eng']) if ($(d).open) $(d).close();
  window.scrollTo(0, 0);
}
function toggleTheme() {
  const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('theme', dark ? 'light' : 'dark'); } catch { /* ignore */ }
  $$('meta[name=theme-color]').forEach((m) => { m.media = ''; m.content = dark ? '#f5f5f7' : '#0c0d10'; });
  if (map) map.readTheme(); if (rushMap) rushMap.readTheme();
}

/* ---------- start ---------- */
function tip(h, x, y) {
  const t = $('#tip');
  if (!h) { t.hidden = true; return; }
  if (h.seat !== undefined) {
    const i = map.info(h.seat);
    const rs = map.resale.get(h.seat);
    const note = mine.has(h.seat) ? 'Yours. Click to let it go.' : rs !== undefined ? 'Resale ticket. Click twice to buy.' : i.kill ? 'Not for sale: held by the production' : map.state[h.seat] !== 0 ? 'Taken'
      : i.comp ? 'Companion seat: sold with the wheelchair space beside it' : i.acc ? 'Wheelchair accessible space' : i.lv ? 'Limited view: under the overhang' : i.price > i.base ? 'In demand' : '';
    t.innerHTML = `${esc(shortSeat(i))} · $${rs !== undefined ? rs : priceFor(h.seat)}${note ? `<small>${note}</small>` : ''}`;
  } else {
    const s = venue.sections[h.section];
    const left = accOn && !s.ga && !s.suite ? map.accAvail[h.section] : map.avail[h.section];
    const [lo, hi] = secPrice(h.section);
    t.innerHTML = `${esc(s.name)} · ${lo === hi ? '$' + lo : `$${lo} to $${hi}`}${demand(h.section) > 1 ? ' · In demand' : ''}<small>${s.suite ? (mine.has(s.rows[0].first) ? 'Yours. Click to let it go.' : left ? `${s.rows[0].count} seats, sold whole · $${num(s.rows[0].count * map.info(s.rows[0].first).price)} · click to hold` : 'Taken') : !left ? (accOn && !s.ga ? 'No accessible spaces left' : 'Sold out') : s.ga ? `Standing · ${num(left)} left · click to hold ${qty}` : accOn ? plural(left, 'accessible space', 'accessible spaces') + ' left' : `${num(left - map.accAvail[h.section])} available${map.accAvail[h.section] ? ` · ${map.accAvail[h.section]} accessible` : ''}`}</small>`;
  }
  t.hidden = false;
  const half = t.offsetWidth / 2 + 8, below = y - t.offsetHeight - 22 < 0;      // keep it inside the window
  t.style.left = Math.max(half, Math.min(window.innerWidth - half, x)) + 'px';
  t.style.top = (below ? y + t.offsetHeight + 34 : y) + 'px';
}
function setQty(n) {
  qty = Math.max(1, Math.min(maxSeats, n));
  $('#qty').textContent = qty === 1 ? '1 ticket' : qty + ' tickets';
  $('#qty-minus').disabled = qty <= 1; $('#qty-plus').disabled = qty >= maxSeats;
  if (!$('#listbox').hidden) renderList();
}

async function start() {
  window.addEventListener('hashchange', route);
  $('#theme').addEventListener('click', toggleTheme);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (map) map.readTheme(); if (rushMap) rushMap.readTheme(); });
  renderTickets();
  try { venue = await (await fetch('venue.json?v=10')).json(); } catch { $('#banner').hidden = false; $('#banner').textContent = 'The venue map did not load. Reload to try again.'; return; }
  await (document.fonts && document.fonts.ready);
  map = new SeatMap($('#map'), venue, {
    inset: [44, 50], onSuite, price: (base, si) => five(base * demand(si)), onSeat, onHover: tip, onGa: () => best('GA'),
    onFocusSeat: (id) => { const i = map.info(id); say(`${longSeat(i)}, ${mine.has(id) ? 'held for you' : map.state[id] ? 'taken' : 'available'}${i.acc ? ', accessible' : ''}`); },
  });
  window.RACETIX.map = map;   // for tests run from the console
  route();

  // price chips
  $('#tiers').innerHTML = `<button class="chip acc" data-acc="1" aria-pressed="false" aria-label="Show wheelchair accessible spaces only"><i><svg viewBox="-1 -1 2 2" width="11" height="11" aria-hidden="true"><circle cx="-.15" cy="-.62" r=".17" fill="currentColor"/><path d="M-.15-.4V.1H.35L.5.55M-.15-.15H.25M.295.444A.42.42 0 0 1-.495.156" fill="none" stroke="currentColor" stroke-width=".17" stroke-linecap="round" stroke-linejoin="round"/></svg></i>Accessible</button>` + venue.tiers.map((t, i) => `<button class="chip" data-tier="${i}" aria-pressed="true" style="--c: var(--t${i})" aria-label="$${t.price}, ${esc(t.name)}"><i></i>$${t.price}</button>`).join('');
  $('#tiers').addEventListener('click', (e) => {
    const b = e.target.closest('.chip'); if (!b) return;
    if (b.dataset.acc) {
      accOn = !accOn; b.setAttribute('aria-pressed', String(accOn)); map.accOnly = accOn; map.draw();
      if (!$('#listbox').hidden) renderList();
      if (accOn) {
        let n = 0, secs = 0; for (const a of map.accAvail) if (a) { n += a; secs++; }
        toast(n ? `${n} accessible ${n === 1 ? 'space' : 'spaces'} left, in ${secs} ${secs === 1 ? 'section' : 'sections'}. Tap a lit section, then a square.` : 'No accessible spaces left for this show.');
      }
      return;
    }
    const on = new Set($$('#tiers .chip[data-tier][aria-pressed="true"]').map((c) => Number(c.dataset.tier))), t = Number(b.dataset.tier);
    if (on.size === venue.tiers.length) { on.clear(); on.add(t); }            // first click on a full set: just this price
    else if (on.has(t)) { on.delete(t); if (!on.size) venue.tiers.forEach((_, i) => on.add(i)); } else on.add(t);
    $$('#tiers .chip[data-tier]').forEach((c) => c.setAttribute('aria-pressed', String(on.has(Number(c.dataset.tier)))));
    tiersOn = on.size === venue.tiers.length ? null : on;
    map.tiersOn = tiersOn; map.draw(); if (!$('#listbox').hidden) renderList();
  });
  $('#qty-minus').addEventListener('click', () => setQty(qty - 1));
  $('#qty-plus').addEventListener('click', () => setQty(qty + 1));
  $('#best').addEventListener('click', () => best());
  $('#view-map').addEventListener('click', showMap);
  $('#view-list').addEventListener('click', showList);
  $('#listbox').addEventListener('click', (e) => {
    const v = e.target.closest('[data-view]'); if (v) { showMap(); map.zoomToSection(Number(v.dataset.view)); return; }
    const b = e.target.closest('[data-sec]');
    if (b && /^S\d+$/.test(b.dataset.sec)) { onSuite(venue.sections.findIndex((x) => x.id === b.dataset.sec)); return; }
    if (b) best(b.dataset.sec, b);
  });
  $('#z-in').addEventListener('click', () => map.zoomBy(1.7));
  $('#z-out').addEventListener('click', () => map.zoomBy(1 / 1.7));
  $('#z-fit').addEventListener('click', () => map.reset());
  $('#cart-list').addEventListener('click', (e) => { const b = e.target.closest('[data-rm]'); if (b) onSeat(Number(b.dataset.rm), 'mouse'); });
  $('#cart-head').addEventListener('click', () => { const open = $('#cart').classList.toggle('open'); $('#cart-head').setAttribute('aria-expanded', String(open)); });
  $('#checkout').addEventListener('click', checkout);
  $('#release-all').addEventListener('click', releaseAll);
  $('#clear-tickets').addEventListener('click', clearTickets);
  $('#tickets').addEventListener('click', (e) => { const b = e.target.closest('[data-act]'); if (b) ticketAct(b.dataset.act, Number(b.dataset.seat)); });
  $('#done-close').addEventListener('click', () => $('#done').close());
  $('#done').addEventListener('click', (e) => { if (e.target === $('#done')) $('#done').close(); });
  $('#rush-build').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) $$('#rush-build button').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); });
  $('#rush-go').addEventListener('click', runRush);
  setupEng();
  $('#eng-open').addEventListener('click', () => $('#eng').showModal());
  $('#eng-open-foot').addEventListener('click', () => $('#eng').showModal());
  $('#eng-close').addEventListener('click', () => $('#eng').close());
  $('#eng').addEventListener('click', (e) => { if (e.target === $('#eng')) $('#eng').close(); });
  setInterval(tickTimer, 500);

  // first paint from a plain request, then the live stream
  const first = async () => {
    try { const r = await fetch(LIVE + 'state'); if (!r.ok) throw 0; onSnap(await r.json()); return true; } catch { $('#map-skel').hidden = true; setOnline(false); banner(); return false; }
  };
  if (await first()) { connect(); refreshMe(); }
  else { const again = setInterval(async () => { if (await first()) { clearInterval(again); connect(); refreshMe(); } }, 5000); }
}
start();
