# Deployment

## Domain

Treat the deployment's production domain (for example, `every-tongue.com`) as
load-bearing: it is the address encoded on printed QR codes and signage, so a
lapsed renewal or broken alias takes every listener's join URL with it.
Nothing user-facing should quote a `.vercel.app` fallback alias.

### The domain and address the app shows

The console and landing page name a site and a contact address in a few
sentences ("choose a plan at …", "write to …"). They come from two build-time
variables, not from source, so a self-hosted copy does not speak for this one:

| Variable | Production value | Unset |
|---|---|---|
| `VITE_PUBLIC_SITE_HOST` | `every-tongue.com` (host only, no scheme) | `example.com` |
| `VITE_CONTACT_EMAIL` | `hello@every-tongue.com` | `hello@example.com` |

They are read at build time, so a change takes effect on the next build. The
build does not fail when they are missing: it ships the placeholders. Set them
on Production and Preview in Vercel before merging anything that reads them.

## The testing site

`https://test.every-tongue.com` runs the same repository with nothing shared
with production, so a mistake there cannot reach a live room. That holds for
this address only: a preview deployment of the production project is not the
testing site.

| | Production | Testing |
|---|---|---|
| Vercel project | `church-translate-token` | `every-tongue-test` |
| Branch it deploys | `main` | `staging` |
| Supabase project | `every-tongue` | `every-tongue-test` (ref `stjvndyzwcwzyiaesivc`) |
| Room store (Upstash) | its own | `every-tongue-test-rooms` (pay as you go) |

It is a second Vercel project rather than a preview of the first, because
Vercel puts its login wall in front of previews and a phone cannot get past it.
The testing project builds `staging` only; other branches are skipped by its
Ignored Build Step.

**Trying a change:**

```sh
git fetch origin && git switch -C staging origin/staging
git merge origin/<feature-branch> && git push origin staging
```

`-C` matters: it drops whatever an old local `staging` still holds.

If the change has a migration, apply it between the merge and the push, from
`staging`: the CLI refuses when the database holds a migration the checkout
does not have. Do not follow its suggestion to "repair" one that is still in
use. Always name the testing ref. With a bare `--remote` the command goes
to the project the checkout is linked to, which may be production.

```sh
supabase db push --remote=stjvndyzwcwzyiaesivc --dry-run   # read the list, and the ref in its last line
supabase db push --remote=stjvndyzwcwzyiaesivc
```

When `staging` has collected abandoned work, the maintainer can reset that
branch to where `main` is. Nothing lives only on it. The testing database is
not reset by that: undo an abandoned migration by hand, and delete its row from
`supabase_migrations.schema_migrations` there, or later pushes are refused.

**How it is set up**, to check it or build it again:

- Vercel project from this repository: Root Directory `server`, Production
  Branch `staging`, Node 24, Deployment Protection at its default (it leaves the
  custom domain open), and the Ignored Build Step
  `[ "$VERCEL_GIT_COMMIT_REF" != "staging" ]`.
- Production variables there: `VITE_TEST_SITE=true`, `VITE_SUPABASE_URL`,
  `VITE_SUPABASE_PUBLISHABLE_KEY` and `SUPABASE_SERVICE_ROLE_KEY` of the testing
  Supabase project, `VITE_PUBLIC_SITE_HOST=test.every-tongue.com`,
  `VITE_CONTACT_EMAIL`, and the room store's URL and token.
- Previews of the production project use the testing room store: that project
  sets `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` for Preview only,
  and the code reads those before the `KV_*` pair. Never set them for
  Production, or live rooms move to the testing store.
- Supabase: enable `pg_cron`, then apply every migration. Auth: Site URL
  `https://test.every-tongue.com`, one redirect URL
  `https://test.every-tongue.com/console` with no trailing slash, signup
  confirmations on, 12-character passwords.

**How it differs from production:**

- `VITE_TEST_SITE=true` puts a "TEST SITE" tag on every page, the projected and
  printed QR code included, and keeps the site out of search engines. Set it on
  the testing project only.
- It has no custom mail sender, so Supabase delivers sign-up and reset mail
  only to members of the Supabase organization, two an hour. For anyone else,
  add the account in that project's Authentication → Users. If outside testers
  need to sign up themselves, give it the SMTP settings from
  `config.toml` in its dashboard, with a Resend key of its own. Leave its Site URL and redirect as above, and
  do not use `push-auth-mail.mjs` for it: that script goes to the linked project.
- Without `GEMINI_API_KEY`, paste a Google AI key in the console, as production
  organizations do. If you set one, use a key from its own Google project with a
  low spending limit, never production's.
- Without the two `CLOUDFLARE_TURN_*` variables, phones connect on most Wi-Fi
  and may not on mobile data.
- Supabase pauses a free project after a week without use. If sign-in on the
  testing site stops answering, restore it from the Supabase dashboard.

## Routes

- The **landing page** is the site root (`web/index.html`).
- The **operator console** is `web/console/index.html`, served at `/console`.
  The console being a directory means a bare `/console` has no trailing slash to
  resolve and would fall through to the landing page — the `rewrites` entry in
  `vercel.json` is what stops a volunteer typing the URL an operator read them
  over the phone and quietly getting the marketing site.
