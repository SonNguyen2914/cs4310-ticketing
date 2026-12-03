// Where the live-inventory gateway is. Empty = same origin (/live/...), as in dev-server.js.
window.GATEFOLD = { live: location.hostname === "localhost" ? "" : "https://gateway-production-44b1c8bf.up.railway.app" };
