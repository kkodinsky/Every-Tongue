# Design — The Living Word

One idea carried by every web surface: **the translation itself is the
interface.** The live words — a sermon becoming Russian and Estonian in real
time — are the headline; chrome, meters, and routing support them. Adopted
2026-08-11 (Ember temperature) after a three-voice design consultation,
replacing the machined-chassis system: the chassis celebrated the equipment,
and equipment is inert. Competitors in this category show waveforms and
stock photos; nobody shows the miracle. We do.

## Product context

- **What this is:** CLT-1 — real-time AI sermon translation run from a
  church's own sound desk. Operator console (booth laptop), remote surface
  (the booth's own phone or tablet, paired to that console), listener page
  (congregants' phones), landing page (persuades event organizers and churches).
- **Who it's for:** volunteer AV techs (console), congregants including
  elderly non-technical listeners (listener page), event organizers and church
  decision-makers (landing).
- **First impressions to earn:** console — "a serious live instrument, and
  it's alive"; remote — "this is that instrument, in my hand"; listener —
  "it already speaks to me"; landing — "wait, it's doing it right now."

## Typography

Three self-hosted families in `server/web/public/fonts/` via `/fonts/fonts.css`:

- **Source Serif 4** (variable upright, optical sizing `opsz`, weights 200–900) — *the
  Voice.* Carries all spoken words across the product: console and remote
  captions, live listener captions and greeting, sign-in poster, and the landing
  demo. Use native system faces where a listener's script needs them.
- **Golos Text** (400/500/600) for controls, prose and the landing headline.
- **JetBrains Mono** (400/600) — *the Meter.* Telemetry only: clocks, room
  codes, dBFS, silkscreen microlabels, log lines. Tabular numerals wherever
  digits change. Mono never carries prose or spoken language.

(IBM Plex Mono and Barlow Condensed remain on disk for the internal test
rigs — `broadcast.html` / `background-audio-test.html` via `spike.css` —
but appear on no congregant- or operator-facing surface.)

## Color

Two grounds, one world. Ember is the temperature of *light*, never of walls.

**Paper (the listener page in light mode):** ground `#fbf7ee→#f3ebd9`,
surface `#fffdf6`, ink `#201c16`, secondary text `#706858` so notes stay
legible even over the deeper end of the gradient, hairlines
`#e6dcc7`/`#d5c9ae`.

**The listener page follows the phone.** It is the only surface read in
lighting we do not control, so it carries both grounds and switches on
`prefers-color-scheme` — no toggle to hunt for mid-service. Dark ground
`#121317→#0c0d10`, surface `#1a1c20`, ink `#eae7de` (softened off the
console's `#f0efe9`: long serif lines halo against pure white on black).
The listener shares the console's lamp `#ffc875`, amber `#f0b429` and
failure red `#e0654e`.
The failure pill's ink follows it (`--danger-ink`): white on `#e0654e` is 3.42:1,
so in the dark the pill carries a warm near-black `#1a0c09` (5.58:1) — the pill
is lit red on both grounds; only the ink changes.
A dim sanctuary makes a paper-white phone light up the faces around it; a
bright morning service makes a dark one unreadable. Both are real, so the
page answers to the device rather than to us. **The console does not follow
suit** — its whole state language is light against neutral (lit lamps, glow,
unlit dots), and on a white ground lamp gold reads at about 1.5:1 and stops
meaning "lit" at all.

**Primary entry actions** use the landing page’s `--flame-strong` `#c9451f`
with white text (4.82:1). This includes sign-in, pairing and Start listening.
Use bright `--flame` for focus rings and the caption caret. Keep the operating
controls in their state colors, including gold for Go Live. Use the logo’s
middle gold `#f8b94d` with dark ink on the next setup action and Turn sound on.
Keep the lighter `#ffc875` for live indicators.

**Graphite (console, remote and landing page)** comes from
`server/web/src/palette.css`. The ground is `#0a0b0d`, panels are
`#121417` and `#181b1f`, and wells are `#060708`. Hairlines use white at
8% and 14%. Ink is `#f0efe9`, secondary ink `#d2cfc7`, muted `#a4a198`
and dim text `#8f8c83` (5.14:1 on the lighter panel). Reserve dim rules
for unlit indicators. The landing demo and listener share phone surface
colors. The console and remote share panel shading in `src/tokens.css`.

**Signals (encode state, never decoration):**

- **Lamp `#ffc875`** — the live state is candlelight, not broadcast green:
  LIVE tally, armed transport, ok-dots, meter's healthy range, room code.
- **Flame `#e4572e`** — focus rings, the caption caret and checkbox accent.
- Caution is amber `#f0b429`. Failure text on dark backgrounds is `#e0654e`.
  Use `--danger-fill` `#bb342f` for a red tally with white text.
  Every state color is paired with a word.

Radii: 6px controls / 10px cards on the console; 12/16–18px on the paper
surfaces. Depth: console keeps edge-light + inset wells; paper surfaces may
carry soft warm shadows (`rgba(32,28,22,…)`).

## Motion

Response and state reporting only — nothing loops, nothing idles, nothing
moves unless it reports. One critically-damped curve
`cubic-bezier(0.22,1,0.36,1)` with three durations: press 70ms (on
pointer-down, never on release; `scale(0.98)`, spring-back on release),
state 200ms (a lamp igniting into its new color, then holding still),
surface 240–260ms (screens, panels, banners, overlays materialize with a
short rise; disclosures unfold via `interpolate-size`).

**The signature:** the ember caret — a breathing flame bar at the head of
the still-arriving caption phrase (`.captions .open::after`). It exists only
while the engine is mid-phrase; the empty state (`.placeholder`) never
carries it. `prefers-reduced-motion` collapses every duration to instant
(state still lands through color, words, light); `prefers-reduced-transparency`
solidifies the console masthead.

*(The public landing page at `/` is the single intentional exception to
strictly zero ambient motion: it uses animated 3-curve atmospheric ember waves
drifting gently behind the headline, a scroll-linked 3D stage settle,
travelling signal-path packets and single-shot scroll reveals, all grounded in
the same curve and frozen or disabled under `prefers-reduced-motion`. The
operating surfaces — console, remote, and listener — stay strictly
zero-decoration-motion.)*

## The gate (`src/ui/screens/gateScreen.ts`, Enter)

The door the console opens behind, once a deployment has accounts configured:
one centred chassis card on the graphite ground, masthead and footer hidden —
an operator who is not through yet should not be reading the nav of an
instrument they cannot reach. Sign in / create an account, or, for an account
that has none, name the church; an inline `Forgot your password?` link sits
beside the Password label, and the password reveal control shows an eye icon
with `sr-only` `"Show"`/`"Hide"` state text. The other half previews one Source
Serif 4 headline in three languages (with a flat 2px active tab bar) above a
static version of the atmospheric ember wave. Changing the sample leaves all
form fields alone. Stack the two halves on narrow screens.

Since 2026-11-08 it is a **wall**. Until then a quiet local path, *"Use this
console without an account"*, let a church run on its own key with no account.
Self-serve is a paid plan now, and the plan, the trial and included time all
hang on the account, so there is no way around the door. Under the card, one dim
line says what a new organization gets: 30 minutes of translation to try it.
(Since 2026-12-05 billing is off unless a deployment turns it on. The door is
still a wall where there are accounts, and the dim line then says the console is
free and runs on the organization's own Google AI key.)
"Create an account" checks the fields before anything is sent — Supabase answers
an empty form with "Anonymous sign-ins are disabled", which tells an operator
nothing.

No step of the door is a dead end. Both "Check your email" notices — after a
reset link, and after signing up on a deployment that confirms addresses —
carry "Back to sign in"; the confirmation is a notice in the card's own voice,
not the red error line; and an organization that could not be created says why
on the naming step, where the operator still is, rather than dropping them at
a sign-in form they have already passed.

**One exception: the wall never comes up on its own over a running session**
(since 2026-11-11, `src/ui/door.ts`). If the account is lost while feeds are
translating — a sign-in the service refuses to refresh, a sign-out in another
tab — the console keeps the tally and End Session on screen and shows a warn
banner above the instrument: what stopped working (included time, room
hosting), and a "Sign in" button that opens the door when the operator chooses
to. Under the door, "← Back to the live session" returns. It is not a way
around the door: no session can be STARTED without an account, Sign out is
disabled while one is open, and a session already running on included time
stops at its next reconnect until someone signs in. The banner is the existing
`.banner.warn`; no new component, colour or motion.

## The walkthrough (`src/ui/tour.ts`, Learn)

The first hour, for someone who has never seen this. It dims the console, cuts
a lamp-gold ring around **one real control** — or around the one section, when
the lesson is the section itself: the languages step rings the whole feed
list with its add button and cost line, because the thing being taught is
that each language is a feed and each feed is paid for; the phones step rings
the Phones & QR code section, since there is no switch left to ring; and the key step
rings the whole Account & key section because the key and its backup belong
together — and puts a card beside it: Skip / Back / Next, and a step count. Steps run in signal order: key,
languages, sound in, the meter, sound out, the tone, phones.

It points at the actual Settings controls rather than reproducing them, and
the highlighted control stays live and clickable. A tutorial that builds a
second interface teaches the second interface; this one teaches the console,
and when it ends the operator has already used every control they need.
Targets are marked `data-tour` on the real elements. A target that is present
but not laid out (the audio fields before microphone access is granted — the
state a fresh console is actually in) counts as absent: the card centres
rather than ringing nothing.

Steps already satisfied are pruned, so a half-configured church is not marched
past its own working setup. It starts itself once per machine, only on a
console with no credential, and only after the gate — an operator still
signing in has not arrived yet. `Setup → Walk me through setup` reopens it,
because the next volunteer is not the one who was walked through it.

**This is not the Setup screen's job.** Setup answers "is this console ready?",
asked every Sunday by someone who knows the words. The walkthrough answers "I
have never seen this, what do I do?", asked once. One screen doing both served
neither.

## Operator console (`server/web/console/index.html`, Operate)

Neutral graphite, max 1600px, sticky translucent masthead (blur chrome the
instrument scrolls under, hairline fading at its ends). The Live screen is
a transmission map, top to bottom:

1. **Status band** — the commanding field: tally lamp, 64px JetBrains Mono
   clock (dim 38px at standby, warm glow when live), listeners mini-readout,
   transport pinned right. GO LIVE arms in lamp gold; End Session in warm
   red; failure turns the band's keyline red and prints its reason in the
   band.

   While a session is open the band **says what is happening in one
   sentence** (Golos 19px, `lib/consoleView.sessionHealth`): "English and
   Russian are being spoken.", "The speaker is talking.", "Waiting for the
   speaker.", "Translation is on hold." Source and targets drop to the dim
   mono line under it; at standby they are the band's only text, as before.
   The worst thing is said first, and nothing is claimed that was not
   measured:

   - **Red:** a feed has stopped (tally `FAILED`); or, tally `SILENT`:
     - "Russian is translating, but no audio is coming out." — its translated
       text advanced in 6 seconds with no audio behind it. That cannot be a
       pause, a song, or deliberate silence.
     - "Russian has been silent through 2 min of sound on the input." — the
       count of sound since the feed last produced audio has reached two
       minutes, and nothing came back. A dead engine must not sit in
       amber for a service. The accepted cost is a red on a healthy feed
       through any stretch with two minutes of sound it does not translate: a
       song, a video, a passage in the feed's own language. Hold prevents it,
       but Hold holds every feed, so with two languages it cannot quiet one
       while the other works. There is no per-feed remedy.

     A silent feed is said ahead of a hold or another feed's reconnect.
   - **Amber, tally `QUIET`:** "Russian has been quiet for 24s, and the input
     has had sound." — 20 seconds of sound with nothing back. Not yet called
     a failure, because the console cannot tell why: music through the desk,
     an interpreter in the room, and speech already in the feed's own
     language all look like this. The number is the time since the feed's
     last audio, which only grows; the count of sound is not printed for an
     amber, because a silence can set it back.
   - The counts run **from the feed's last audio**. A preacher's pause does
     not reset them and neither does a reconnect — a dead feed that
     reconnects is the same dead feed. Audio clears them, and a hold. Until
     red is reached, 30 seconds of unbroken silence on the input **sets back
     the progress toward red** — to nothing if the feed was not yet called
     quiet, to the quiet threshold if it was — so that a cough and a door
     across fifteen quiet minutes do not add up to two minutes of sound. Once
     a feed is amber, then, a silence leaves it 100 seconds of sound from
     red, not 120. An
     amber is not withdrawn by a silence, and a red is cleared only by audio
     or a hold. One rule for every feed, one that has not spoken yet included.
   - With nothing measuring the input, only the clock is left: a feed quiet
     past 30 seconds is named, in amber, and the tally stays `ON AIR` — on the
     clock alone every prayer would light the lamp. **Nothing turns red on
     this path.** It is reached when the browser refuses an audio context or
     the capture has ended. A slowed timer is NOT this path: the probe
     still reads, and a slow tick's sound or silence is weighed by the time
     it stands for, up to ten seconds. That is a guard, not the expected
     case — measured 2026-11-16 on Chrome 157/macOS, a hidden background tab
     capturing Chrome's fake microphone kept its one-second timer for eight
     minutes, while a control tab without capture was slowed to once a
     minute.
   - Otherwise it says only what was measured: "The input has sound." (a
     level is sound, not a speaker), "Waiting for the speaker." when the input
     is under the gate, "On air." when nothing is measuring.

2. **The live workspace** pairs the **Loom** (left column above `1080px`) with the
   **Signal Rail** (right column above `1080px`) inside a unified ET-1 chassis:
   - **Captions** occupy the Loom. The overview keeps the latest speaker phrase
     and stacked lane headers above the words per feed on the same screen. The
     speaker phrase stays in memory at the desk and is cleared at stop. Switch
     views with compact `.caption-pills` (`All` + one pill per language). Use
     Source Serif 4 (`opsz`) for live translations and speaker text, with an
     ember caret on the open phrase.

   A feed a *congregant* started (see Listener page) wears the same tile in
   ENGINE, with the same state word and count, and names its route as
   `on request · phones` where a configured feed names its channel. It is a
   real billed session, so it appears in the same place the operator already
   reads sessions — never in a panel of its own.
3. **The rail** — the whole signal path in one dense strip beside the Loom,
   three sections in signal order: INPUT & OUTPUT (36-segment VU meter in a
   well over a printed dBFS ruler, machined `--pct` gate fader and live output
   volume with dB readout) · AUDIO ACTIVITY (the shared 3-minute 36-bar
   clock, engine name and key) · LISTENERS (count,
   room code in lamp gold, QR plate + Show big; an amber line when phones
   report they cannot hear). Phones are always on (2026-12-11): Go Live opens
   the room, and while it is open the card carries a quiet **Close room**
   (`button.subtle`) that closes it for this session only — nothing is saved,
   and the next Go Live opens it again. With phones listening the first press
   only changes the word to `Close? 3 listening`; a second within six seconds
   closes it, the same grammar as a feed's Restart. Closed, the card says so
   and offers **Reopen the room**. A room the server refuses (no plan, signed
   out) is said once in the log as a state line and on the card in words,
   not as an error at every Go Live. Above `1080px` Loom and Rail sit side by
   side; at narrower widths the rail collapses cleanly underneath.

   **The shared clock.** AUDIO ACTIVITY draws the speaker and every configured
   feed as rows of 36 5-second speech-density bars on one three-minute scale
   (`lib/activityTrace`), redrawn once a second: the speaker's bars in unlit
   ink, each feed's in lamp gold inside its tile, with the state word and when
   it last spoke at the right. A pause
   is a gap in every row; a fault is a gap in one row under a speaker who
   kept talking, and that stretch is hatched in the failure red so it is a
   different shape, not only a different colour (amber hatching for a feed
   that is only quiet). The input is read off the audio graph
   (`lib/inputProbe`), not off the painted meter, so it does not depend on a
   screen being painted: it is read on Settings, and in a hidden tab (measured in Chrome on macOS
   with a fake microphone; a whole window behind a full-screen slides app was
   not measured — see the probe's note). A second nobody measured is not
   counted for or against a feed; the row draws it the same as a pause, since
   it has no third state. At standby there is no clock:
   the rows are the configured feeds and where they go. A phone-only feed has
   a row and no bars; it is not held to the room's speaker.

   **Restart, per feed.** While a session is open each feed's tile carries a
   quiet `Restart` beside when it last spoke (`button.subtle`, at the size of
   the telemetry). It hangs up that one language and reconnects it at once;
   the other feeds are not touched. It is a reconnect the operator asked for,
   so it keeps what a reconnect keeps — the phones on that feed, a hold, the
   captions — and it renews only the session and the microphone capture: a
   fault in the output path is not something it can clear. Absent at standby.
   Disabled while that feed is connecting or reconnecting — the reconnect
   ladder is already doing what a restart would — unless it has sat in one
   of those states, unchanged, for 45 seconds: a start that hangs must not
   grey out the one control for a stuck language. Disabled on an on-request
   feed once the console has marked it as having no listeners. A disabled
   Restart says why in its tooltip. On included time a restart may buy a new
   slice (a running feed abandons the one it is on), so it is asked for
   twice: the first press changes the word to `Use 10 min?` (the most a
   restart can cost; `Use 4 min?` when that is all the balance holds, and
   `Stop it?` when nothing is, because a restart then stops the feed — or
   `Retry?` if that feed is not translating: failed, or stuck connecting) at full
   text strength and restarts nothing. The balance is shown, never enforced:
   it is the console's last reading. A second
   press on the same tile, between 0.4 and 6 seconds later, restarts, and
   otherwise the word goes back on the next redraw. The word is the state: a
   press on a question that is still showing answers it, and a press after
   it has gone back asks again. A held Enter is one press. No colour, no
   dialog — the word is the warning. The event log says so too, judged the
   same way (no key of the organization's own);
   with no time left to buy, that feed stops. On the organization's own key
   one press restarts. At 880px
   and under the tile stacks Restart over the age, so its height does not
   change when a language first speaks. The paired remote does not have it.
4. **Routing & devices** — read-only route table + device line folded into
   a dashed disclosure. Pre-service reading, not mid-service operating;
   editable routing lives only in Settings.
5. **Event log** — recessed well, bottom. The log being written is this
   page's last 50 lines. **Past sessions** (a subtle button in the log's head,
   beside Clear, and only while an account is signed in) swaps the well's
   content for the sessions the organization's account holds — one mono row
   each: day, start–end, line count, and the error count in failure red with
   its word — and a row opens that session's lines in the same rows the live
   log uses. The silkscreen says which log is in the well ("Event log · Sun 22
   Nov 10:02–11:34"); **Live log** returns. No new surface, panel or screen:
   a past service is the same telemetry in the same well. The live log keeps
   being written underneath while a past one is read. "Could not be read" and
   "No sessions stored yet" are different sentences, never one for the other.

**Setup** reads the console’s readiness from actual checks.

1. **Status band** shows what remains, a required check count, and Go to Live
   once ready. This button navigates to the Live screen.
2. **Church** — the nameplate: church name in ink, account beneath in dim
   mono, Rename / Sign out as controls. Signed out it becomes the credential
   form; an account with no church gets the name field. Absent entirely when
   the deployment has no accounts configured.
3. **Sound check** lists the four required checks in signal order, with
   a numbered circle for each, a check mark when satisfied and one highlighted
   next action. The optional Phones row sits outside the count.
4. **Input level** — the meter in the same well the Live rail uses.

An instruction line appears under a required check only while that step is unsatisfied,
so the screen empties as the console gets ready and what remains is what still
needs a hand. **Two steps carry the control that satisfies them**
(`SetupAction`): "Send test tone" under an untested output, and "Refresh
devices" under a browser that has not been asked. The key, the languages, a
failed tone and the permanent code still point to Settings, where those are
edited. A passed step that completes on
evidence prints what was measured in the Meter (`heard at -22 dBFS`). Nothing is remembered: every row is recomputed from the real
settings and the real devices, so an unplugged interface un-ticks itself. Two
rows demand evidence rather than configuration — sound in completes when the
meter sees the desk send, sound out when the test tone runs — and the tone's
row says *sent*, never *heard*. It is where an uncredentialed console lands,
and stays reachable afterwards as the pre-service check. Live is the only
gated screen; Settings never is, because that is where the key is entered.

**Settings** is the same machine face, not a separate document: one chassis,
sections divided by hairlines and named by the silkscreen stamp alone — no
display headings, no datasheet numbering (that register belongs to the landing
page). Six sections, stacked: **Account & key** first (key picker and
backup, translation model) — the one section a new console cannot run
without, and where the walkthrough and Setup send a first-timer before
anything else; it is short, so a weekly visitor scrolls past little — then in
the order an operator comes to do things: **Languages** (a list of feed
tiles, one per language the desk runs — language, output, Remove — and
"+ Add another language" under them; a new console starts with English
alone. Under the list, one line on cost (each language is its own billed
session) and one with this computer's suggested number of sessions
(lib/machine.ts), with an amber line past it or with no languages at all —
advice, never a block. Then glossary, optional room languages (0–3 spoken-language hints), and caption lines. Everything here
applies at the next Go Live, which the section line says once; there is no
interpreter switch, and echo protection for a room with a live interpreter is
planned, not built), **Sound** (input, channel, output, meter, output volume,
test tone), **Phones & QR code** (no switch — phones are always on; a field
saying so with the relay note under it and one More, then "Let phones choose
any language" as a switch, off on a new console, whose short line says,
before it is turned on, that each language a phone picks starts a billed
session — read live —
then the permanent room code), **Remote control** (one column, no switch:
the pairing code shown in place but blurred until clicked, and Unpair),
**Transcripts** (a switch, off by default, whose short line says where the text
is kept and for how long; beside it the transcripts saved on this laptop, each
with Download and a Delete that asks twice; under the first switch, a second to
share them with the team that runs the site, also off by default, whose short
line says who gets them, that the speakers must have agreed, and that turning it
off deletes what was sent). A sticky index of
the section names runs down the left edge and marks the section in view with
a 2px flame bar (`aria-current`); inside a section two columns carry the
density, and every control in a column runs to the column's edge so right
edges line up down the page. Only the feeds that exist are drawn; a
language another feed already has is shown greyed in each picker, so none
can be listed twice. Small
actions (Refresh devices, Send test tone, Add a key, Suggest) are compact
raised buttons, not bare text. Spacing is on a 4px grid: 8 inside a field,
20 between fields, 24 around a section. Each section opens on a real heading (an `h2` in Golos 22px/600, ink, sentence case; Kyler asked for headings that read as headings, 2026-12-11), then one line of prose under it, and
each control one short line (≤ ~14 words) in plain words; the rest of the
explanation folds behind a small **More** disclosure under the field, so
nothing true is lost. Facts a church may have promised someone stay in the
short line: audio may go off-site via the Cloudflare relay, translation bills
to the organization's Google account, the key stays in the browser (at most an encrypted backup leaves), each
on-request language is billed. In Settings the section line is 14px, labels and hints 13px (labels and
switch titles at 500, not 600), hints in `--muted`, and links are ink underlined in
flame — never browser blue. The input meter sits in the same
well-with-printed-ruler as the Live rail; feeds configure in the same tiles
the Live screen shows them running in. Section columns stack ≤1180px; the
index becomes a row of links over one column ≤880px.

The 36-segment VU meter draws the ember scale: lamp gold → amber (≥ −12dB) → warm red
(≥ −6dB); unlit segments are near-neutral. The QR overlay stays solid black
(it gets projected) and materializes in; dismissal is instant on purpose.

**The overlay is also the printed sheet.** It carries a mono title line
(`LIVE TRANSLATION`), then the room's one code at the display size. The plate
sizes against the viewport *minus* the chrome beneath it
(`min(calc(100vh - 230px), 62vw)`), since a code the projector cuts off is the
one thing this surface exists to show. (From 2026-08-30 to 2026-12-11 it could
carry a second code for the venue wifi; that was removed, see the decisions
log.)

`@media print` drops the console, lays the same overlay on white at physical
millimetres (72mm — a QR read at arm's length in a foyer is a physical size,
not a viewport fraction), and removes the two things that are only true on a
screen: the print button and "click to close".
It does not depend on the overlay being open, so ⌘P anywhere on Live prints
the sheet.

## Remote surface (`server/web/remote.html`, served at `/remote`, Watch)

The console's own face on a device the operator can hold. Added 2026-09-08 for
the booth where the laptop running the translation is also running the slides:
the one surface that answers "is it still working?" spends the sermon behind
ProPresenter, and this product's defining failure is silence nobody notices.

**Same world, different grid, and that split is the whole design.** It shares
the console's palette, type and motion curve — literally, through
`src/tokens.css`, which the two stylesheets both import so a remote's "live"
lamp cannot drift to a different gold. It does not share the layout: the booth
reads a 1600px instrument at arm's length across a desk, and this is read
one-handed, often standing, sometimes while doing something else.

So the anatomy is the console's, in the console's signal order, stacked in one
column at listener-page touch sizes (≥56px on anything pressable):

1. **Status band** — sticky, the commanding field: compact Antiphon wordmark +
   **the state of the link to the console**, tally lamp, 40px mono clock, and
   console/room summary. The link readout is not chrome: everything else on the
   page is a reading of the console's state, and this is the reading of whether
   the rest can be trusted.
2. **Transport** — its own row of three thumb-sized controls directly under the
   band, because there is no width for them inside it and they must not sit
   under the thumb steadying the device. Go Live in lamp gold; Hold lights amber
   while engaged; End Session is the only control behind a confirm sheet — this
   device gets carried around a building and put down on things.
3. **Levels** keep the 36-segment input meter and dBFS ruler, unified machined
   `[ − | --pct track | + ]` noise gate and live output volume fader pills above
   captions. Each step button moves the adjacent fader by one step. The mixer
   controls microphone gain. Keep bleed and gate warnings visible even when the
   input help is folded.
4. **Engine, captions and listeners** follow. Engine renders compact 24-bar
   measured activity traces for Speaker (while live) and each feed directly above
   Captions (`Source Serif 4`). The caption selector changes the monitored language
   on this device only.
5. **Setup** — a closed disclosure under the rail: re-pick the input, its
   channel, the output, and each feed's language and output — one row per
   language the desk runs, each with Remove, and an "Add language" picker
   (protocol version 2, 2026-12-11) — for when the
   laptop is busy with slides and a cable drops. Closed by default so the
   operating controls above stay uncluttered, and refused by the console while
   live exactly as its own Settings is; the controls dim to say so. Hidden when
   the console is too old to send its setup.
6. **Event log** — the console's last twenty lines.

**It does not follow the phone's colour scheme, unlike the listener page.** This
is the console, and the console's state language *is* light against neutral —
lamp gold on white reads at about 1.5:1 and stops meaning "lit" (2026-08-16).

**Nothing renders until the console has proved it is the console.** The pairing
is mutual (`src/lib/remoteAuth.ts`): an operator glancing at a tablet has no way
to tell a fabricated "On air" from a real one, so a surface that could show a
stranger's idea of the service would be worse than no surface.

**Silence is as loud here as everywhere else.** The console re-sends its
snapshot on a heartbeat even when nothing has changed, so quiet on the channel
means the link rather than a quiet console; past the allowance the page says
which, and dims every reading but the band — every number on it is now of
unknown age, and saying so once, everywhere, is the honest treatment.

**Pairing and unpairing live in the console's Settings**, and nowhere else: a
control that can cut a device off mid-service does not belong on the operating
surface. Since 2026-12-11 remote control is always on (no switch) and the code
sits on the page rather than behind a closed disclosure, **blurred** (14px,
`.pairing-code.is-blurred`) under a "Click to show the pairing code" button. A
click un-blurs it and it blurs itself again after five seconds, because it is a
key that can end a service on a screen people project and screen-share. Until a
device has ever paired, the console's control room polls every 15 seconds
while idle (inside the remote page's 20-second answer window), and at its usual
pace while the code is shown or a session is live. A console that had the old
switch on is treated as paired. The console's own band gains one word, `remote`, whenever a
device is connected, and every command a device lands is written into the
operator's event log in the operator's words. The booth must never have to
wonder why the session ended.

## Listener page (`server/web/listen.html`, served at `/listen`, Join)

Warm paper — a beautifully typeset page from the service bulletin, not a
miniature control panel (`src/listener.css`; `spike.css` still serves the
internal rigs). Mobile-first. Primary controls are at least 56px tall. Keep Leave quietly compact with a 44px minimum target.

- **The page is written in the listener's language** (`src/lib/listenerStrings.ts`,
  every language the engine can broadcast; English fills any gap). Choosing a
  language to *hear* re-typesets everything around it — labels, buttons, status
  words, notes — and language names are written the way their own speakers write
  them (*Eesti keel*, never *Estonian*). Half-translating this surface fails the
  only person who needs it. Nothing on the page is exempt: the one deliberate
  English island, the volunteers' `Diagnostics` rig, was removed 2026-08-30.
- **The greeting speaks first:** Source Serif 4 *Tere tulemast*, with the
  other scripts on the alt line (*Welcome · Добро пожаловать*). The big line is
  whichever language the page is currently speaking.
- **Join:** room code (large mono, paper-recessed), an optional **Recent rooms**
  row directly underneath (hidden until the phone has joined at least once;
  paper-on-surface chips in mono with a ≥56px code target and ≥56px remove
  button, filling the code and restoring that room's last-used language on tap),
  language select (populated from the room once a code is known, each language
  in its own script), one note line under the picker, and the page's one lit
  action — a flame-filled **Start listening**. Choosing a language re-typesets
  the page immediately without joining; tapping **Start listening** joins. One
  reassurance line below.
- **A language nobody is speaking yet reads exactly like one that is.** The
  picker offers every language the page can speak, and the console starts a
  feed for whichever is chosen. No badge, no "(not running)" in the option —
  a congregant scanning that list is hunting for the shape of their own
  script, not weighing an operational fact. The difference is said in words,
  in their language, in the one line under the picker, at the moment they
  select it; and again as the status while they wait, because a feed that has
  to be started takes seconds and a silent phone is indistinguishable from a
  broken one.
- **Listening** keeps the language and a quiet `• Connected` dot+label header
  above the text (reserving filled pills for amber warnings and red faults), and
  sound, type size and a compact outlined Leave quietly below. Tapping the
  language button opens a native-script bottom sheet: an already-running language
  switches cleanly right away after verifying room availability (waiting out
  rate limits without dropping the active peer, and automatically falling back
  to rejoining the prior language with an inline alert explaining why the switched
  stream could not connect), while an unstarted on-request language requires an explicit **Start
  listening** tap. Live captions use Source Serif 4 at 24px
  or 29px inside an edge-fade mask (disabled in high-contrast/forced-colors). A
  compositor FLIP glide (`id="et-glide"`) moves existing sentences smoothly as
  new text arrives while the last phrase stays sharp, its predecessor recedes,
  and earlier lines meet ≥4.5:1 contrast before blur outside the top edge-fade
  mask while softening slightly; scrolling back,
  larger type, increased contrast and reduced motion clear the blur immediately.
  The caption pane holds the
  full sermon transcript so congregants can scroll back through earlier
  sentences; auto-scroll follows live while near the bottom and pauses when
  reading upward, revealing a rectangular (`var(--radius)`, ≥56px,
  paper-on-surface) **Jump to latest** button anchored at the bottom of the
  pane. The stall watch polls the receiver's real sample counter every 3s:
  amber `No audio` / `Reconnecting`, red `Lost signal` — silence is as loud
  here as on the console.
- **"Can't hear?"** — a quiet underlined link under the sound control, shown
  only while sound is on. It tells the console over the caption channel, and
  says "The sound desk has been told" only once the console answers; an older
  console never answers, and the link simply comes back.
- **Sound starts off, and says so with a glyph.** A phone that joins mid-sermon
  must never announce itself in a quiet room, so the page arrives silent with
  the words already readable, and the sound control is lamp-lit — the state the
  page is *in*, not a disabled thing. A speaker icon (waves / crossed out) sits
  with the label so the state survives any language.
- **PWA & first-visit Home Screen prompt.** `/listen` ships a web app manifest
  (`start_url: "/listen"`, `scope: "/listen"`, `display: "standalone"`), Ember
  app icons, and a minimal pass-through service worker (`sw.js` scoped to
  `/listen`, no HTML/JS caching so deploys never go stale). While listening
  with sound on, `MediaSession` exposes the chosen language and Play/Pause
  mute controls on the lock screen, and `WakeLock` keeps the screen awake only
  while reading captions silently (released once sound is on or on leave). On a
  first mobile visit outside standalone mode, a calm paper-on-surface section
  under the join form (never competing with the single flame CTA and hidden on
  on the live panel) offers localized Home Screen guidance — Share → Add to Home
  Screen on iOS Safari (excluding third-party/in-app webviews) or a one-tap
  install button on Android Chrome — and stays visible until dismissed
  ("Got it") or installed. Note: on iOS, standalone Home Screen storage is
  isolated from Safari, so saved room codes are kept separately inside the
  installed app and lock-screen audio in standalone mode still awaits non-beta
  iOS confirmation.
- There is no test rig on the page. The volunteers' lock-screen tester, once a
  dashed `Diagnostics` disclosure, is gone (2026-08-30, decisions log): its log
  lines went to the browser console, and the page carries only what a
  congregant reads.

## Landing page (`server/web/index.html`, Persuade)

**Dark studio instrument, in the console's world** (updated 2026-12-13,
pending Kyler's OK). Keeps the neutral dark graphite aesthetic (`#0a0b0d`,
`#121417` cards, faint 48px coordinate grid, specular top hairlines) and
pairs a spacious studio hero (`clamp(40px, 6.1vw, 82px)` Golos display
headline over animated 3-curve atmospheric ember waves) with the interactive product
stage peeking into the bottom of the first viewport and settling flat under
scroll (`perspective: 1800px`). The stage pairs the `ET-1` operator console
(starting its speaker language in the visitor's browser language and rotating
across clickable source/target scenarios, live-advancing trace bars, input
meter + dBFS readout, transport cues, Pause/Play toggle) with a **synced live
listener phone** in dark mode (`/listen`, localized `Connected` pill tally,
channel selector, Source Serif 4 greeting and synchronized captions with the
breathing ember caret). Floating hero greeting cards and the looping welcome
marquee are gone. Below the fold: single-shot scroll reveals (`[data-reveal]`)
introduce a 3-node technical **signal path**
schematic connected by illuminated socket-to-socket patch buses with inline
protocol pills and gradient signal pulses (`Aux send in → One stream per
language → Back to the desk, out to phones`); an **interactive list of all 76 listener languages** (compact native-name chips, four rows plus "Show all 76" on phones, right-to-left preview for Arabic, Hebrew, Persian, Urdu and Sindhi) previewing exact localized `/listen`
strings (`listenerStrings.ts`); a 5-tile room bento (shared-clock `SILENT`
fault, scannable `/listen` QR, expandable multi-channel feed routing, dual
`event.md` / `church.md` glossary tabs, and an authentic iPad remote card);
and three balanced hosting/pricing cards clarifying free BYO-key hosted
use, AGPL-3.0 self-hosting, and managed per-event/monthly rooms. A
hairline scroll-progress trace sits along the sticky nav's bottom edge,
and mobile nav (`≤ 640px`) highlights `Join a room` (`/listen`). Lamp gold
marks only live state; `--flame-strong` fills the primary action alone;
no section eyebrows, no hero pill badge, no background grid, no icon tiles
on the pricing cards, and about 400 visible words (de-slop pass 2026-12-13);
Source Serif 4 carries spoken words only (upright weights only); all ambient and
scroll motion collapses under `prefers-reduced-motion`.

The console masthead and sign-in card, listener greeting and remote pairing
screen use the Antiphon mark beside the English name in Golos Text. Keep the
wordmark left to right inside localized pages. It is a static label so a tap
cannot take someone out of a session.

**The mark is Antiphon** (Kyler's pick, 2026-12-14): an opening quotation
mark whose two strokes are tongues of fire, the left in an ember gradient
(`#c23815` → `#e4572e` → `#f47842`), the right in a gold gradient (`#dd8a1e`
→ `#f8b94d` → `#ffe3a8`). It says both "spoken words" and Acts 2:3. The
gold is the mark's own, not the `--lamp` signal: the rule that lamp gold
marks only live state does not apply to the logo, and `--lamp` is never
used to draw it. Keep the two strokes apart at Gemini's spacing; closer,
overlapping and mirrored versions were tried and rejected. A one-colour
version (for example in print) is not designed yet. The mark is the favicon
on the landing, console, listener and remote pages (`public/favicon.svg`),
the `#mark` symbol in the landing nav and footer, and the app icons
(`icon-192/512`, `icon-512-maskable`, `apple-touch-icon`), drawn on a dark
ember-glow tile. On a light browser scheme the favicon's gold is deepened
(`#c26f12` → `#dc8f24` → `#eba33a`, a `prefers-color-scheme` rule inside the
SVG), because the pale tip vanished on a light tab bar; the dark scheme and
every other use keep the gradient above.

## Accessibility

Every state color paired with a word. Focus rings 2px+ flame on every
control; the console is keyboard-reachable. Body/caption text ≥4.5:1 on its
surface (wells and paper included), microlabels ≥3:1. No motion is required
to understand any state; reduced-motion is instant, never absent, feedback.

## Decisions log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-08-04 | Machined-chassis overhaul | Hardware depth over flat cards (superseded) |
| 2026-08-11 | Apple-feel motion layer | Press response, state ignition, materialize — kept under The Living Word |
| 2026-08-11 | The Living Word, Ember | Three independent design voices converged: words-as-interface, paper listener, candlelight live states; chose Ember over Signal/Vesper in preview |
| 2026-08-11 | Console ground neutralized | Warm-brown dark read as sepia at full scale; candlelight must be the only warm thing |
| 2026-08-12 | Settings rebuilt on the Live rail's anatomy | The document treatment (big headings, datasheet numbering, 1100px single column) read as a different app; setup is the instrument's back panel, so it shares the chassis grid, stamps, and meter well |
| 2026-08-14 | Listener page localized; sound joins off | The surface asked for a language and then kept talking English at the one person who couldn't read it. Sound-on-arrival made a phone announce itself in a silent room before the earbuds were in |
| 2026-08-16 | Setup screen; Live is the only gated screen | The console is going to churches nobody has walked through it. A checklist derived from real state (never a remembered wizard step) explains itself to a stranger and re-checks itself every Sunday. The old guard locked everything behind the shared passphrase, which held a church with its own API key at the door of a product it was already paying for |
| 2026-08-16 | Listener page follows the phone; console stays dark | The one surface read in lighting we don't control gets both grounds. The console keeps only the dark one, because its state language *is* light against neutral — a light console would need a second way to say "lit" and double the cost of every future state |
| 2026-08-16 | Landing's dark world recurs instead of appearing once | The console showed up in the hero and the page then described it on paper for the rest of the scroll — a light marketing page with a screenshot, not a threshold. The route section (which *is* the signal path) now wears the console's skin, and the close hands over in the dark so clicking into a black sign-in is prepared rather than a jolt |
| 2026-08-16 | `--flame-strong` for filled controls | The accent under white is 3.68:1, on the one button a congregant must press, while this document claimed ≥4.5:1 |
| 2026-08-16 | Landing takes `/`, console moves to `/console` | The page meant to be found by searching sat at a URL you had to already know, and its only call to action was a mailto that made onboarding wait on one person's inbox. The CTA now opens the console, which asks who you are |
| 2026-08-16 | Auth is a door, not a wall | Identity belongs before the instrument, not on a settings tab — but every church brings its own key, so nothing about running a service needs an account. An unconditional login would trade a Sunday-morning outage for no capability |
| 2026-08-16 | A walkthrough over the real controls, separate from Setup | Two attempts at Setup both failed the same person: a status board expects you to already know how to satisfy it. Readiness and first-run teaching are different jobs for different people, and a coach-marked tour of the actual Settings controls teaches the console instead of a wizard's copy of it |
| 2026-08-16 | Setup rebuilt on the Live rail's anatomy | The first version borrowed the silkscreen stamps but laid its content out as paragraphs — two lines of prose per row, five rows — and read as a document *about* the console rather than the console itself. Status band, feed tiles, and lit-versus-unlit state dots put it back in the instrument's own language; the permanent "why" prose became an instruction shown only while a step is unsatisfied |
| 2026-08-19 | API key takes the fourth Settings quadrant | The credential without which nothing runs was a field buried under the languages, while a whole quadrant went to a passphrase that unlocked somebody else's provider account. Removing the passphrase freed the quadrant; the key earned it |
| 2026-08-19 | The listener page is `/listen`, and the QR builds from the origin | The QR resolved `listen.html` against the console's own path, so from `/console/` it encoded `/console/listen.html` — a 404. Whether a congregation could join came down to which spelling of the console URL the operator had bookmarked. The short path is also a denser QR, which is what gets scanned off a projector |
| 2026-08-19 | Account email dressed in Paper | Auth mail went out unstyled from `noreply@mail.app.supabase.io`. The cost was not that it looked generic — it was filtered like the phishing it resembled, so an operator locked out of the console never got the reset, and nothing on our side showed it |
| 2026-08-20 | One engine, so no engine picker | The OpenAI engine could not speak Estonian — this church's main feed — and ran one language where the desk runs two. A dropdown with one option is a decision the operator cannot make, presented as though they could. The Translation card is languages and terminology now; the engine is a stated fact on the Live rail, kept because README records that Gemini Live is a preview API |
| 2026-08-20 | API key quadrant names one provider | It held two pickers shown by engine. With one provider the quadrant says whose Google account pays, and a church never sees a field for a provider it isn't using |
| 2026-08-20 | The door gains a reset, and takes it over completely | A forgotten password had no route through the console at all, so the reset email was unreachable. Arriving on a recovery link hides sign-in, account creation, and the escape hatch — skipping would leave an operator inside the console on a recovery session with their OLD password still in force, which is the half-finished state the flow exists to prevent |
| 2026-08-30 | The QR overlay is a printable sheet, and carries a title | A permanent room code exists so a sign by the door works every week without anyone touching the console — and the console could not print one. Two unlabelled QR codes on a wall are a sign nobody scans, so the title line is on both the projection and the paper: the operator has to be able to check the sheet on screen before printing it |
| 2026-08-30 | The sheet may carry a second code for the church wifi | Listener audio goes phone-to-laptop and never leaves the building, so a visitor on cellular hears nothing — getting them onto the network is part of getting them the sermon, and today it is a password read aloud across a foyer. It cannot be one code: a QR carries a single payload and both `WIFI:` and `https:` are terminal. Two codes in scan order is the whole of what is possible |
| 2026-08-30 | The listener page's locked-screen tester is gone | It existed to answer whether WebRTC audio survives an iPhone locking. It answered yes, and a measurement rig folded into a congregant-facing page is a surface with a reason nobody left in the room can read. Its log lines moved to the browser console, where a dropped connection is actually diagnosed |
| 2026-08-30 | A congregant may ask for a language the operator did not configure | A Korean family visited and sat through the service in English, because nobody had put Korean on a slot last Tuesday. The picker is now every language the page can speak; the console starts a feed on request, phone-only, and drops it when the last listener leaves. Two decisions follow from money: the extras appear as ordinary feed tiles because they are ordinary billed sessions and the operator must see every session running, and a language the room would refuse is never offered at all |
| 2026-09-08 | A fourth surface: the console, paired, on a device you can hold | The booth laptop is usually also the slides machine, so the surface that answers "is the translation still working?" sits behind ProPresenter for the whole sermon — the exact shape of the failure this product exists to prevent. The console cannot be moved or run twice (it owns the capture, the engine sockets and every listener's peer connection, and iPadOS has neither setSinkId nor multi-channel WebAudio), so the second device is a REMOTE: it renders what the console sends and asks the console to act. Tokens moved to `src/tokens.css` so the two faces cannot drift; the layout deliberately did not move, because an instrument read across a desk and one read in a hand are not the same grid |
| 2026-09-03 | The walkthrough may ring a section, not only a control | Ringing one feed's dropdown for "languages" taught the dropdown; the lesson is that there are two feeds. Ringing the key picker alone taught a field; the lesson is that the key and the line saying where to get one (and its backup) are one thing. The ring lands on whatever the step is about, and that is sometimes a section |
| 2026-11-08 | Landing speaks to any live event, not only churches | A corporate-event lead came through the church's AV team. The page said "sermon" and "Set up your church" in every headline, so a conference organizer would bounce in the first viewport. Same anatomy and tokens; copy now leads with "One speaker", names conferences, corporate events and churches, and the masthead uses the domain's name, Every Tongue. Phones joined the route table as their own output |
| 2026-11-08 | Phones may be relayed, so nothing promises audio stays in the building | The 2026-08-30 row's premise (listener audio never leaves the building) stopped being true when the console gained an optional TURN relay for phones on isolated guest wifi or cellular. Settings says plainly when audio can go off-site via Cloudflare. The relay is console-only and only for a signed-in console, because it bills the deployment owner |
| 2026-11-08 | The gate becomes a wall | Self-serve is paid and the trial spends the owner's key, so the local no-account path was a free way around both. Accepted cost: a console cannot open while Supabase is unreachable |
| 2026-11-09 | The plan is a line on the nameplate, not a page | Billing belongs to the organization, so it sits under the Organization nameplate on Setup: one prose line saying what is paid for and what that means for phones (warn colour when phones are closed or a payment failed), and the buttons that act on it. Choosing a plan opens three plain cards inline; paying happens on Stripe's own pages, so the console never holds a card form |
| 2026-11-11 | The wall does not rise over a running session | It did: a failed account re-check on a token refresh, a failed rename, or Sign out in Setup put the sign-in form over a service that was still translating, with no tally and no End Session. The operator now keeps the session, with a banner to sign in again. Approved 2026-11-11 (PR #63) |
| 2026-11-13 | The band says it in a sentence, and the rail is one clock | Two outside reviewers, shown only screenshots, both led with "nothing says translation went silent". It was measured — a `Silent` word in the OUTPUT section — but said in a corner, and on wall-clock time, so it could not tell a dead feed from a paused preacher. ENGINE and OUTPUT were two sections about one thing. They are now TRANSLATION: speaker and feeds on a shared three-minute scale, and the band states the result. Approved 2026-11-13 |
| 2026-11-13 | Red is for what the console can prove; quiet is amber | The first version (merged as #66, reverted as #67 after review) called a feed failed after 20s of input above the gate with nothing back. A level cannot tell a preacher from a song, an interpreter, or speech the feed is told not to repeat, so that red would have fired during ordinary services and taught the booth to ignore it. Red now needs translated text arriving with no audio; unexplained quiet is named in amber. It also measured the input off the painted meter, which stops behind another window. The tally and the paired remote now follow the band. Thresholds remain unvalidated against a real service. A feed whose engine returns nothing at all turns red at two minutes of input sound: Decision (2026-11-13), over staying amber (misses a dead engine) and red at 20s (fires through most songs). Built as a running total since the feed's last audio, cleared by audio or a hold; before red, 30 seconds of silence on the input sets back progress toward it. With two languages a passage in one feed's own language turns that feed red and Hold cannot single it out; there is no per-feed remedy. Not covered: an unmeasured input never turns red, and a remote page cached from before this change keeps an `ON AIR` tally over a red tile until it is reloaded. None of it has run against a real service |
| 2026-11-13 | Setup steps carry their own control | "Run Test audio output in Settings → Audio" made the newest volunteer learn the console's layout to finish a soundcheck |
| 2026-11-13 | Language rows replace the dropdown once the room is known | The join asked the person least able to cope to open a 21-item native menu that started on English, then find a second button. A scanned QR already carries the room; the one remaining question is the language, so the answer is the button |
| 2026-11-13 | Listeners can tell the desk they cannot hear | The pews know before the booth does. Reported as an amber line and a log entry, never acted on: one dead earbud must not look like a dead feed. The 21 translations of the three new listener strings were written by Claude and have not been checked by native speakers |
| 2026-11-22 | The event log is kept, and past sessions are read in its own well | After a service where one language stalled, the log that would have explained it was 50 lines in a browser that had since been reloaded. Lines now go to the organization's account. Reading them back is a button in the log's head, not a screen: the console rejects information-heavy UI, and a history page would be a second place to look for the same telemetry. Not built: search, export, and the lines written outside a session (sound check, device warnings), which are stored but only reachable by query |
| 2026-11-29 | Restore classic language dropdown + Start listening button | The auto-joining language rows (2026-11-13) were confusing in practice: tapping a language joined immediately instead of letting the congregant preview/choose their language and confirm with an explicit Start listening button. Restored the `<select>` + flame-filled **Start listening** flow for all states (room-aware options, live languages first, on-demand note underneath) |
| 2026-12-05 | The gate's dim line follows the billing switch | Every Tongue went free and open source first. With billing off (the default) there is no trial and no plan to name, so the line under the sign-in card says it is free and runs on the organization's own key. Same position, same dim style; only the words change. Shipped with the self-host release |
| 2026-12-11 | Settings regrouped by job, with an index and folded prose (pending Kyler's OK) | The 2×2 grid filed things by where they fitted: a "Preferences" grab bag held phones, remote pairing, on-request languages, room code, wifi, volume and caption lines, the model picker sat under "API key", and Audio was a near-empty quadrant. Nearly every control carried a 4–5 line paragraph in 11px dim text, and links were browser blue. Now five sections in operator order with a sticky index, one short line per control and the rest behind "More", legible stamps and hints, links in palette. No setting's behaviour changed; walkthrough targets unchanged. Same day, an unslop polish pass: Account & key moved first (matches the walkthrough and Setup), the index marks the section in view, one More per control (the relay note joined the listener switch), controls run to the column edge, an unticked feed 2 reads as an empty slot, small actions became real buttons, spacing on a 4px grid, label weight 500. Then, at Kyler's request, the section stamps became real headings (22px Golos, ink, sentence case), reversing the 2026-08-12 call against big headings for this one screen |
| 2026-12-11 | The interpreter switch is gone (Kyler's decision) | "Someone also interprets out loud in the room" added a sentence to every session's setup asking the model to skip what an interpreter had said. Nothing could tell whether it was obeyed, and `echoTargetLanguage: false` already asks for the same thing. The stored value is deleted on load and no longer synced; the interpreter-bleed warning stays. Proper echo protection is planned and not built |
| 2026-12-11 | The venue wifi leaves the printed sheet (Kyler's decision) | The sheet's second code, for the guest wifi, kept the network password in plain text in every browser and in the organization's synced row. The sheet is back to one room code at the single-plate size; the stored keys are deleted from each browser on load, no longer synced, and a migration (`20261211120000_strip_console_wifi.sql`) strips them from stored rows. Supersedes the 2026-08-30 wifi row |
| 2026-12-11 | Remote control is always on; the pairing code is blurred until clicked (Kyler's decision) | A switch in front of a feature nobody can use without pairing anyway was one more thing to find. The pairing key is the protection, so it is shown only in Settings, blurred, revealed by a click for five seconds and then hidden again. Always-on costs a poll per open console, so an idle console nothing has paired with polls every 15 s (under 6,000 requests a day, inside the remote page's 20 s answer window) and quickens while the code is shown or a session is live; one that had the old switch on counts as paired. The remote opens its room once the sign-in has settled (it used to ask while it was loading, was refused, and never reopened) |
| 2026-12-11 | Phones are always on; Close room is on Live (Kyler's decision) | A switch in Settings that a new church had to find before its congregation could listen was the most common reason phones heard nothing. Every Go Live now opens the room, and a quiet Close room on the Listeners card shuts it for that session only, asking twice with phones listening; the remote's Phones switch does the same, saved nowhere. A refused room (no plan, signed out) is said once, quietly. The house path is unchanged: a single whole-device feed stays off the output router unless the church had switched phones on before (it was on the router then and stays there); phones tap the feed's own playback graph, the tap on-request feeds already use. Not yet heard on real hardware |
| 2026-12-11 | Languages are a list, with cost and a per-machine suggestion instead of a cap (Kyler's decision) | Two fixed slots, the second a dashed empty tile, made the room's third language a second console. Now any number of feeds, one per language, each a tile with Remove, a line saying each is its own billed session, and a suggested number of sessions for this computer (half its cores, fewer with little memory, at most 8) that warns but never blocks. Stored as `feeds`, with the first two still written as the old `channelSlots` for older consoles. On-request languages became a switch, "Let phones choose any language": off by default (Kyler's decision), its cost said beside it before it is turned on; a church that had phones switched on and had not set the old number to 0 starts with it on. How many phones may start is now a safety ceiling, the suggestion less the desk's languages, never above what a church allowed before (its old number, clamped to the old maximum of 6, or the old default of 2 for a church that had phones on and never set one), which is kept through turning the switch off and on. The remote's Setup lists every feed (protocol version 2) |
| 2026-12-11 | Landing moves to the console's dark ground, rebuilt with Hallmark, then restyled after t3.codes at Kyler's request | Kyler: the page should feel modern and need not stay on cream, and asked to try the Hallmark skill. Its linter put the old page at 49 Floor failures (literal colours, off-scale spacing, tracked-caps labels, eyebrows, dot-joined strings) and a first dark draft modelled on t3.codes added more (eyebrows, a coloured headline word, a drawn browser bar). The redesign keeps every link, script hook and fact, keeps Piazzolla, Golos, flame and lamp as the brand, and shows the product: the console demo in the hero and a real capture of the listener page. Adds a GitHub link. Pending Kyler's OK |
| 2026-12-13 | Landing de-slop pass | Kyler asked for a review of anything that read as AI-made. Copy cut to about 400 words with each fact said once; section eyebrows, hero pill badge, background grid, card cursor sheen, spec strip and pricing icon tiles removed. The "as many languages" tile assumes the uncapped language list from the Settings PR (#5) |
| 2026-12-14 | The mark is Antiphon (Kyler's decision) | After three rounds (flat flames by Claude, then open briefs to GPT-6.3 Astra and Gemini 4 Neon), Kyler chose Gemini's Antiphon: quotation marks as two tongues of fire, ember and gold. Replaces the provisional parting flame and the old layered-flame app icon. Variants with a closing quote, closer or overlapping strokes were tried; he kept the original spacing |
| 2026-12-15 | Caption focus and operating controls | Kyler asked for more readable live words, a restrained sense of depth, logo gold, and immediate access to the meter and both faders from the remote. The activity rail continues to use real intervals. Onest is reserved for the listener’s live text and language name. Console, remote and landing demo captions retain Piazzolla. |
| 2026-12-16 | Source Serif 4 & live-instrument craft pass | After typography comparison, Kyler chose Source Serif 4 across all spoken-word surfaces (replacing both Piazzolla and Onest for optimal low-light caption legibility and multi-script consistency). Console adopts the unified 2-column ET-1 split (Loom left / Signal Rail right), pill caption views, 36-segment VU meter, 36-bar 3-minute density traces, and CNC `--pct` faders; Remote reorders `Engine` (24-bar traces) above `Captions` with unified `[ − | track | + ]` fader pills; Listener adds quiet `• Connected` header, edge-fade depth mask, compositor FLIP glide for smooth caption motion, and 1-tap native-script bottom sheet; Gate and Landing replace the heavy 15-stroke ribbon with refined 3-curve atmospheric ember waves (animated on Landing, static on Sign-in), inline Forgot password?, and eye icon toggle. |
| 2026-12-21 | Optional Room languages hint in Settings → Languages | Gemini Live `translationConfig` has no `sourceLanguageCode` field, and unprompted Gemini 4 misidentified Estonian on cold starts and post-pause turns (11/22 `et-church` clips, 7 foreign-language drifts across 2 Avastaja Kogudus clips). Adding an optional 0–3 spoken-language list (default empty = Auto-detect) prepends a soft, event-neutral hint into `systemInstruction` without blocking guest speakers in other languages, keeps `GEMINI_LIVE_MODEL_DEFAULT` on Gemini 4, and syncs across the organization's laptops. |
| 2026-12-27 | Save transcripts, opt-in, in Settings → Transcripts | Kyler asked to go back over past sessions. The stored event log says whether a session stayed connected and never whether the translation was right. The transcript is text only, off by default, kept in this browser for 90 days and not synced. The Live screen says "Saving transcript on this laptop" beside the captions heading in plain muted text while it runs, because whoever is at the desk may not be who switched it on |
| 2026-12-27 | Sharing transcripts is its own switch | Kyler asked for an option to share data to improve the app. Saving on a laptop and sending people's words to someone else are different decisions, so they are different switches. While a session will be shared, the Live screen says "Saving transcript, shared after End Session" |
| 2026-12-27 | A "TEST SITE" tag on the testing copy only | Kyler asked for a testing version with a clear TEST mark so nobody prints its QR code by mistake. Fixed in the bottom left corner of every page, in the warning amber, over the projected QR code as well, and a large line above the code when it is printed. It takes no layout space and no presses, and is added at build time, so production pages do not contain it |