- The **listener page** is `/listen` (rewritten to `web/listen.html`). This is
  the URL a QR encodes and the one printed on a sign, so it is short on purpose:
  a shorter payload is a QR with fewer, larger modules, which is what gets
  scanned off a projector from the back of a room. `vite.config.ts` carries a
  dev middleware for the same path so local and production cannot diverge.

  **This route is why QRs used to lead nowhere.** `joinUrl` resolved
  `listen.html` *relative to the page*, and the console is served from
  `/console/index.html` — so the QR encoded `/console/listen.html`, a 404. It
  worked only from the bare `/console`, which has no directory to resolve
  against, so whether a congregation could join came down to which spelling of
  the console URL the operator had bookmarked. Fixed 2026-08-19; `joinQr.ts`
  builds from the origin now, and `joinQr.test.ts` pins all three spellings.

`vercel.json` is schema-validated and takes no comment keys, so explanations
live here.

## Security headers

`vercel.json` sets five response headers on every route. All of them are safe
in the sense that matters here: none can stop the app working.

- `X-Content-Type-Options: nosniff` — the browser trusts the declared type, so
  an asset mislabelled as text cannot be sniffed into a script.
- `Referrer-Policy: strict-origin-when-cross-origin` — a URL carrying a room
  code travels no further than our origin when a listener follows a link out.
- `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'`
  — the same rule for old browsers and new: no page elsewhere may frame the
  console or the listener page, so nobody can lay an invisible copy of the
  console over their own buttons. Nothing of ours is meant to be embedded; the
  QR goes straight to `/listen`.
- `Permissions-Policy: microphone=(self), camera=(), geolocation=(), payment=()`
  — the microphone stays available to our own pages, because the console
  captures the desk, and the three things this app never asks for are off.

**There is deliberately no `script-src` / `connect-src` policy.** A full CSP
has to name every source the console legitimately reaches, and getting one
wrong does not fail loudly — it silences a live service. For whoever revisits
this, the list is: `'self'`; `blob:` for the AudioWorklets the console loads
from generated URLs; `wss://generativelanguage.googleapis.com` for Gemini Live;
the `VITE_SUPABASE_URL` host over both `https:` and `wss:` for accounts and
settings sync; and the landing page's inline `<script>`, which needs a nonce or
a hash. Add one only with a service's worth of testing behind it, and start
with `Content-Security-Policy-Report-Only`.

## Credentials: bring-your-own-key only

**There are no server-side provider keys, and no operator passphrase.** As of
2026-08-19 every church runs on its own Google AI Studio account: the key is
saved in the operator's browser, selected by name in Settings → Account & key, and
goes straight to Google. Nothing about translation passes through us.
(Since 2026-11 there is one exception, described under "Included translation
time" below: `api/gemini-token.ts` came back for the trial and the paid plans,
on `GEMINI_API_KEY`. The account of what was removed that follows is the
history of the earlier design.)

Gemini Live Translate is the only engine as of 2026-08-20 — the OpenAI engine and
its whole channel layer are gone (see README for why). There is no `Engine`
setting any more, so nothing to configure here.

What that removed, and why:

- `api/client-secret.ts`, `api/gemini-token.ts`, `lib/churchAuth.ts` — deleted.
  They existed to mint credentials against *this deployment's* provider accounts.
- `churches.uses_builtin_keys` — dropped
  (`supabase/migrations/20260819200000_drop_builtin_key_entitlement.sql`). It
  gated an entitlement that no longer exists.
- The operator passphrase (`CONSOLE_PASSWORD`, `APP_BEARER_TOKEN`) — gone. It
  could not be revoked for one church without breaking every church, it spread
  by being read aloud to volunteers, and everyone holding it billed the same
  card. `Settings` now deletes the stale `operatorToken` value out of
  localStorage on load, because removing the code that reads a secret does not
  remove the secret.

**Env vars to delete in Vercel** (Production), if they are still set:

```
vercel env rm OPENAI_API_KEY production
vercel env rm GEMINI_API_KEY production
vercel env rm CONSOLE_PASSWORD production
vercel env rm AZURE_SPEECH_KEY production
vercel env rm AZURE_SPEECH_REGION production
```

`APP_BEARER_TOKEN` was already removed 2026-08-17: its value had been a literal
in the retired iOS client's `AppConfig.swift`, so deleting the variable is what
made any copy of it inert. Those sources are not in this repository.

The **Vercel Firewall rule** that limited `POST /api/client-secret` to 12
requests per five minutes can be deleted with the endpoint — it now guards a
route that returns 404.

`api/signal.ts` is the only function left, and it is deliberately
unauthenticated — it is reached by a congregant's phone that will never hold a
credential. Read the header comment there before changing its rate limit.

**Never put a credential in a source file.** `AppConfig.swift` held one, and the
only remedy was retiring the credential. Secrets belong in Vercel env
vars, in the gitignored `server/.env.local`, or in a run scheme's environment.

## Signalling store (Upstash Redis)

`api/signal.ts` needs one thing from the environment: a Redis store for the
few hundred bytes of WebRTC setup each phone exchanges with the console. It
reads the credentials under either pair of names —

