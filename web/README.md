# Web demo (cs4310.namson.dev)

An extra on top of the course project; nothing in the report depends on it.
Paths below are from the repository root.

This folder is a ticket-buying site in front of the real server: a demo sale of a
past show (ILLENIUM's ODYSSEY at Sphere, Las Vegas) with a map of the venue's
17,600 seats, 2,400 standing floor tickets and 23 suites of 12 (20,276 tickets), hold-with-countdown, checkout
and tickets. Section and row layout follows published seating guides; seats
per row are approximate, prices are made up, and the page says it is a demo.

- **Live sale.** `web/gateway/` runs one long-lived `server-cas -n 20276 -T 300000`
  (`MAX_SEATS` is 32,768; the course tests still use 5,000)
  and is the only thing that talks to it. A seat click is `RESERVE`, "best
  available" for several seats is `GROUP`, checkout is `CONFIRM`, removing a
  seat is `CANCEL`, the map everyone sees is `MAP` (new read-only command,
  one letter per seat), and holds end when the server's hold timer frees them.
  Visitors cannot send raw commands; `RESET` is internal (new show after a
  sell-out). Bot buyers use the same commands.
- **On-sale rush and Engineering drawer.** `web/api/run.js` (a Vercel function)
  starts a fresh broken or fixed build per request and runs `rushgen`
  (50,000 buyers, 20,276 tickets),
  `holdgen` or `groupgen` against it.
- **Two buyers, the same four seats.** The first panel of the Engineering
  drawer, opened from the On-sale rush page. Buyer A
  asks for seats 1 2 3 4 and buyer B for 4 3 2 1 at the same instant.
  `/api/run?demo=groups&pair=1` runs it on `server-watchdog` (deadlock) or
  `server-lockorder` (one wins) with `groupgen -c 2 -n 4 -g 4 -r 1 -k 1`;
  "This live sale" sends two real `GROUP` holds from two fresh visitor
  sessions to the live server and releases the winner's seats.
- **Bot buyers.** Before doors each section is sold down by how wanted it is
  (middle of a level over its ends, 200s and 300s over 100s and 400s, front
  rows first), and the most wanted sections sell out. During the sale bot
  shoppers hold 1 to 6 seats with `RESERVE`/`GROUP`, wait, then `CONFIRM` (82%)
  or `CANCEL`: about a dozen a second when a show opens, easing to two or
  three. The page shows tickets left, seats in carts and each change.
- **Accessible spaces.** 60 wheelchair spaces, each with a companion seat
  beside it, in the top row of 15 sections (`acc` and `comp` in `venue.json`).
  Bots and "best available" leave them alone until nothing else is left; the
  Accessible filter finds them.
- **Box-office rules** (all in `web/gateway/gateway.js`; the C server is unchanged).
  *Lone seat:* checkout, "best available", the bots and the pre-sale never
  strand one free seat when the same seats could be taken without doing so.
  *Companion seats:* sold only with the wheelchair space beside them.
  *Kills and holds:* 16 seats are never sold (behind the mix position, a
  camera position); blocks held by the production (client 997, real `GROUP`
  holds) are `CANCEL`led minutes into the sale or freed by the server's hold
  timer. *Parties:* "best available" splits a group only when asked.
  *Suites:* 23 boxes between the 200 and 300 Levels, each held, released and
  bought as one `GROUP` of 12; a suite is an order on its own (23 is the
  published count, 12 seats each is ours).
  *Waiting room:* whoever arrives in the first 90 s after doors gets a random
  place in a line of 1,000 to 2,500 simulated buyers, let in at 250 a second
  (4 to 10 s); until then holds and purchases are refused.
  *Sold out:* a show sells every ticket, counts down 15 s, then the next opens.
- **Prices** (page only, no payment anywhere). Each row has an all-in list
  price in `venue.json` (front rows more, back rows less, limited-view rows
  under the overhang least); a section costs 10% then 25% more as it sells
  through; a held seat keeps its price; the cart splits face value and fees.
- **After the sale.** The gateway keeps each ticket's current code. Barcodes
  change every 15 s (`/live/tickets`). A transfer (`/live/transfer`, then
  `/live/claim`) or a resale (`/live/resell`, capped at 10% over list price,
  then `/live/buy`) issues a new code, so the old one stops working; the seat
  stays `SOLD` on the C server. All sales are final: there is no refund,
  because the protocol has no way to un-sell a seat.
- **Venue.** `node web/tools/make-venue.js` writes `web/public/venue.json`
  (seat id = the server's seat number).

```
web/build-bins.sh                       # static x86-64 binaries into web/bin/ (after any C change)
docker run --rm --platform linux/amd64 -p 8310:8310 -v "$PWD/web":/app -w /app \
    node:22-slim node dev-server.js     # everything on http://localhost:8310
docker build -f web/gateway/Dockerfile -t cs4310-gateway .   # production gateway image
cd web && npx vercel deploy --prod      # the page and /api/run (deploy by hand, not from Git)
railway up --service gateway --ci       # the gateway, from the repo root (Railway project cs4310-ticketing)
```

The page is on Vercel; the gateway runs on Railway (service `gateway`, built
from `web/gateway/Dockerfile` via the service variable
`RAILWAY_DOCKERFILE_PATH`). `web/public/config.js` holds the gateway's address
and the Dockerfile lists the origins allowed to call it.

