// Where the live-inventory gateway is. Empty = same origin (/live/...), as in dev-server.js.
// GATEFOLD is the site's old name: kept so a browser still holding an old cached page keeps working.
window.RACETIX = window.GATEFOLD = { live: location.hostname === "localhost" ? "" : "https://gateway-production-44b1c8bf.up.railway.app" };