```
UPSTASH_REDIS_REST_URL    or  KV_REST_API_URL
UPSTASH_REDIS_REST_TOKEN  or  KV_REST_API_TOKEN
```

— because the Vercel Marketplace integration injects Upstash under `UPSTASH_*`
or the older `KV_*` aliases depending on how the store was created, and a
function that accepted only one spelling would fail with a misleading
`not_configured` on a store that was provisioned correctly. Adding the Upstash
integration to the Vercel project (Storage → Upstash → Redis) sets them in
every environment; nothing else needs a value. Without them the function has
nowhere to put an offer and no phone can join, which from the room looks like
a dead QR.

## Permanent room codes belong to an organization

A permanent room code (Settings → Phones & QR code) is printed on a sign, so it is
not a secret. It is recorded against the organization that set it, in
`room_codes` (`supabase/migrations/20261111110000_room_code_binding.sql`), and
`/api/signal` asks whose a code is before any console takes a free room:

- A code bound to another organization is refused (`room_bound`). The console
  says so in Settings when the code is typed, and in the event log if a
  session tries to open it.
- A code nobody has bound — every random per-session code — opens as before.
- **Only `/api/signal` can bind a code** (`bind-room`, using
  `SUPABASE_SERVICE_ROLE_KEY`, which the function already has for included
  time). It refuses to bind a code another console is using, or took within
  the last 13 hours. A browser cannot bind a code by calling the database.
- A held room is never taken from its console, whoever the code is bound to.
  A second console waits, as it always has.
- An organization keeps the three codes its sessions opened most recently and
  the two it typed most recently without using.

The migration binds every permanent code already saved in exactly one
organization's settings. A code saved by **more than one** organization is
recorded as disputed: nobody owns it, nobody can bind it, and it opens for
whoever claims it, as it did before. After applying the migration, list them:

```sql
select code from room_codes where church_id is null;
```

and for each one decide whose sign it is, then

```sql
delete from room_codes where code = '…';
```

and have that organization enter the code in Settings again. The same two
steps move a code that the wrong organization bound first (an organization
locked out of the code on its own signs is told to write to hello@).

**Order: apply the migration first, then merge. Not the other way round.** The
migration alone changes nothing for the code already running. With the code
live and no migration, rooms still open (a database without the function
reads as "cannot say"), but nothing is protected, and every open room is
re-asked every two minutes — plan included, so a trial or pass that runs out
mid-service closes the room to new phones within minutes instead of at the
twelve-hour mark.

**One organization per church.** A code belongs to an organization, and there
is no invite flow: a church whose volunteers signed up separately is several
organizations, and only one of them owns the code. The others are told it
belongs to another organization and to write to hello@. The fix is by hand:
add the second account to the first organization
(`insert into memberships (user_id, church_id) …`) or move the code as below.

**Check it after deploying.** Nothing on a console distinguishes "checked"
from "could not check", so:

1. Signed in as one organization, type a new permanent code in Settings. It
   should save with no message, and
   `select * from room_codes where code = '…'` should show the row.
2. Signed in as a different organization (another browser profile), type the
   same code. It should be refused as belonging to another organization.
3. In Vercel's function logs for `/api/signal`, there should be no
   `room_code_status` or `bind_room_code` warnings. Either one means the
   check is failing open: every room still opens, and no code is protected.

The check fails open when Supabase cannot answer, like the plan check: an
outage on our side must not close a church's room. A room opened that way is
asked about again every two minutes, and given up if the code is another
organization's.

Not covered: a printed code that is not bound yet (saved while offline and not
used since) can be bound by whoever asks first while nobody is using it; and on
a room nobody holds, anyone can still publish a language menu (not answer a
phone).

## Venue wifi removed from stored settings

Until 2026-12-11 the console synced the venue wifi (`wifiSsid`,
`wifiPassword`, the password in plain text) in `console_config.config`, for a
second code on the printed QR sheet. That code is gone, and
`supabase/migrations/20261211120000_strip_console_wifi.sql` deletes the two
keys from every stored row. Nothing else in a row is touched.

**Order: safe either way, but apply it after the merge.** The build on `main`
before this change treats a missing wifi as "no opinion", so the migration
breaks nothing whichever goes first. But that build writes the wifi it holds
in a browser back into the row, so applying first only clears it until that
console's next sync. The new build deletes the keys from each browser on load
and never sends them.

**Then run it once more, about a week after the deploy.** A console tab left
open on the old build (a booth laptop nobody reloaded) can still write its wifi
back until it is reloaded. A second run clears whatever came back; running it
again is always harmless.

## Stored event log

The console's event log is kept with the organization's account, in
`console_events` (`supabase/migrations/20261122180000_console_events.sql`), so
a service can be read back after the laptop that ran it has been reloaded.

- The console holds every line in an outbox in `localStorage`
  (`web/src/lib/eventOutbox.ts`, one key per line under `eventOutbox.v1.<tab>`,
  written once and removed once sent; a tab takes over the lines of one that
  closed, at once if it closed normally and after 15 minutes if not) and sends batches through
  one database
  function, `log_console_events`. The browser has read access to its own
  organization's rows and no write access to the table at all.
