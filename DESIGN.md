# Design

One visual world — the signal desk — carried by both surfaces: the console
operates in it, the landing page presents it. The landing page is built from
the console's own tokens on purpose (user-pinned 2026-07-30): the product
sells itself by being seen working, and nothing is borrowed from any other
site's aesthetic.

## Operator console (`server/web/index.html`, Operate)

**World: signal desk.** The console reads as a piece of professional AV
equipment that happens to run in a browser — the register of Dante Controller,
not a SaaS dashboard. Established in code; refinements inherit it.

- Ground: `--bg #0b0d0f`, panels `#121518`/`#171b1f`, hairlines `#21262b`/`#2d343a`.
- Ink: `--text #e6ebf0`, `--muted #7d8790`, `--dim #5a636b`.
- Signal colours encode state and are never decoration: green `#35d07f`
  (on air / ok), amber `#f0b429` (caution / gate engaged), red `#e5484d`
  (failed), blue `#4d9fff` (focus + interactive accents only).
- Type: system sans for prose; mono (`ui-monospace`) for anything numeric,
  micro-labels (10px, letterspaced uppercase — the only uppercase besides
  state words), and state text. Tabular numerals everywhere digits change.
- Controls: sliders are faders — hairline track, rectangular cap, **no filled
  value colour**. Buttons are bordered mono uppercase; the single primary
  action (Go Live) is the only solid green surface.
- Empty states teach ("Captions appear here once you go live."); consequences
  are stated where the eye already is (band error on the status band). Codes
  never surface as operating language ("Estonian", never `et-EE`).
- No decorative motion. Nothing moves unless it reports a state change.

## Landing page (`server/web/landing.html`, Persuade)

**World: the signal desk at poster scale.** The console's own tokens (colours,
mono microlabels, hairlines, tile and route-table grammar), self-contained in
one file — no fonts loaded, no imports from the console bundle. Replaced an
earlier warm-print rendition at the user's direction: nothing borrowed, the
product's own look is the brand.

- Same palette as the console (see above). Signal green is the only accent
  and keeps its meaning: it marks what is working (ON AIR pill, "handled"
  state dots, the one primary action).
- Prose is system sans at marketing scale (headline ~66px, -0.025em); every
  label, tag, number, and button is mono uppercase, exactly as in the app.
- Hero object: the console itself — a status band with ON AIR, a ticking
  tabular-numeral clock, source/targets, and the caption surface cycling real
  sermon lines Estonian → English → Russian. The band is labeled
  "Replay · real recorded service" so the demo never impersonates a live
  session. Clock + typing are the page's one orchestrated motion (they report
  the labeled demo's state); `prefers-reduced-motion` gets a static set.
- Sections reuse console furniture: the signal path is a route table
  (IN / ENGINE / OUT·CH 1 / OUT·CH 2), evidence sits in tiles with state
  dots, languages in tiles with microlabel heads.
- Truth rules: demo lines come from the real benchmark transcripts
  (`docs/asr-benchmark-2026-07-30/`), condensed for reading and labeled as
  such; no invented customers, prices, or benchmark claims.
