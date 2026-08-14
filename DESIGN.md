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
  church's own sound desk. Operator console (booth laptop), listener page
  (congregants' phones), landing page (persuades other churches).
- **Who it's for:** volunteer AV techs (console), congregants including
  elderly non-technical listeners (listener page), church decision-makers
  (landing).
- **First impressions to earn:** console — "a serious live instrument, and
  it's alive"; listener — "it already speaks to me"; landing — "wait, it's
  doing it right now."

## Typography

Three voices, all self-hosted (`server/web/public/fonts/`, linked as
`/fonts/fonts.css`; subsets latin + latin-ext + cyrillic):

- **Piazzolla** (serif, variable optical sizing, 400/500/600/700) — *the
  Voice.* Everything that is spoken language: live captions, the listener
  greeting and language name, landing headlines. `font-optical-sizing: auto`
  everywhere; display sizes take negative tracking (−0.014 to −0.018em).
- **Golos Text** (400/500/600) — *the Hand.* All UI: buttons, labels, prose,
  nav. Chosen for first-class Cyrillic — Russian listeners get type drawn
  for their alphabet.
- **JetBrains Mono** (400/600) — *the Meter.* Telemetry only: clocks, room
  codes, dBFS, silkscreen microlabels, log lines. Tabular numerals wherever
  digits change. Mono never carries prose or spoken language.

(IBM Plex Mono and Barlow Condensed remain on disk for the internal test
rigs — `broadcast.html` / `background-audio-test.html` via `spike.css` —
but appear on no congregant- or operator-facing surface.)

## Color

Two grounds, one world. Ember is the temperature of *light*, never of walls.

**Paper (listener page + landing light side):** ground `#fbf7ee→#f3ebd9`,
surface `#fffdf6`, ink `#201c16`, muted `#7a7263`, hairlines
`#e6dcc7`/`#d5c9ae`.

**Graphite (console + landing dark side):** ground `#0e0f11`, panels
`#16181b`/`#1d2024`, hairlines `#262a2f`/`#363b42`, ink `#f0efe9`, muted
`#97948b`, dim `#686459`, wells `#08090b`. Deliberately neutral — an early
warm-brown ground read as sepia; the candlelight only works as the sole
warm thing against neutral.

**Signals (encode state, never decoration):**

- **Lamp `#ffc875`** — the live state is candlelight, not broadcast green:
  LIVE tally, armed transport, ok-dots, meter's healthy range, room code.
- **Flame `#e4572e`** — interaction: focus rings, the caption caret, the
  listener/landing primary action, checkbox accent.
- Caution `#f0b429` (amber), failure `#d9553f` (paper: `#bb342f`). Every
  state color is always paired with a word.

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

## Operator console (`server/web/index.html`, Operate)

Neutral graphite, max 1600px, sticky translucent masthead (blur chrome the
instrument scrolls under, hairline fading at its ends). The Live screen is
a transmission map, top to bottom:

1. **Status band** — the commanding field: tally lamp, 64px JetBrains Mono
   clock (dim 38px at standby, warm glow when live), source → targets,
   listeners mini-readout, transport pinned right. GO LIVE arms in lamp
   gold; End Session in warm red; failure turns the band's keyline red and
   prints its reason in the band.
2. **The Loom** — full-width captions well directly under the band; the
   largest region on screen (min 128px, grows to 42vh). Piazzolla 22px,
   newest line brightest, older lines recede through warm grays, ember
   caret on the open phrase. This is the honest health monitor: the
   operator confirms the machine works by watching the words flow.
3. **The rail** — the whole signal path in one dense strip, four sections
   in signal order: INPUT (meter in a well over a printed dBFS ruler, gate
   fader + readout) · ENGINE (name + per-feed chips with state word and
   honest counts) · OUTPUT (state dot, detail, volume fader when live) ·
   LISTENERS (count, room code in lamp gold, QR plate + Show big).
   Two columns ≤1360px, one ≤880px.
4. **Routing & devices** — read-only route table + device line folded into
   a dashed disclosure. Pre-service reading, not mid-service operating;
   editable routing lives only in Settings.
5. **Event log** — recessed well, bottom.

**Settings** is the same machine face, not a separate document: one chassis
in a 2×2 grid (Translation | Audio over Preferences | Operator token),
sections divided by hairlines and named by the silkscreen stamp alone —
no display headings, no datasheet numbering (that register belongs to the
landing page). Each section gets one dim line of prose under its stamp;
the input meter sits in the same well-with-printed-ruler as the Live rail;
feeds configure in the same tiles the Live screen shows them running in.
Collapses to one column ≤880px.

The VU meter draws the ember scale: lamp gold → amber (≥ −12dB) → warm red
(≥ −6dB); unlit segments are near-neutral. The QR overlay stays solid black
(it gets projected) and materializes in; dismissal is instant on purpose.

## Listener page (`server/web/listen.html`, Join)

Warm paper — a beautifully typeset page from the service bulletin, not a
miniature control panel (`src/listener.css`; `spike.css` still serves the
internal rigs). Mobile-first, controls ≥56px:

- **The page is written in the listener's language** (`src/lib/listenerStrings.ts`,
  every language any engine can broadcast; English fills any gap). Choosing a
  language to *hear* re-typesets everything around it — labels, buttons, status
  words, notes — and language names are written the way their own speakers write
  them (*Eesti keel*, never *Estonian*). Half-translating this surface fails the
  only person who needs it. The `Diagnostics` rig stays English: it is the
  volunteers' instrument, not a congregant's.
- **The greeting speaks first:** enormous Piazzolla *Tere tulemast*, with the
  other scripts on the alt line (*Welcome · Добро пожаловать*). The big line is
  whichever language the page is currently speaking.
- **Join:** room code (large mono, paper-recessed), language select, and
  the page's one lit action — a flame-filled **Start listening**. One
  reassurance line. Nothing else.
- **Listening:** a candle-gold CONNECTED pill (pill radius — the one place
  the system softens fully), "Вы слушаете на языке *Русский*" in big serif,
  room tag in small mono, ghost **Leave quietly**. The stall watch polls
  the receiver's real sample counter every 3s: amber `No audio` /
  `Reconnecting`, red `Lost signal` — silence is as loud here as on the
  console.
- **Sound starts off, and says so with a glyph.** A phone that joins mid-sermon
  must never announce itself in a quiet room, so the page arrives silent with
  the words already readable, and the sound control is lamp-lit — the state the
  page is *in*, not a disabled thing. A speaker icon (waves / crossed out) sits
  with the label so the state survives any language.
- The volunteers' lock-screen test rig lives unchanged inside the dashed
  `Diagnostics` disclosure (unfolds via `interpolate-size`).

## Landing page (`server/web/landing.html`, Persuade)

**The threshold:** self-contained single file, warm paper ground; the hero
is a 5/6 grid — serif headline at poster scale + flame CTA on the light
side, and on the dark side the console itself (graphite panel, gold ON AIR
lamp, ticking tabular clock) replaying a real recorded service, Estonian
typing into rotating language pairs. Copy and truth rules unchanged: demo
lines come from the real benchmark transcripts, labeled `Replay · real
recorded service`; no invented customers, prices, or claims.

Sections keep the datasheet register (numbered microlabels, hairline
carrying across) on paper cards with shared edges: `01 · Route` table,
`02 · Tested on real services` evidence tiles, `03 · Languages`, and a
centered close. Serif carries every heading; the primary CTA is the page's
only flame; `prefers-reduced-motion` gets the static demo set.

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