- The function checks membership, takes at most 200 lines a batch and 5,000 a
  day per organization, cuts a line at 500 characters, and ignores a line id
  it already holds, so a batch sent twice stores once.
- Lines are kept 90 days. Past that, row-level security stops returning a line
  to the organization's members whether or not it has been deleted yet.
  Deleting happens in two places: an organization's old lines are removed
  whenever its console sends new ones, and a nightly `prune_console_events()`
  removes everyone's. **The nightly job needs `pg_cron`** (Database →
  Extensions). Enable it before applying the migration, which then schedules
  the job; without it, the lines of an organization that has stopped sending
  stay in the table (unreadable to its members, readable to the service role)
  until the job is scheduled by hand:

  ```sql
  select cron.schedule('prune-console-events', '17 4 * * *', 'select public.prune_console_events()');
  ```

- A line holds language names, audio device labels, room codes, connection
  states and error text. The console strips anything shaped like a key or a
  token before sending (`scrub`). No captions, no audio. Each feed's `live:` line
  names the model it opened.

**Order: either.** With the code live and no migration, the console keeps
working and its outbox keeps the newest 2,000 lines per laptop, retrying every
five minutes; they are sent once the function exists. With the migration and
no code, the table is empty.

Reading a service back, in the Supabase SQL editor (which runs as the service
role). The sessions an organization ran:

```sql
select c.name, s.session_id, s.started_at, s.ended_at, s.lines, s.errors
from console_sessions s join churches c on c.id = s.church_id
where c.name ilike '%your organization%'
order by s.started_at desc limit 20;
```

One session, in order:

```sql
select at, kind, message from console_events
where session_id = '…' order by at, seq;
```

Everything an organization's consoles wrote in a window, sound checks and
device warnings outside a session included:

```sql
select e.at, e.kind, e.session_id, e.message
from console_events e join churches c on c.id = e.church_id
where c.name ilike '%your organization%'
  and e.at between '2026-11-22 08:00+02' and '2026-11-22 14:00+02'
order by e.at, e.seq;
```

Operators read the same sessions in the console: Live → Event log → Past
sessions.

## Saved transcripts

Settings → Transcripts, off by default. The console keeps what each feed heard
and said in IndexedDB on that laptop (`web/src/lib/transcripts.ts`, database
`every-tongue-transcripts`) for 90 days. To look at one that is not shared, ask
the operator to download it. A session's transcript carries the same id as its
event log.

### Shared transcripts

A second switch, off by default, shares them with whoever runs the deployment
(`supabase/migrations/20261227120000_shared_transcripts.sql`). It is one
organization-wide consent, recorded in `transcript_consents` with who gave it,
when, and which wording they saw (`SHARING_WORDING` in `web/src/lib/account.ts`). A session is shared only if that consent was
in force at Go Live, and is sent after End Session, never while the console that
is sending has a session live.

- The database refuses a batch whose consent is not the one in force, a caller
  who is not a member, more than 200 lines a batch or 30,000 a day.
- Turning it off deletes everything the organization shared, in the same
  transaction. Deleting one transcript in the console deletes its shared copy,
  and the server refuses that session from then on.
- Lines are deleted after a year, on write and by a nightly
  `prune_shared_transcripts()` job. **Enable `pg_cron` before applying this
  migration**: the switch promises a year, and without the job an organization
  that stops sending keeps its lines past it. If it was applied without, enable
  the extension and schedule the job by hand:

  ```sql
  select cron.schedule('prune-shared-transcripts', '27 4 * * *', 'select public.prune_shared_transcripts()');
  ```

- No browser can read the table. Only the service role can.

**Order: either.** Without the migration the console hides the switch.

**If you export any of it**, the export is yours to delete when an organization
withdraws or deletes a session; the database cannot reach it.

**If the promise changes** (what is shared, why, who reads it, how long), raise
`SHARING_WORDING` and end every consent given for the old wording, so each
organization is asked again. In the SQL editor, after deciding whether what was
shared under the old promise is kept or deleted:

```sql
insert into transcript_consents (church_id, granted, wording)
select church_id, false, wording from (
  select distinct on (church_id) * from transcript_consents order by church_id, seq desc
) latest where granted;
```

These are people's words, often about their faith. Do not copy them into a
repository, a ticket or a public benchmark. The text was also written by
Gemini, and Google's API terms forbid using its output to develop a model that
competes with theirs: read them before training anything on it.

What each organization has shared, newest first:

```sql
select c.name, l.session_id, min(l.at) as started_at, count(*) as lines, array_agg(distinct l.language) as languages
from shared_transcript_lines l join churches c on c.id = l.church_id
group by c.name, l.session_id order by started_at desc;
```

One session, heard beside translated:

```sql
select at, language, role, model, text from shared_transcript_lines
where session_id = '…' order by language, at, seq;
```

## Phone relay (Cloudflare TURN, optional)

Phones hear the room over a direct connection to the console laptop. Guest
wifi that isolates clients (most hotels and conference venues) and phones on
cellular cannot make that connection, and without a relay they time out. With these two set, `api/signal.ts` (the `ice` action) hands relay credentials to any
verified room holder whose account has `room_access`, `paid_access`, or
`relay_enabled` (free trials included; fails closed on bad tokens or Supabase
outages; self-hosted deployments without Supabase use the caller address).
Phones never get credentials; the console's relay candidate is enough to reach
them:

