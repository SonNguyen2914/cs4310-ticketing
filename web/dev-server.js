// Local stand-in for Vercel: serves public/ and /api/run on one port.
// The binaries are x86-64 Linux, so run it in a linux/amd64 container:
//   docker run --rm --platform linux/amd64 -p 8310:8310 -v "$PWD/web":/app -w /app node:22-slim node dev-server.js
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const handler = require('./api/run.js');
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' };
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/run') {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      req.query = Object.fromEntries(u.searchParams);
      req.body = body;
      res.status = (c) => { res.statusCode = c; return res; };
      res.json = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
      handler(req, res);
    });
    return;
  }
  const f = path.join(__dirname, 'public', u.pathname === '/' ? 'index.html' : path.normalize(u.pathname));
  if (!f.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(f)) { res.statusCode = 404; res.end('not found'); return; }
  res.setHeader('Content-Type', types[path.extname(f)] || 'application/octet-stream');
  fs.createReadStream(f).pipe(res);
}).listen(8310, () => console.log('http://localhost:8310'));
