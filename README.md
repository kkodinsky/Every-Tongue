# Every Tongue

Live translation for churches and events.

A laptop at the sound position takes an aux send from the mixing desk. The
speaker's words come back as translated speech on the house channels, as live
captions, and — when the operator turns it on — as audio on listeners'
phones. Two languages can run at once, each on its own output channel.

It is free and open source ([AGPL-3.0](LICENSE)). Translation runs on your own
Google AI key, which Google bills directly. You can use the hosted site or run
your own copy: [`docs/SELF-HOSTING.md`](docs/SELF-HOSTING.md) is the short way,
on the laptop at the sound desk.

## What it does

Four web pages, no native app. `server/vite.config.ts` and `server/vercel.json`
serve the same paths:

| | |
|---|---|
| **Landing** — `/` | `server/web/index.html`. The public page. |
| **Console** — `/console` | The operator's instrument, in Chrome or Edge. Meters, gate, routing, captions, event log. |
| **Listener** — `/listen` | What a listener opens. A room code, a language, then audio. |
| **Remote** — `/remote` | The same instrument on a phone or tablet paired to one console. |

Translation is **Gemini Live** (`server/web/src/lib/geminiLive.ts`), one engine.
The model the included-time path locks to, when a console has not chosen one, is
`models/gemini-4-live-translate` (`server/web/src/lib/geminiModels.ts`).
`models/gemini-3.5-live-translate-preview` stays selectable in Settings.
A church or an event uses a Google AI Studio key of its own, saved in the browser
(Settings → Account & key). That key goes from the console to Google. It is not an
environment variable.

Billing is off by default. A deployment that sets `VITE_BILLING_ENABLED=true`
(see `server/DEPLOY.md`, "Billing is off by default") can also offer time on
its own key: a free 30-minute trial, an Event Pass, or the Managed plan. Time
an organization holds is spent the same way with billing on or off:
`POST /api/gemini-token`
checks the caller's Supabase session, debits `churches.translation_seconds`,
and mints a one-use token from `GEMINI_API_KEY`. The slice is ten minutes, taken
up front.

## Architecture

```
speaker mic → mixing desk → aux send → console (browser)
                                         │
                            Gemini Live (Google)
                                         │
                    ┌────────────────────┴────────────────────┐
              house outputs                           listener phones
        (the console's audio device)                 (WebRTC)
```

Listener audio is peer-to-peer after one handshake. The phone and the console
exchange a single SDP offer and answer through `POST /api/signal`
(`server/api/signal.ts`). The audio then crosses the venue network. A
deployment that sets `CLOUDFLARE_TURN_KEY_ID` and `CLOUDFLARE_TURN_API_TOKEN`
can also hand out a Cloudflare TURN relay for a phone that cannot reach the
laptop directly (guest wifi, cellular). Direct paths are still preferred.

The paired remote uses the same signalling function, then proves it holds the
console's pairing key over the data channel.

```
server/web/     the four pages (Vite, TypeScript, no framework)
server/api/     Vercel functions, one file each:
                  signal.ts           WebRTC signalling, room claims, TURN
                  gemini-token.ts     included-time Gemini tokens
                  billing.ts          Stripe Checkout and the customer portal
                  stripe-webhook.ts   the only code that grants a paid plan
supabase/       Postgres migrations, auth email templates, config.toml
docs/           operator notes, testing procedures
```

State lives in three places:

- **The browser.** Operator settings, and the organization's own Gemini key.
- **Upstash Redis** (REST). The few hundred bytes of SDP per join, room
  claims, and the rate-limit counters. `signal.ts` accepts either
  `UPSTASH_REDIS_REST_*` or the older `KV_REST_API_*` names.
- **Supabase.** Organizations, memberships, room-code binding, plan and
  translation balance, the sealed key backup, and the event log. The log is
  written when the console is signed in and is readable for 90 days
  (`supabase/migrations/20261122180000_console_events.sql`). It stores language
  names, device names, room codes, and errors. It does not store captions,
  audio, or keys.