```
CLOUDFLARE_TURN_KEY_ID
CLOUDFLARE_TURN_API_TOKEN
```

The relay bills this deployment's owner, so it is bounded: one credential set
per room (cached for 5 hours), six-hour credentials, at most 20 fresh successful
mints per verified account per day, and separate daily deployment caps (1,000
for paid/comped/self-hosted consoles and 200 for trial accounts, so trial
traffic never starves paying churches; failed Cloudflare calls roll back
quota). Set a spending alert in Cloudflare (Billing → Notifications) as well.

Create both in the Cloudflare dashboard under Realtime → TURN Server → Create.
ICE still prefers a direct path, so a network that works without the relay
never uses it. Pricing at the time of writing: $0.05/GB after the first
1,000 GB each month, and one listener is roughly 20–30 MB an hour. Unset, the
action answers `null` and everything behaves exactly as before.

The relay fixes reach, not scale: the console still sends one stream per
phone and still caps the room at 40 (`MAX_LISTENERS`). Phone 41 is told the
room is full. Past that needs an SFU.

## Included translation time (trial, Event Pass, Managed)

An organization without its own Google key can translate on the deployment's
key, drawing on a balance in `churches.translation_seconds` (seconds of
one-language translation; an hour in two languages is 7,200). For each session
the console asks `api/gemini-token.ts` for a one-use token; the server takes up
to 10 minutes from the balance **up front, with no refunds**, and mints a token
that stops working when that slice ends. Google cannot revoke a token early, so
any refund would trust a console to stop using a token that still works. Ten
minutes is Gemini's own connection lifetime, so continuous use is charged
almost exactly; a session ended early costs the rest of its slice at most. The
only refund is automatic and server-side: a slice taken when no token could be
minted.

Every new organization gets a 30-minute trial on its first session (counted
per language: 30 minutes in one, 15 each in two), at most 50 new trials a day
across the deployment. When fewer than 20 minutes remain, each new session
writes how much is left to the console's event log.

Needs, in Vercel (production):

```
GEMINI_API_KEY              the owner's PAID Google AI key (free-tier keys train on the audio)
SUPABASE_SERVICE_ROLE_KEY   the Supabase SECRET key (sb_secret_…; legacy service_role also works). Writes the balance; never sent to a browser
```

plus the `VITE_SUPABASE_*` pair and the Upstash store already used elsewhere,
and the migration `supabase/migrations/20261108170000_translation_balance.sql`.
Anything missing answers 501 and the console says included translation is not
set up, once, instead of retrying.

Selling time, in the Supabase SQL editor. Names are not unique and members can
rename themselves, so find the organization's **id** first and credit by id:

```sql
select c.id, c.name, c.translation_seconds, u.email
  from public.churches c
  join public.memberships m on m.church_id = c.id
  join auth.users u on u.id = m.user_id
 order by c.created_at desc;

-- Event Pass: 8 hours in 2 languages
update public.churches set translation_seconds = translation_seconds + 57600 where id = '<id>';
-- Managed month: 25 hours in 2 languages (50 language-hours)
update public.churches set translation_seconds = translation_seconds + 180000 where id = '<id>';
```

An organization with its own key selected always uses that key instead.

Normally Stripe does this (next section); the SQL above is for a sale made
by hand, such as an invoice paid by bank transfer.

### Switches for a deployment under abuse

All optional. Unset, behaviour is the default described above and in
`api/signal.ts`.

| Variable | Effect |
|---|---|
| `TRIALS_ENABLED=false` | No new trial grants. Paid time still works. |
| `TRIALS_PER_DAY` | Daily trial cap (default 50). A positive whole number; `0` or anything else is ignored and the default stays, so use `TRIALS_ENABLED=false` to stop trials. |
| `GEMINI_TOKEN_RATE_LIMIT_MAX` | Requests per address per minute to `api/gemini-token` (default 120). |
| `SIGNAL_ENABLED=false` | No NEW phone rooms. A room a console already holds keeps running. |
| `SIGNAL_FAIL_CLOSED=true` | A new room is refused while Supabase cannot say whose the code is. Held rooms stay. |
| `SIGNAL_RATE_LIMIT_MAX` | Requests per address per minute to `api/signal` (default 2400). A whole congregation is one address: read the header of `api/signal.ts` before lowering it. |

## Billing is off by default

Every Tongue is free and open source first (decided 2026-12-05). Everything
below about plans, trials and Stripe is switched off unless the deployment
sets:

```
VITE_BILLING_ENABLED=true
```

One variable for both sides: the console reads it at build time and `api/`
at run time, so a change needs a redeploy and the two never disagree. With
billing **off**:

- **Phone rooms** need a sign-in to an organization where the deployment has
  accounts (Supabase), and no plan. `room_access` is not read. Without
  accounts, as before, nothing is asked.
- **The relay** (`ice`) is open to every member, counted in the trial bucket
  (200 fresh sets a day across the deployment, 20 per account), unless the
  organization has `relay_enabled` or `paid_access`.
