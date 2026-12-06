# Running Every Tongue yourself

Every Tongue is free and open source. You can run it on your own computer or
server. Translation always runs on your organization's own Google AI key
([how to get one](API-KEYS.md)). Google bills you directly. Without the tunnel
or relay below, nothing passes through anyone but you and Google.

You can also skip all of this: the hosted site works the same way, with your
own key, for free.

## The short version

On the computer at the sound desk:

1. Install [Node.js](https://nodejs.org) 22 or newer.
2. Download this repository (on https://github.com/kkodinsky/Every-Tongue, the
   green **Code** button, then **Download ZIP**, and unzip it) and open a
   terminal in its `server` folder.
3. Run:

   ```bash
   npm install
   npm run selfhost
   ```

4. Open **http://localhost:8080/console** in Chrome or Edge on that computer.
   Add your Google AI key in Settings, and go live.

Phones scan the QR code on the Live screen. The code already points at an
address phones can open.

Leave the terminal window open during the event. Close it, or press Ctrl+C,
to stop.

## Where phones can join from

How the phones reach the laptop decides which of these you need.

| Setup | Phones that can join | What you need |
|---|---|---|
| `npm run selfhost` | Phones on the same Wi-Fi as the laptop | Nothing more |
| `npm run selfhost -- --tunnel` | Phones on any network, including cellular | [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) installed (free, no account) |
| A server with your own domain | Phones on any network, at an address that never changes | A server, a domain, Docker (below) |

**Same Wi-Fi.** Some guest networks, at hotels and conference venues, keep
devices from seeing each other. Phones on those networks cannot reach the
laptop. If phones get stuck on "connecting", try the tunnel.

**The tunnel** gives the laptop a public `https://…trycloudflare.com` address
each time it starts, through Cloudflare. Wait for the terminal to say "Public
address ready", then open (or reload) the console: its QR code uses that
address from then on. Because the address changes every time, a QR code you
print ahead of time only works for that one session, and a paired remote has
to be paired again each time. For a printed sign, use a server with your own
domain.

**A paired remote** (Settings → Preferences → Remote control) needs an https
address: the tunnel, or your own domain. On the laptop's network address alone
it cannot pair.

**The audio itself** goes straight from the laptop to each phone, even with
the tunnel. That usually works across networks. Networks that block direct
connections (some cellular carriers, strict corporate Wi-Fi) need a relay. To
turn one on, create a Cloudflare TURN key (Cloudflare dashboard → Realtime →
TURN) and set both values before starting:

```bash
CLOUDFLARE_TURN_KEY_ID=… CLOUDFLARE_TURN_API_TOKEN=… npm run selfhost -- --tunnel
```

The relay is billed to your Cloudflare account. At the time of writing, the
first 1,000 GB each month are free, and one listener uses about 20 to 30 MB
an hour. Set a spending alert in Cloudflare (Billing → Notifications) anyway.

Without accounts, the server gives relay credentials only to the console
running on the same computer (opened at `localhost`). That keeps strangers who
find your public address from relaying traffic on your bill: each set of
credentials allows six hours of relay traffic with no limit on volume. On a
server where the console is opened at your own domain, that means no relay,
unless you set `RELAY_OPEN=true` and accept that anyone who can reach the
server can use it (up to 20 sets per address and 1,000 a day).

## On a server, with Docker

From the `server` folder:

```bash
# Plain, on your own network. PUBLIC_URL is the address phones use.
# Open the console at http://localhost:8080/console on the machine running
# Docker: a browser gives the microphone only to https or localhost.
PUBLIC_URL=http://192.168.1.20:8080 docker compose up -d

# With your own domain and a free certificate (point the domain at the server,
# and open ports 80 and 443, first):
DOMAIN=translate.example.org docker compose -f compose.yaml -f compose.https.yaml up -d
```

With a domain, open the console at `https://translate.example.org/console`.
The QR code, the printed sign and the paired remote all use that address.

The https setup needs Docker Compose 2.24.4 or newer. In Docker, settings other
than `PUBLIC_URL`, `DOMAIN` and the relay values go in `compose.yaml`: under
`environment:`, except the `VITE_…` ones, which are built into the pages and go
under `build: args:` (then rebuild with `docker compose up -d --build`).

Docker Desktop (Mac and Windows) can show every caller as the same address,
so every phone shares one rate limit. For anything beyond a test, use the https
setup above, which counts each phone by its own address.

## What a self-hosted copy leaves out

Unless you set them up, these features are off. Everything else works the
same as the hosted site.

- **Accounts.** Settings are kept in the browser on the laptop, and the key
  too. Accounts need a Supabase project
  ([`server/DEPLOY.md`](../server/DEPLOY.md), "Church accounts").
- **Event log history.** The live event log works. Past sessions are stored
  only with accounts.
- **Plans and billing.** These are off by default everywhere. See
  [`server/DEPLOY.md`](../server/DEPLOY.md), "Billing is off by default".

## Settings

All optional, set as environment variables when starting.

| Variable | What it does |
|---|---|
| `PORT` | The port (default 8080). |
| `PUBLIC_URL` | The address phones should use, with nothing after it (`https://translate.example.org` or `http://192.168.1.20:8080`). Needed in Docker, and when the address the server prints is the wrong one. |
| `TRUST_PROXY=true` | Trust the address a reverse proxy reports for each caller. Only when the proxy is the only way in (`compose.https.yaml` sets it). |
| `CLOUDFLARE_TURN_KEY_ID`, `CLOUDFLARE_TURN_API_TOKEN` | The phone relay (above). |
| `RELAY_OPEN=true` | Without accounts, give relay credentials to any caller, not only the console on this computer (above). |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | A shared store, for running more than one copy behind a load balancer. Without them the store is kept in memory. |
| `STORE_MAX_MB` | The most memory the in-memory store may use (default 64). |

## How it works

`npm run selfhost` builds the same pages the hosted site serves, then starts
`server/selfhost/serve.ts`. It serves those pages, runs the same `api/`
functions the hosted site runs, and keeps the few hundred bytes each phone
needs to connect in memory. Nothing is written to disk, and a restart clears
it.
