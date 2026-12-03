'use strict';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = (n) => (n == null || Number.isNaN(n) ? '–' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 }));

/* ---------- tabs ---------- */
function showTab(name, push = true) {
  $$('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  $$('[role="tabpanel"]').forEach((p) => { p.hidden = p.id !== 'tab-' + name; });
  if (push) history.replaceState(null, '', '#' + name);
}
$$('.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
const start = location.hash.slice(1);
if ($('#tab-' + start)) showTab(start, false);

/* ---------- segmented controls ---------- */
$$('.seg').forEach((seg) => seg.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  $$('button', seg).forEach((x) => x.classList.toggle('on', x === b));
  seg.dispatchEvent(new Event('change'));
}));
const segVal = (id) => $('#' + id + ' .on').dataset.v;
for (const id of ['race-c', 'race-r']) {
  const i = $('#' + id); i.addEventListener('input', () => { $('#' + id + '-out').textContent = i.value; });
}

async function api(params, body) {
  const r = body
    ? await fetch('/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    : await fetch('/api/run?' + new URLSearchParams(params));
  const j = await r.json().catch(() => ({ error: 'bad response (' + r.status + ')' }));
  if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
  if (j.machine) noteMachine(j.machine);
  return j;
}
function noteMachine(m) {
  $('#machine-note').textContent = ` These runs happen on a cloud machine with ${m.cpus} vCPU${m.cpus === 1 ? '' : 's'} (Linux ${m.kernel}, ${m.arch})` +
    (m.cpus < 2 ? ', where two server threads rarely run at the same instant, so natural races are rare here.' : '.');
}

/* ---------- output helpers ---------- */
function term(text, patterns) {
  let html = esc(text.trim());
  html = html.replace(/^(#.*)$/gm, '<span class="dim">$1</span>');
  for (const [re, cls] of patterns) html = html.replace(re, (m) => `<span class="${cls}">${m}</span>`);
  return `<pre class="term">${html}</pre>`;
}
const stat = (k, v, cls = '') => `<div class="stat ${cls}"><div class="v">${fmt(v)}</div><div class="k">${esc(k)}</div></div>`;
const verdict = (cls, text, small) => `<div class="verdict ${cls}"><span class="dot"></span><span>${esc(text)} ${small ? `<small>${esc(small)}</small>` : ''}</span></div>`;
const cmdline = (j) => `<p class="cmdline mono">$ ${esc(j.command)} · ${fmt(j.ms)} ms</p>`;
const raw = (j) => `<details><summary>Full load-generator output</summary>${term(j.output, [[/^(OVERSELL|LOST SALE|STUCK).*$/gm, 'hl'], [/^RESULT:.*$/gm, 'ok']])}${j.server_output && j.server_output.trim() ? '<div class="muted" style="font-size:13px;margin:4px 0">Server output</div>' + term(j.server_output, [[/^WATCHDOG.*$/gm, 'hl']]) : ''}</details>`;

async function runWith(btn, out, fn) {
  btn.setAttribute('aria-busy', 'true'); btn.disabled = true;
  out.innerHTML = '<p class="muted"><span class="spinner"></span>Starting the server and the load generator…</p>';
  try { out.innerHTML = await fn(); }
  catch (e) { out.innerHTML = `<p class="err">Run failed: ${esc(e.message)}</p>`; }
  finally { btn.removeAttribute('aria-busy'); btn.disabled = false; }
}

/* ---------- race ---------- */
async function runRace() {
  const build = segVal('race-build');
  const j = await api({ demo: 'race', build, delay: $('#race-delay').checked ? 1 : 0, clients: $('#race-c').value, rounds: $('#race-r').value });
  const k = j.kv; const over = j.result === 'OVERSELL';
  const examples = j.output.split('\n').filter((l) => /^OVERSELL|^\s+client \d+:/.test(l)).slice(0, 14).join('\n');
  return verdict(over ? 'bad' : 'good', over ? 'Oversold' : 'No oversell',
      over ? `${fmt(k.extra_grants)} extra OK HELD replies across ${fmt(k.rounds_with_oversell)} of ${fmt(k.rounds)} rounds` : `every round, exactly one client got the seat`) +
    cmdline(j) +
    `<div class="stats">${stat('rounds with an oversell', k.rounds_with_oversell, over ? 'bad' : 'good')}${stat('extra OK HELD replies', k.extra_grants, over ? 'bad' : 'good')}${stat("server's own audit: double grants", k.server_double_grants, k.server_double_grants ? 'bad' : 'good')}${stat('oversells per 10k attempts', k.oversells_per_10k_attempts)}${stat('reservations / s', k.reserve_ops_per_s)}</div>` +
    (examples ? `<div class="log-title">Clients told they hold the same seat</div>${term(examples, [[/^OVERSELL.*$/gm, 'hl'], [/OK SOLD/g, 'ok']])}` : '') +
    raw(j);
}

/* ---------- rush ---------- */
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
function drawSeats(map) {
  const c = $('#rush-map'), g = c.getContext('2d');
  const cols = 100, cell = 10;
  g.clearRect(0, 0, c.width, c.height);
  const color = { '0': css('--empty'), '1': css('--ok'), h: css('--warn') };
  const order = [...Array(5000).keys()].sort(() => Math.random() - 0.5);
  let i = 0;
  const step = () => {
    for (let n = 0; n < 250 && i < order.length; n++, i++) {
      const s = order[i], ch = map ? map[s] : '0';
      g.fillStyle = color[ch] || css('--bad');
      g.fillRect((s % cols) * cell + 1, Math.floor(s / cols) * cell + 1, cell - 2, cell - 2);
    }
    if (i < order.length) requestAnimationFrame(step);
  };
  step();
}
drawSeats(null);
async function runRush() {
  const build = segVal('rush-build');
  const j = await api({ demo: 'rush', build, delay: $('#rush-delay').checked ? 1 : 0 });
  const k = j.kv; const over = j.result === 'OVERSELL';
  if (j.seatmap) drawSeats(j.seatmap);
  const examples = j.output.split('\n').filter((l) => /^OVERSELL/.test(l)).slice(0, 6).join('\n');
  return verdict(over ? 'bad' : 'good', over ? `${fmt(k.tickets_issued)} tickets for a 5,000-seat hall` : 'Exactly 5,000 tickets',
      over ? `${fmt(k.oversold_seats)} seats granted twice, ${fmt(k.seats_sold_twice)} sold to two buyers` : 'no seat was granted twice') +
    cmdline(j) +
    `<div class="stats">${stat('tickets issued (OK SOLD)', k.tickets_issued, k.tickets_issued > 5000 ? 'bad' : 'good')}${stat('seats the server sold', k.server_sold)}${stat('seats granted twice', k.oversold_seats, k.oversold_seats ? 'bad' : 'good')}${stat('seats sold twice', k.seats_sold_twice, k.seats_sold_twice ? 'bad' : 'good')}${stat('seconds for 50,000 buyers', k.time)}${stat('requests / s', k.requests_per_s)}</div>` +
    (examples ? term(examples, [[/^OVERSELL.*$/gm, 'hl']]) : '') + raw(j);
}

/* ---------- hold ---------- */
async function runHold() {
  const build = segVal('hold-build');
  const j = await api({ demo: 'hold', build, delay: $('#hold-delay').checked ? 1 : 0 });
  const k = j.kv; const bad = (k.lost_sales || 0) + (k.sold_twice || 0) + (k.server_double_sales || 0) > 0;
  const examples = j.output.split('\n').filter((l) => /^LOST SALE/.test(l)).slice(0, 6).join('\n');
  return verdict(bad ? 'bad' : 'good', bad ? 'Sold seats went back on sale' : 'No sold seat was released',
      bad ? `${fmt(k.lost_sales)} buyers were told OK SOLD and then lost the seat` : `${fmt(k.timer_expired)} holds expired, none of them after a sale`) +
    cmdline(j) +
    `<div class="stats">${stat('lost sales', k.lost_sales, k.lost_sales ? 'bad' : 'good')}${stat('seats sold twice', k.sold_twice, k.sold_twice ? 'bad' : 'good')}${stat('holds granted', k.holds)}${stat('confirmed in time', k.confirmed)}${stat('too late (correctly refused)', k.confirm_too_late)}${stat('holds the timer expired', k.timer_expired)}</div>` +
    (examples ? term(examples, [[/^LOST SALE.*$/gm, 'hl']]) : '') + raw(j);
}

/* ---------- groups ---------- */
const groupHints = {
  deadlock: 'Each thread locks its group\'s seats in the order the client listed them. Without the demo delay it usually deadlocks within a few rounds.',
  watchdog: 'Same deadlocking build, plus the M7 watchdog thread: it builds a wait-for graph from lock/unlock wrappers and prints the cycle.',
  livelock: 'Trylock every seat; on any failure release all and retry at once. Turn on the demo delay to see threads fail in lockstep forever.',
  lockorder: 'Fix: lock the group\'s seats in increasing seat number. A cycle needs someone to wait "downward", which never happens.',
  backoff: 'Fix: trylock, and after each failure sleep a random time whose bound doubles (1 µs to 1 ms).',
  mutex: 'One lock around the whole map: safe, but unrelated seats wait for each other.',
  cas: 'Claim each seat with compare-and-swap; on a conflict, roll back the seats already claimed.',
};
const updHint = () => { $('#groups-hint').textContent = groupHints[segVal('groups-build')]; };
$('#groups-build').addEventListener('change', updHint); updHint();
async function runGroups() {
  const build = segVal('groups-build');
  const j = await api({ demo: 'groups', build, delay: $('#groups-delay').checked ? 1 : 0 });
  const k = j.kv; const stuck = /STUCK/.test(j.result || '');
  const ticks = j.stuck_cpu_ticks_2s;
  const wd = (j.server_output || '').split('\n').filter((l) => /WATCHDOG|thread LWP/.test(l)).slice(0, 8).join('\n');
  const stuckLines = j.output.split('\n').filter((l) => /^STUCK|waiting on:/.test(l)).slice(0, 9).join('\n');
  let v;
  if (stuck && ticks != null && ticks >= 20) v = verdict('bad', 'Livelock', `the server stopped answering but burned ${ticks} CPU ticks in 2 s (100 = one core busy)`);
  else if (stuck) v = verdict('bad', 'Deadlock', `the server stopped answering and used ${ticks ?? '?'} CPU ticks in 2 s: every thread is asleep waiting for a lock`);
  else v = verdict('good', 'Every group request was answered', `${fmt(k.groups_ok)} groups granted, never two at once`);
  return v + cmdline(j) +
    (stuck ? '' : `<div class="stats">${stat('group requests', k.group_requests)}${stat('groups granted', k.groups_ok, 'good')}${stat('groups / s', k.groups_ok_per_s)}${stat('lock retries', k.lock_retries)}${stat('retries per group', k.retries_per_group)}${stat('double grants', k.double_grants, k.double_grants ? 'bad' : 'good')}</div>`) +
    (stuckLines ? `<div class="log-title">Clients still waiting for a reply</div>${term(stuckLines, [[/^STUCK.*$/gm, 'hl']])}` : '') +
    (wd ? `<div class="log-title">Watchdog report (server output)</div>${term(wd, [[/^WATCHDOG.*$/gm, 'hl']])}` : '') +
    (stuck && !wd && build === 'deadlock' ? '<p class="hint">Run the "+ watchdog" build to have the server name the threads in the cycle.</p>' : '') +
    raw(j);
}

const runners = { race: runRace, rush: runRush, hold: runHold, groups: runGroups };
$$('[data-run]').forEach((b) => b.addEventListener('click', () => runWith(b, $('#' + b.dataset.run + '-result'), runners[b.dataset.run])));

/* ---------- buy ---------- */
let lines = [], replies = [];
const seatsEl = $('#seats16');
for (let s = 0; s < 16; s++) {
  const b = document.createElement('button');
  b.className = 'seat'; b.textContent = s; b.dataset.s = s; b.setAttribute('aria-label', 'Seat ' + s);
  seatsEl.append(b);
}
function seatStates() {
  const st = Array(16).fill('free');
  lines.forEach((l, i) => {
    const r = replies[i] || ''; const [cmd, a] = l.toUpperCase().split(/\s+/); const s = Number(a);
    if (cmd === 'RESET' && r.startsWith('OK')) st.fill('free');
    else if (cmd === 'RESERVE' && r.startsWith('OK HELD')) st[s] = 'held';
    else if (cmd === 'CONFIRM' && r.startsWith('OK SOLD')) st[s] = 'sold';
    else if (cmd === 'CANCEL' && r.startsWith('OK FREE')) st[s] = 'free';
  });
  return st;
}
function renderBuy() {
  const st = seatStates();
  $$('.seat', seatsEl).forEach((b, i) => { b.className = 'seat ' + st[i]; b.title = st[i]; });
  const held = st.some((x) => x === 'held');
  $('#buy-confirm').disabled = !held; $('#buy-cancel').disabled = !held;
  const log = $('#buy-log');
  log.innerHTML = lines.length ? lines.map((l, i) => {
    const r = replies[i] ?? '…';
    const cls = /^OK|^BYE/.test(r) ? 'rep-ok' : 'rep-no';
    return `<li><span class="req">${esc(l)}</span> → <span class="${cls}">${esc(r)}</span></li>`;
  }).join('') : '<li class="muted">Pick a seat to send your first RESERVE.</li>';
  log.scrollTop = log.scrollHeight;
}
let busy = false;
async function send(newLines) {
  if (busy) return; busy = true;
  const all = [...lines, ...newLines].slice(-60);
  lines = all; replies = replies.slice(0, all.length - newLines.length); renderBuy();
  try {
    const j = await api(null, { demo: 'console', build: $('#buy-build').value, lines: all });
    lines = j.lines; replies = j.replies;
  } catch (e) { replies = [...replies, ...newLines.map(() => '(error: ' + e.message + ')')]; }
  busy = false; renderBuy();
}
seatsEl.addEventListener('click', (e) => {
  const b = e.target.closest('.seat'); if (!b) return;
  const s = Number(b.dataset.s); const st = seatStates()[s];
  if (st === 'free') send([`RESERVE ${s} 1`]);
  else if (st === 'held') send([`CANCEL ${s} 1`]);
  else send([`SEAT ${s}`]);
});
$('#buy-confirm').addEventListener('click', () => send(seatStates().flatMap((x, s) => (x === 'held' ? [`CONFIRM ${s} 1`] : []))));
$('#buy-cancel').addEventListener('click', () => send(seatStates().flatMap((x, s) => (x === 'held' ? [`CANCEL ${s} 1`] : []))));
$('#buy-reset').addEventListener('click', () => { lines = []; replies = []; renderBuy(); });
$('#buy-build').addEventListener('change', () => { if (lines.length) send([]); });
$('#buy-form').addEventListener('submit', (e) => {
  e.preventDefault(); const v = $('#buy-input').value.trim(); if (!v) return;
  $('#buy-input').value = ''; send([v]);
});
renderBuy();
