// Runs the live-inventory gateway on its own (production):
//   TICKET_SERVER_BIN=/app/server-cas PORT=8080 node gateway/server.js
// Env: PORT, TICKET_SERVER_BIN, HOLD_MS (default 300000), ALLOWED_ORIGINS
// (comma-separated, for browsers on another origin), TRUST_PROXY=1 when the
// host's proxy sets X-Forwarded-For.
'use strict';
const http = require('node:http');
const { createGateway } = require('./gateway.js');

const gw = createGateway();
const server = http.createServer(async (req, res) => {
  if (!(await gw.handle(req, res))) { res.statusCode = 404; res.end('not found'); }
});
server.listen(Number(process.env.PORT || 8080), () => console.log('gateway on :' + server.address().port));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { gw.close(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500); });
