# Product

## Register

product

## Users

The church's sound and tech team, running the console on their own laptop at the
sound position, next to a physical mixing desk and a Dante interface. They are
AV people: comfortable with channels, dBFS, gates, routing, and log lines. They
are not the person who built this, and it is sometimes not the same person two
weeks running.

Their context is the hard part. They operate it *during* a live service, in a
dim room, reading it at arm's length while also mixing front-of-house. A wrong
read or a fumbled control costs the congregation its translation, and nobody
finds out for several minutes.

The job: get translated audio into listeners' ears, on the right channels, for
the length of a service, and know at a glance that it is still working.

## Product Purpose

Real-time speech translation for a multilingual congregation. A speaker on stage
is transcribed, translated, and spoken in one or two target languages
simultaneously, each routed to its own channel of the house interface.

Success is a service where nobody thinks about the console. Failure is silence
that goes unnoticed — which has happened, and is the single thing the design
must make impossible.

## Brand Personality

Instrument, not app. Calm, precise, unmistakable. It should read as a piece of
professional AV equipment that happens to run in a browser: the same register as
Dante Controller or a console's software surface.

It never chats, never celebrates, and never hides a problem behind a friendly
tone. It states what is true.

## Anti-references

- **Consumer-simple app UI.** The team explicitly does not want this dumbed
  down. Density is respect, not clutter.
- **SaaS dashboard aesthetics** — hero metric cards, soft gradients, pill
  everything, generous whitespace as a substitute for hierarchy.
- **Dribbble / gallery "nice UI".** Those reward screenshot beauty; this rewards
  legibility at arm's length under time pressure.
- **Serve Funding branding.** Different project entirely. This has its own
  identity.
- Decorative motion of any kind. Nothing on this screen should move unless it is
  reporting a change in state.

## Design Principles

1. **Signal over chrome.** Every pixel either reports state or gets out of the
   way. Colour means something or isn't used.
2. **Answer "is it working?" without being asked.** The console shows that audio
   is reaching the room continuously, not only when someone goes looking.
3. **Readable across a dim booth.** The status band is the one thing that must
   land from three metres. Nothing is allowed to compete with it.
4. **Live controls and setup controls do not mix.** Anything that can break a
   running service stays off the operating surface.
5. **Honest gaps.** Where the system genuinely has no data (a feed that reports
   no utterance count), it says so rather than showing a zero.

## Accessibility & Inclusion

- Colour is never the sole carrier of meaning. Every state colour is paired with
  a word (`ON AIR`, `IDLE`, `FAILED`) — the operator may be red/green colour
  blind and is definitely working in low light.
- Body and caption text at ≥4.5:1 against its surface; micro-labels are
  metadata and held to ≥3:1.
- Visible focus rings on every control; the whole surface is keyboard reachable.
- No motion is required to understand any state.