- **No trial** is granted on the deployment's Gemini key. Time already on an
  organization (`translation_seconds`, granted by hand) is still spent, so
  nobody loses what they have.
- **`api/billing`** refuses checkout (501). The customer portal still opens,
  and the console keeps **Manage billing** for an organization that has a
  Stripe customer, so a subscription from before can be updated or cancelled.
  No plan line, chooser or other billing button is shown.
  `api/stripe-webhook.ts` is unchanged: it still acts on Stripe's signed events
  if Stripe is set up.

**Subscriptions already in Stripe keep renewing.** Turning billing off does
not cancel or refund anything, and the webhook keeps granting what they pay
for. The console tells such an organization its subscription is still active
and keeps Manage billing for it, but cancelling (and telling those customers)
is done by hand in Stripe, never from a session. Until then, keep
`VITE_BILLING_ENABLED=true` on Production if you would rather nothing changed
for them.

No migration is involved either way: the billing columns and functions stay
in the database, unread while billing is off.

For running a copy without Vercel at all, see
[`docs/SELF-HOSTING.md`](../docs/SELF-HOSTING.md) and `selfhost/serve.ts`.

## Billing (Stripe)

What each plan gives, and how it is enforced:

| Product | Price | Gives |
|---|---|---|
| Self-serve (`byok`) | $29/month | Phone rooms, remote, sync. Translation on the organization's own key |
| Managed (`managed`) | $149/month | The same, plus 50 language-hours added on each paid invoice (unused hours stay) |
| Event Pass (`pass`) | $349 once, +$79 per language beyond two | Phone rooms for 30 days, plus 8 hours per language |
| Language-hours (`hours`) | $50 once | 10 more language-hours, for anyone |
| Trial | free | Phone rooms for 14 days from signup while the 30 included minutes last |
| `comp` | set by hand | Everything. Granted manually via SQL (see "By hand" below) |

**Opening a phone room is what a plan pays for.** Translation on an
organization's own key goes from the browser straight to Google and never
through this server, so taking a free room (`api/signal.ts`, `roomAccess`)
checks `room_access`, while the TURN relay (`action: "ice"`) is open to every
verified room holder (trial included) when `CLOUDFLARE_TURN_KEY_ID` and
`CLOUDFLARE_TURN_API_TOKEN` are set. Both `room_access` and `paid_access` are
Postgres functions in `supabase/migrations/20261111100000_billing.sql`, read by
the console too.

A room already held is checked again only after 12 hours, so billing never
interrupts an event, but a console left polling cannot take new phones past
its plan. A
Supabase outage lets a well-formed sign-in open a room rather than refusing an
event. Translation to the desk outputs needs no plan; that is the honest limit
of enforcing anything in a browser.

`api/billing.ts` starts Stripe Checkout (or the customer portal) for the
signed-in organization. `api/stripe-webhook.ts` is the only thing that grants
anything, on Stripe's signed word:
- it re-reads each subscription from Stripe;
- every grant is keyed (Checkout session, invoice), so a repeated delivery
  changes nothing;
- a full refund or a dispute of a pass or hours pack takes the grant back:
  that pass's own 30 days (a second pass bought on top keeps its days) and its
  hours, as far as the balance still holds them (hours are one pool);
- two deliveries handled at once cannot undo each other: each write carries
  when its read of Stripe was made, and an older one is ignored;
- a second live subscription for one organization (two checkout tabs) is
  cancelled at once. Its first payment needs refunding by hand: the Vercel
  log says `[billing] cancelled duplicate subscription …`. The organization's
  Stripe customer is always the kept subscription's, so Manage billing opens
  the right account;
- a comp organization is never overwritten, and its subscription is never
  cancelled for it: the log says `[billing] org … is complimentary but
  subscription … is still active`.

When a held room's 12-hour re-check is refused (the plan, pass or trial ended
while the console stayed open), new phones cannot join but the phones already
listening, and a paired remote, stay connected until the console stops.

### Setting it up

1. In Stripe, create the products as **prices** and note each price id
   (`price_…`): Self-serve $29 monthly, Managed $149 monthly, Event Pass $349
   one-time, Extra language $79 one-time, 10 language-hours $50 one-time.
2. Webhook (Developers → Webhooks → Add endpoint):
   `https://every-tongue.com/api/stripe-webhook`, events
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `customer.subscription.created`, `customer.subscription.updated`,
   `customer.subscription.deleted`, `invoice.paid`, `charge.refunded`,
   `charge.dispute.created`. Copy its signing secret.
3. Customer portal (Settings → Billing → Customer portal): allow updating the
   payment method, viewing invoices, and cancelling **at the end of the
   period**. Do **not** allow switching plans (see below).
4. Failed payments (Settings → Billing → Subscriptions and emails → Manage
   failed payments): after all retries fail, **cancel the subscription**. Phone
   rooms stay open for 7 days from the first failure either way, even if the
   retries end sooner; "leave as past due" would leave the plan on file
   looking alive.
5. In Vercel (production):