`api/stripe-webhook.ts` is the only path that grants a paid plan, pass, or
hour pack, and only on a Stripe event whose signature matches
`STRIPE_WEBHOOK_SECRET`. `api/billing.ts` starts Checkout; it does not grant
anything.

Accounts are optional. With `VITE_SUPABASE_URL` and
`VITE_SUPABASE_PUBLISHABLE_KEY` unset, the console still runs on a key typed
into that browser. What you lose is sync to another laptop, permanent room
codes bound to an organization, and included translation time.

## Run it yourself

The quickest way is `npm install && npm run selfhost` in `server/`, which
needs no Vercel, Redis or Supabase:
[`docs/SELF-HOSTING.md`](docs/SELF-HOSTING.md) walks through it. The rest of
this section is for developing the app or deploying it the way the hosted
site runs.

### Prerequisites

- **Node.js 22** and npm. CI uses Node 22 (`.github/workflows/ci.yml`).
- **Chrome or Edge** for the console. It uses `setSinkId` and multi-channel
  Web Audio.
- **A Google AI Studio API key**, entered in the console, for translation on
  your own account. Google bills that key. The free tier trains on what you
  send it; a live service or event is a reason to use a paid key. The in-repo
  figure for the deployment's own key is about $1.10 per 30-minute trial language
  (`server/api/gemini-token.ts`).
- **Redis**, if phones or the remote should join. Upstash's REST API is what
  `server/api/signal.ts` calls.
- **Supabase**, if you want accounts, included time, billing, or bound room
  codes. Apply `supabase/migrations/` in filename order. Several of those
  migrations have to be applied before the code that reads them is deployed;
  `server/DEPLOY.md` says which. Do not run `supabase config push` — it
  overwrites the hosted project's entire auth config from `supabase/config.toml`.

Phone listening, included time, and Stripe are optional. Desk outputs need
the Google key and the console, and they do not go through Redis.

### Environment

Every variable the code reads is listed in [`.env.example`](.env.example), with
a one-line comment. Copy the ones you use into `server/.env.local` (gitignored).
Vite loads that file and only forwards `VITE_`-prefixed values to the browser.

The smallest local console, translating on your own key to the house
outputs, needs no env file. You paste the key into Settings after the page
loads.

### Run

```bash
cd server
npm install
npm run dev
```

- Console: http://localhost:5173/console
- Listener: http://localhost:5173/listen
- Remote: http://localhost:5173/remote

`npm run dev` serves the pages. It does not run `server/api/`, and it does not
proxy `/api` anywhere by default: a local console translates on your own key
to the desk outputs, and the phone room, the remote, included time and
Checkout answer 404. To exercise the functions locally, run them with
`vercel dev` and set `VITE_DEV_API_TARGET` (for example
`http://127.0.0.1:3000`) in `server/.env.local`; the dev server then proxies
`/api` there.

### Build and test

From `server/`:

```bash
npm run typecheck
npm test
npm run build
```

`npm run build` writes `server/web/dist`. The production build includes `/`,
`/console`, `/listen`, and `/remote`. The diagnostic pages
`background-audio-test.html` and `broadcast.html` are included only when the
build mode is not production.

### Deploy

This repo is set up for Vercel, with the project **Root Directory** set to
`server`. `server/vercel.json` sets `buildCommand` to `npm run build` and
`outputDirectory` to `web/dist`, and rewrites `/console`, `/listen`, and
`/remote` onto the built pages. Each file in `server/api/` is a function
(`POST`).

On the host, set the variables from `.env.example` that you actually use:

| You want | Set |
|---|---|
| Accounts | `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` |
| Phone rooms, remote | `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` (or the `KV_REST_API_*` pair) |
| Bound room codes, included time | those, plus `SUPABASE_SERVICE_ROLE_KEY` and the matching Supabase URL and publishable key |
| Trial / pass / managed minutes | `GEMINI_API_KEY` as well |
| Selling plans | the `STRIPE_*` variables, and a webhook pointed at `/api/stripe-webhook` |
| TURN for phones off the venue wifi | `CLOUDFLARE_TURN_KEY_ID`, `CLOUDFLARE_TURN_API_TOKEN` |
| Your own domain and contact address in the app's messages | `VITE_PUBLIC_SITE_HOST` (host only), `VITE_CONTACT_EMAIL`. Unset, the build shows `example.com` placeholders |

No new plan, trial or Checkout starts unless `VITE_BILLING_ENABLED=true` is
set (what stays live with it off is in `server/DEPLOY.md`). With it on, a `GEMINI_API_KEY` gives new organizations a 30-minute trial, and
`TRIALS_ENABLED=false` turns that off; the other switches for a deployment
under abuse (`SIGNAL_ENABLED`, `SIGNAL_FAIL_CLOSED`, the rate-limit and
trial caps) are listed in `.env.example` and explained in `server/DEPLOY.md`.
Included time needs the Redis store as well as Supabase.

`supabase/config.toml` carries the hosted deployment's own values: `site_url`,
the `/console` redirect URL and the SMTP `admin_email` name `every-tongue.com`.
Change all three to your own origin and sender before `supabase start`, and
set the same Site URL and Redirect URL (`<origin>/console`, no trailing slash)
in your Supabase project's auth settings. Sign-up confirmation is on, so
accounts need working mail.

Auth mail (password reset, confirmation) is the templates in
`supabase/templates/`. `server/scripts/push-auth-mail.mjs` pushes those
templates and the SMTP settings from `config.toml` to the project that
`supabase link` selected; it needs `SUPABASE_ACCESS_TOKEN`,
`RESEND_SMTP_PASSWORD` and a sender domain verified in Resend. Edit
`admin_email` first, or it sends as the hosted deployment's address. `server/scripts/new-church.mjs` creates one operator
and one organization with `SUPABASE_URL` and `SUPABASE_SECRET_KEY`.

What each Stripe price is for, the webhook event list, Cloudflare's published
relay rate, and the order to apply migrations are written out in
[`server/DEPLOY.md`](server/DEPLOY.md). Prices recorded there, which apply only with billing on: self-serve
$29/month, managed $149/month, Event Pass $349 once plus $79 per language
beyond two, language-hours $50 for 10 language-hours. The TURN note there is
$0.05/GB after the first 1,000 GB in a month, with one listener roughly
20–30 MB an hour. Supabase, Vercel, Upstash, and Resend bill on their own
plans; this repo does not record those rates.

`DESIGN.md` is the design system. `PRODUCT.md` is who the operator is.

## Things worth knowing

- **Gemini Live is the only engine.** The default model (`gemini-4-live-translate`)
  is stable; `gemini-3.5-live-translate-preview` stays selectable in Settings.
  There is no second engine in this tree. The fallback is a person.
- **Audio is not written to disk or to the database.** It passes through the
  console on its way to Google and to the outputs.
- **The failure this is built around is silence nobody notices.** The console
  shows a meter, a gate, spoken-utterance counts, and an event log. Setup
  refuses to call an input working until the meter has seen signal.
- **A booth that also runs slides on this laptop should pair a remote**
  (Settings → Remote control, always on; click the blurred code to show it),
  so the console is not hidden
  behind the presentation for the whole session.

## Contributing

Issues and pull requests are welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md)
for running locally, the test gate, and pull request conventions. Report a
security problem privately, as [`SECURITY.md`](SECURITY.md) describes, not in
a public issue. Comments in the code explain why, especially where something
looks odd; a change that invalidates one should update it.

## Licence

[GNU Affero General Public License, version 3 only](LICENSE) (`AGPL-3.0-only`, as `server/package.json` declares). Copyright © 2026 Kyler
Kodinsky.

A church or an event can run this, change it, and self-host it. Section 13
is the part that is specific to a network service: if you run a modified version as a
service other people use over a network, you have to make your source
available to those users.
