// /api/run - start one of the real C server builds on this machine, aim one
// of the real load generators at it, and return what they printed.
//
// Every request gets a fresh server process on a random loopback port, so it
// never touches the live sale. The demo, the build and the delay flag are
// picked from fixed lists; nothing from the request reaches a command line.
//
//   GET /api/run?demo=rush&build=cas&delay=1      50,000 buyers, 20,276 tickets
//   GET /api/run?demo=hold&build=holdrace&delay=1
//   GET /api/run?demo=groups&build=deadlock&delay=0
//   GET /api/run?demo=groups&build=watchdog&delay=1&pair=1   two buyers, the same four seats, opposite order
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'bin');
const BIN = path.join(os.tmpdir(), 'ticketing-bin');

const BUILDS = {
  rush: ['broken', 'mutex', 'cas'],
  hold: ['holdrace', 'cas', 'mutex'],
  groups: ['deadlock', 'watchdog', 'livelock', 'lockorder', 'backoff', 'mutex', 'cas'],
};

// Copy the binaries to /tmp once per instance: the deployed bundle may not
// keep the executable bit.
function prepare() {
  if (fs.existsSync(path.join(BIN, 'ready'))) return;
  for (const dir of ['natural', 'window']) {
    fs.mkdirSync(path.join(BIN, dir), { recursive: true });
    for (const f of fs.readdirSync(path.join(SRC, dir))) {
      const to = path.join(BIN, dir, f);
      fs.copyFileSync(path.join(SRC, dir, f), to);
      fs.chmodSync(to, 0o755);
    }
  }
  fs.writeFileSync(path.join(BIN, 'ready'), '');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function cpuTicks(pid) { // utime + stime of the server, in clock ticks (100 = 1 core-second)
  try {
    const f = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = f.slice(f.lastIndexOf(')') + 2).split(' ');
    return Number(rest[11]) + Number(rest[12]);
  } catch { return null; }
}

function threads(pid) {
  try {
    const m = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/^Threads:\s+(\d+)/m);
    return m ? Number(m[1]) : null;
  } catch { return null; }
}

// Start a server and wait until it accepts connections.
async function startServer(bin, args) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = 20000 + Math.floor(Math.random() * 40000);
    const p = spawn(bin, ['-p', String(port), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { if (out.length < 20000) out += d; });
    p.stderr.on('data', (d) => { if (out.length < 20000) out += d; });
    let exited = false;
    p.on('exit', () => { exited = true; });
    for (let i = 0; i < 40 && !exited; i++) {
      await sleep(25);
      const ok = await new Promise((res) => {
        const s = net.connect(port, '127.0.0.1', () => { s.end('QUIT\n'); res(true); });
        s.on('error', () => res(false));
      });
      if (ok) return { proc: p, port, output: () => out };
    }
    p.kill('SIGKILL');
  }
  throw new Error('server did not start');
}

function runTool(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const add = (d) => { if (out.length < 200000) out += d; };
    p.stdout.on('data', add);
    p.stderr.on('data', add);
    const timer = setTimeout(() => { p.kill('SIGKILL'); out += '\n(stopped by the web demo after ' + timeoutMs / 1000 + ' s)\n'; }, timeoutMs);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out, ms: Date.now() - t0 }); });
  });
}

function status(port) { // STATUS on a fresh connection
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write('STATUS\n'));
    let buf = '';
    s.setTimeout(3000, () => { s.destroy(); resolve(null); });
    s.on('data', (d) => { buf += d; if (buf.includes('\n')) { s.end('QUIT\n'); resolve(buf.split('\n')[0]); } });
    s.on('error', () => resolve(null));
  });
}

function parse(text) {
  const kv = {};
  for (const m of text.matchAll(/([a-z0-9_]+)=([0-9.]+)/g)) if (!(m[1] in kv)) kv[m[1]] = Number(m[2]);
  const r = text.match(/^RESULT: (.*)$/m);
  const sm = text.match(/^SEATMAP (\S+)$/m);
  return { kv, result: r ? r[1] : null, seatmap: sm ? sm[1] : null };
}

