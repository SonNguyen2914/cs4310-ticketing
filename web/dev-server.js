// Local stand-in for production: static files, /api/run (Vercel function) and
// the live gateway (/live/*) on one port. The binaries are x86-64 Linux:
//   docker run --rm --platform linux/amd64 -p 8310:8310 -v "$PWD/web":/app -w /app \
//       -e HOLD_MS=300000 node:22-slim node dev-server.js
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const run = require('./api/run.js');
const { createGateway } = require('./gateway/gateway.js');

// the bundle may sit on a mount without exec bits: run a copy
const bin = path.join(os.tmpdir(), 'server-cas-live');
fs.copyFileSync(path.join(__dirname, 'bin', 'natural', 'server-cas'), bin);
fs.chmodSync(bin, 0o755);
const gw = createGateway({ bin });

const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (await gw.handle(req, res)) return;
  if (u.pathname === '/api/run') {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      req.query = Object.fromEntries(u.searchParams);
      req.body = body;
      res.status = (c) => { res.statusCode = c; return res; };
      res.json = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
      run(req, res);
    });
    return;
  }
  const f = path.join(__dirname, 'public', u.pathname === '/' ? 'index.html' : path.normalize(u.pathname));
  if (!f.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.statusCode = 404; res.end('not found'); return; }
  res.setHeader('Content-Type', types[path.extname(f)] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');
  fs.createReadStream(f).pipe(res);
}).listen(8310, () => console.log('http://localhost:8310'));