```
STRIPE_SECRET_KEY            sk_live_… (sk_test_… on a preview to try it first)
STRIPE_WEBHOOK_SECRET        whsec_… from step 2
STRIPE_PRICE_BYOK            price_…
STRIPE_PRICE_MANAGED         price_…
STRIPE_PRICE_PASS            price_…
STRIPE_PRICE_PASS_LANGUAGE   price_…
STRIPE_PRICE_HOURS           price_…
```

6. Apply the migration (`supabase db push`) **before the code that reads it is
   deployed** — that is, before the billing pull request is merged, because a
   merge to `main` deploys. In the other order every console is refused its
   phone room (`no_plan`) until the migration lands: the server asks for
   columns the database does not have yet. The migration on its own changes
   nothing for the code already running.

Changing a price later: create the new price, put its id in Vercel. Existing
subscribers stay on the old one and are still recognised (by the product
written at checkout).

### By hand

Find the organization's **id** first (names are not unique):

```sql
select c.id, c.name, c.plan, c.plan_status, c.translation_seconds, u.email
  from public.churches c
  join public.memberships m on m.church_id = c.id
  join auth.users u on u.id = m.user_id
 order by c.created_at desc;
```

An Event Pass or hours sold outside Checkout (a Stripe invoice, a bank
transfer): grant it with a key you will not reuse, such as the invoice number.
The function refuses the same key twice.

```sql
-- Event Pass, 3 languages: 3 x 8 hours, rooms for 30 days
select public.billing_grant('manual:INV-0001', '<id>', 3 * 8 * 3600, 30);
-- 10 language-hours
select public.billing_grant('manual:INV-0002', '<id>', 36000, 0);
-- take one back (refund). Returns false for a key that was never granted,
-- so a typo cannot pass for a refund.
select public.billing_revoke('manual:INV-0001');
-- take back a refunded or disputed Managed month's 50 hours (the invoice id
-- from Stripe; the webhook does not, since subscription refunds are your call)
select public.billing_revoke('invoice:in_…');
-- comp: cancel any subscription they have in Stripe FIRST (it would keep
-- billing; the webhook leaves a comp organization's subscription alone)
update public.churches set plan = 'comp', plan_status = 'active' where id = '<id>';
```

A dispute you later win stays taken back: grant it again under a new key
(`manual:won-<dispute id>`).