async function handle(q) {
  const demo = q.demo;
  if (!BUILDS[demo]) return { status: 400, body: { error: 'unknown demo' } };
  const build = BUILDS[demo].includes(q.build) ? q.build : BUILDS[demo][0];
  const delay = String(q.delay) === '1';
  const pair = String(q.pair) === '1';           // groups only: exactly two buyers after the same four seats
  const dir = path.join(BIN, delay ? 'window' : 'natural');
  const tool = (n) => path.join(BIN, 'natural', n);
  const H = ['-h', '127.0.0.1'];
  const timeout = 30000;
  let srvArgs, cmd, args;

  if (demo === 'rush') {
    srvArgs = ['-n', '20276'];                     // the venue on the page: 17,600 seats + 2,400 floor tickets + 23 suites of 12
    cmd = 'rushgen'; args = [...H, '-b', '50000', '-n', '20276', '-c', '128', '-m'];
  } else if (demo === 'hold') {
    srvArgs = ['-n', '16', '-T', '20', '-P', '1'];
    cmd = 'holdgen'; args = [...H, '-c', '16', '-n', '16', '-r', '20', '-k', '4', '-T', '20'];
  } else { // groups
    srvArgs = ['-n', pair ? '4' : '64'];
    cmd = 'groupgen';
    args = pair
      ? [...H, '-c', '2', '-n', '4', '-g', '4', '-r', '1', '-k', '1', '-w', '3']   // buyer 0 asks 0 1 2 3, buyer 1 asks 3 2 1 0, once, together
      : [...H, '-c', '8', '-n', '8', '-g', '4', '-r', delay ? '10' : '100', '-k', '10', '-w', '3'];
  }

  const binName = 'server-' + build;
  const s = await startServer(path.join(dir, binName), srvArgs);
  const th0 = threads(s.proc.pid), c0 = cpuTicks(s.proc.pid);
  const run = await runTool(tool(cmd), [...args, '-p', String(s.port)], timeout);
  const c1 = cpuTicks(s.proc.pid), th1 = threads(s.proc.pid);
  // A stuck server: measure 2 s of its CPU, as the course scripts do.
  let stuckTicks = null;
  if (/STUCK/.test(run.out)) {
    const a = cpuTicks(s.proc.pid); await sleep(2000); const b = cpuTicks(s.proc.pid);
    if (a != null && b != null) stuckTicks = b - a;
  }
  const statusLine = /STUCK/.test(run.out) ? null : await status(s.port);
  await sleep(200);
  s.proc.kill('SIGKILL');
  const srvOut = s.output();
  const p = parse(run.out);
  return {
    status: 200,
    body: {
      demo, build, delay,
      command: `${binName}${delay ? ' (demo delay)' : ''} ${srvArgs.join(' ')}  |  ${cmd} ${args.filter((a, i) => a !== '-h' && args[i - 1] !== '-h').join(' ')}`,
      output: run.out, server_output: srvOut.slice(0, 8000), exit: run.code, ms: run.ms,
      result: p.result, kv: p.kv, seatmap: p.seatmap, status_line: statusLine,
      server_cpu_ticks: c0 != null && c1 != null ? c1 - c0 : null, stuck_cpu_ticks_2s: stuckTicks,
      server_threads: { before: th0, after: th1 },
      machine: { cpus: os.cpus().length, kernel: os.release(), arch: os.arch() },
    },
  };
}

let running = 0; // runs in flight on this instance: more than two at once would only measure each other

module.exports = async (req, res) => {
  if (req.method !== 'GET') { res.status(405).json({ error: 'GET only' }); return; }
  if (running >= 2) { res.setHeader('Retry-After', '5'); res.status(429).json({ error: 'busy' }); return; }
  running++;
  try {
    prepare();
    const { status, body } = await handle(req.query || {});
    res.setHeader('Cache-Control', 'no-store');
    res.status(status).json(body);
  } catch (e) {
    res.status(500).json({ error: String(e && e.message || e) });
  } finally { running--; }
};
