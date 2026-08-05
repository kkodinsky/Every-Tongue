# Design

One visual world — **the machined chassis** — carried by every web surface:
the console operates in it, the landing page presents it, the listener page
hands it to a congregant. Overhauled 2026-08-04 (spec:
`docs/superpowers/specs/2026-08-04-design-overhaul-design.md`), replacing the
earlier flat "signal desk" card grammar with real hardware depth. Nothing is
borrowed from any other site's aesthetic; the product's own look is the brand.

## The system

**Type.** IBM Plex Mono 400/600, self-hosted (`server/web/public/fonts/`,
linked as `/fonts/fonts.css`; subsets latin + latin-ext + cyrillic). Mono
carries anything numeric, every microlabel/silkscreen (10px letterspaced
uppercase — the only uppercase besides state words and landing display),
state words, and codes. System sans carries prose. Tabular numerals wherever
digits change. **Barlow Condensed 600/700** (latin only) is the display
voice — DIN-register condensed uppercase, landing-page headlines
exclusively; it never appears on the console or listener page.

**Color.** Ground `--bg #0b0d0f`, panels `#121518`/`#171b1f`, hairlines
`#21262b`/`#2d343a`, ink `#e6ebf0`/`#7d8790`/`#5a636b`. Signal colors encode
state and are never decoration: green `#35d07f` (on air / ok), amber
`#f0b429` (caution), red `#e5484d` (failed), blue `#4d9fff` (focus +
interactive accents only). New surfaces: `--well #08090b`, `--edge-light
rgba(255,255,255,.055)`, `--tally-text #06170e`. Radius 2px (controls) / 4px
(chassis) — nothing rounder.

**Three surfaces, depth from edges only (no drop shadows):**

1. **Chassis** — the machine body. One continuous panel per region with a
   ≤2% vertical gradient; sections divided by internal hairlines
   (`.chassis` / `.chassis-section` / `.chassis-row`), labeled by
   silkscreens printed inside the section's top edge.
2. **Well** — recessed dark glass for anything the machine *displays*
   (captions, event log, VU meter): `--well` fill, inset dark top edge,
   inset light bottom edge. Never interactive.
3. **Control** — raised, for anything the operator *touches*: `--panel-2`
   fill with a 1px light top edge. Sliders are faders (hairline track,
   rectangular cap, no filled value color). Inputs/selects cap at 420px.

**Tally.** State is a physical light: a solid block carrying the word
(`ON AIR` green, connecting/hold amber, `FAILED` red on the console;
`CONNECTED` on the listener page). Standby is unlit — bordered, dim. The
word is always present; color never carries meaning alone.

**Transport.** The one control that starts or ends a service is a keyline
frame (2px), mono 600: console Go Live ↔ End Session in the same physical
slot; landing primary CTA; listener JOIN. **Solid green belongs to the tally
alone** — one green keyline transport per page, every other button is a
standard bordered control.

**Light.** Depth stays edge-based, but lit things carry light: tallies bloom
(the state's own lamp — static, never animated), armed transports hold a
faint charge, the live clock glows, ok-dots halo. The page ground has a
faint overhead light-fall instead of flat black. Signature hardware details:
a printed dBFS ruler under the console meter (−80…0, aligned to the meter's
real mapping) and the `CLT-1` model nameplate on the console masthead and
landing spec line.

No decorative motion anywhere; ≤120ms cross-fades allowed, and nothing moves
unless it reports a state change.

## Operator console (`server/web/index.html`, Operate)

The Live screen **is the block diagram**. Full-width (max 1600px):

- **Status strip** on top — tally, elapsed clock (56px live / 38px dim at
  standby; the one thing readable from 3m), source → targets, a listeners
  mini-readout (`3 listening · KJXQ2W`), and the transport pinned right.
  Failure prints its reason inside the strip and turns the strip's keyline
  red — the whole instrument changes state.
- **Signal chain**: one chassis, three sections in signal order — INPUT
  (meter in a well, gate fader + readout, device line) · ENGINE (engine
  name, per-feed tiles with state word + honest counts) · OUTPUT (output
  telemetry, volume fader when live, read-only route table, listeners
  block with room code + QR plate). Stacks vertically ≤1080px.
- **Captions well**, then **event log well**, both full width. Caption ink
  recedes by age; empty states teach.
- Settings is the same chassis in four sections (Translation / Audio /
  Preferences / Operator token); editable routing lives only here, never on
  the operating surface. Codes never surface as operating language.

## Landing page (`server/web/landing.html`, Persuade)

The chassis at poster scale, self-contained in one file (fonts from our own
origin only). Copy and truth rules unchanged: demo lines come from the real
benchmark transcripts, labeled `Replay · real recorded service`; no invented
customers, prices, or claims.

- Hero object = the console itself: status strip with a solid ON AIR tally,
  ticking tabular clock, captions in a recessed well cycling Estonian →
  outputs. The clock + typing are the page's one orchestrated motion
  (reporting the labeled demo); `prefers-reduced-motion` gets a static set.
- Headlines are the display voice: Barlow Condensed uppercase at poster
  scale (hero to 96px, 0.95 leading, positive tracking) — engineered
  signage, not SaaS sans. The kicker is a spec line
  (`CLT-1 · Live translation console · …`). Prose stays system sans.
- **Datasheet register**: sections numbered in silkscreen (`01 · Route`,
  `02 · Tested on real services`, `03 · Languages`) with a hairline rule
  carrying across the page.
- The route section renders as the same IN → ENGINE → OUT·CH1 → OUT·CH2
  block diagram the console screen is laid out as (horizontal ≥720px, mono
  arrows on the dividers; stacked below).
- Evidence and language tiles are one chassis each — shared edges, hairline
  divisions, never a scatter of identical cards. CTAs are transports: the
  primary is the page's only green keyline.

## Listener page (`server/web/listen.html`, Join)

The congregant surface (`src/listener.css` — `spike.css` still serves the
internal rigs `broadcast.html` / `background-audio-test.html`). Mobile-first,
touch targets ≥44px:

- **Join**: room code (large mono, the dominant element) · language · JOIN
  transport, one reassurance line. Nothing else visible.
- **Listening**: a CONNECTED tally with the language and room, LEAVE. A
  stall watch polls the receiver's own sample counter (PLC subtracted)
  every 3s: no progress → amber `NO AUDIO`; transport-level trouble → amber
  `RECONNECTING` / red `LOST SIGNAL`. Silence is as loud here as on the
  console.
- The volunteers' lock-screen test rig (windows, verdict, event log) lives
  unchanged inside a closed `Diagnostics` disclosure.

## Accessibility

Every state color paired with a word. Focus rings 2px `--accent` on every
control; the console is keyboard-reachable. Body/caption text ≥4.5:1 on its
surface (wells included), microlabels ≥3:1. No motion is required to
understand any state.