Switching plan mid-month (the console sends them to hello@): in Stripe, open
the subscription → Update subscription → change the price, with proration
(the webhook brings the subscription's recorded `product` up to date). For
Self-serve → Managed, also grant the rest of the month's hours by hand,
roughly `50 × days left / 30` hours. Self-serve customers can't do this
themselves on purpose: a switch back and forth would otherwise collect a
month's hours each time.

## Church accounts (optional)

Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` (Production) to
switch accounts on. Unset, the console behaves as it always has — local
settings, local key — and the sign-in door never appears. These are build-time
Vite variables, so changing them needs a redeploy, and both are safe to expose:
every table the publishable key reaches is behind row-level security.

Since the built-in key was removed, an account buys a church exactly one thing:
its console setup follows it to another laptop. It grants no access to anything
of ours, because we hold nothing a church needs — which is why the sign-in door
still has a way past it.

**The API key is not synced with the settings, and never will be** — that blob
is plaintext in `console_config`, and a table of provider keys is what an
attacker with read access would come for. Since 2026-08-31 a church can opt in
separately: Settings → Account & key → *Keys on other machines* seals them in the
browser under a passphrase the church chooses and stores only the ciphertext,
in `console_keys`. We cannot open it. There is no recovery — a church that
forgets the passphrase pastes its key again, which is exactly where it stood
before the feature existed.

Worth saying out loud when onboarding someone: if they skip it, a volunteer on
a fresh laptop still gets every setting back except the key.

Schema lives in `supabase/migrations/`; onboard an organization manually with
`server/scripts/new-church.mjs` and the project's `sb_secret_` key (never in
the repo, never in Vercel).

## Account email (Resend)

Auth mail goes out over Resend from `hello@every-tongue.com`, styled to match
the listener page's Paper palette. Templates are in `supabase/templates/`
(see the `_README.md` there); subjects and SMTP settings are in
`supabase/config.toml`.

Supabase's default sender is `noreply@mail.app.supabase.io` — unrelated to the
domain the church signed up on, and unauthenticated against it. The consequence
that matters is not that it looks generic: it gets spam-filtered, so an operator
locked out of the console never receives the reset, and nothing on our side
shows that it happened.

**Setup, in order — mail does not deliver until DNS verifies:**

1. Add `every-tongue.com` as a domain in Resend (resend.com → Domains).
2. Add the DKIM, SPF, and DMARC records Resend shows, in Vercel → Domains →
   `every-tongue.com` → DNS. The domain is registered *and* nameservered at
   Vercel, so this is the one place to put them.
3. Wait for Resend to report the domain verified before testing. An unverified
   domain does not soft-fail; it refuses to send.
4. Create an API key (`re_…`), then set it in both places:
   - Hosted project: Supabase dashboard → Authentication → Emails → SMTP, using
     the host/port/user in `config.toml`.
   - Locally: `RESEND_SMTP_PASSWORD=re_…` in the gitignored `server/.env.local`.
5. Send yourself a password reset from the console's sign-in door and read it on
   a phone. Check the sender, that it did not land in spam, and that the button
   works — the link is the one thing a template cannot be wrong about quietly.

Signup confirmations are **on** (`enable_confirmations = true`) since
2026-11-08, and must stay on: every new organization gets 30 minutes of
translation on the owner's Gemini key, and a confirmed email is the barrier
against farming trials with throwaway accounts. The reasoning is next to the
switch in `config.toml`.

### Two things to know before touching this

**`supabase config push` overwrites the hosted project's ENTIRE auth config**
with `supabase/config.toml`, not just the parts you edited. Most of that file is
still the CLI's default template. `site_url` was `http://127.0.0.1:3000` until
2026-08-20 — pushing it would have pointed every reset link in every email at a
port on the recipient's own laptop. It is corrected now, but read the whole
`[auth]` block before pushing, and prefer setting SMTP and templates in the
dashboard until someone has audited the rest.

For the mail setup specifically there is a narrower tool:
`SUPABASE_ACCESS_TOKEN=sbp_… node scripts/push-auth-mail.mjs` diffs SMTP, the
templates, their subjects and the password minimum against the hosted project
and pushes only those with `--apply`. It takes the Resend password from
`RESEND_SMTP_PASSWORD` (environment or `server/.env.local`) and everything else
from `config.toml`. SMTP is pushed first, in its own request, because Supabase
refuses template changes on a free-tier project that still uses its default
sender. On 2026-09-03 the hosted project was found in exactly that state —
stock recovery email, 6-character minimum, no custom SMTP — so the templates in
this repo had never been applied.

**The reset and confirmation emails are reachable; the other two are not.**
"Forgot your password?" on the sign-in door sends `recovery.html` (added
2026-08-20), and creating an account sends `confirmation.html` (confirmations
are on since 2026-11-08). The other two are unreachable from the console:
there is no invite or
change-email flow in the UI. An admin can still send an invite or a reset from
the Supabase dashboard, and those use these templates.

**The reset link depends on the redirect ALLOW LIST, not on Site URL.** Set both
in the dashboard under Authentication → URL Configuration:

- **Site URL:** `https://every-tongue.com` — an origin, no path. The field will
  not accept a path (tried 2026-08-20).
- **Redirect URLs:** `https://every-tongue.com/console` and
  `http://localhost:5173/console`.

`Account.sendPasswordReset` always passes an explicit `redirectTo` of
`<origin>/console`, and Supabase honours it when it matches the allow list
exactly — so the allow list is what makes the flow work. Remove `/console` from
it and every reset link silently falls back to Site URL, landing on the landing
page, which never runs the auth code.

The match is exact, so the entry must have no trailing slash: the console builds
the URL from `location.origin`, which is why it is unaffected by whether the
operator opened `/console`, `/console/`, or `/console/index.html`.

A link Supabase generates ITSELF — a dashboard-sent invite or reset — carries no
`redirectTo` and falls back to Site URL, so it lands on the landing page and its
session is dropped. Nothing in the product does that today.

## Project and deploys

- One deploy ships three things: the **landing page** at the site root, the
  **operator console** at `/console`, and `api/signal` under `api/`.
  `npm install` before deploying so the build has Vite.
- **`server/lib/` is gone**, along with the last function that needed shared
  code. `api/signal.ts` is self-contained by necessity: every file under `api/`
  builds as its own function, so a helper module without a handler breaks the
  bundle.
- Local console dev: `npm run dev` (Vite on :5173). `/api/*` is proxied only
  when `VITE_DEV_API_TARGET` names a target (a local `vercel dev`, usually
  `http://127.0.0.1:3000`); unset, nothing is proxied and the phone room, the
  remote, included time and billing answer 404 locally. It never forwards to a
  hosted deployment by default. The translation engine needs no proxy, because
  an organization's key reaches Google directly from the browser.
- **Root Directory must be `server`** (Vercel → Settings → Build & Deployment).
  The app is not at the repo root, and CLI deploys running from `server/` made
  that implicit. Connecting the Git integration on 2026-08-03 introduced a second
  deploy path that built the repo root instead, found no `package.json`, produced
  an empty output, and took production to a 404. Git deploys need the folder
  declared; CLI deploys never did.
- Merging to `main` deploys production automatically. A push that fails to build
  can leave an alias pointing at a broken deployment even after a rollback —
  re-point it with `vercel alias set <deployment-url> <your-domain>`.
- Manual redeploy: `cd server && vercel deploy --prod`
- **Deployment Protection must stay off for Production.** With Vercel SSO on,
  the console, the listener page, and `/api/signal` all 302 to `vercel.com/sso-api`
  for anyone not signed into the Vercel account — which is every congregant. This
  blocked church access once already (2026-08-17) and looks exactly like a
  DNS or build problem from the outside.
- `POST /api/signal` rate-limits itself in code (2400 requests per address per
  minute, fails open) rather than through a Firewall rule. The number has to be
  read next to the polling rates it governs — **an entire congregation is one
  address**, so a limit tuned for a single visitor would silence listener audio
  for a whole church. Do not lower it without re-reading the arithmetic in
  `api/signal.ts`.
