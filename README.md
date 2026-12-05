# Church Live Translate

Real-time sermon translation, run from a church's own sound desk.

A laptop at the sound position takes an aux send from the mixing desk, and the
preacher's words come back as translated speech on the house channels, as live
captions on a screen, and — if the church wants it — as audio on congregants'
own phones. Two languages can run at once, each on its own output channel.

It is in use in a church in Tallinn, translating Estonian services into Russian
and English most Sundays. It was built for that room first and generalised
afterwards, which is worth knowing when you read the rest of this.

## What it actually is

Four web surfaces and no native app:

| | |
|---|---|
| **Console** — `/console` | The operator's instrument, run on the booth laptop in Chrome or Edge. Meters, gate, routing, captions, event log. |
| **Remote** — `/remote` | The same instrument on the booth's own phone or tablet, paired to one console. Mirrors it and can drive it — for the desk where the laptop is also running the slides. |
| **Listener page** — `/listen` | What a congregant opens on their phone. Types a room code, picks a language, listens. Written in the listener's own language. |
| **Landing page** — `/` | The public page, for a church deciding whether to try it. |

## How the audio moves

```
pulpit mic → mixing desk → aux send → laptop (console)
                                         │
                            engine (Gemini Live)
                                         │
                    ┌────────────────────┴────────────────────┐
              house channels                          congregants' phones
        (headset transmitters, hall,                (WebRTC, direct over the
         a channel of your interface)                church's own network)
```

Listener audio is peer-to-peer. Once a phone and the console have swapped a
connection offer through the server, the audio goes straight across the
church's LAN and never touches our infrastructure — which is why the phone
feature costs nothing to run and why it works on a church wifi with no
internet to spare.

The remote surface rides the same path for the same reason. A paired device
swaps one connection offer through the server and everything after that — the
console's state, the sermon's captions, the operator's commands — crosses the
church's own network directly. None of it reaches us.

## Translation engine

**Gemini Live Translate**, and only that. It mimics the speaker's voice, speaks
Estonian and Ukrainian, and runs two languages at once on separate output
channels.

The OpenAI Realtime engine was removed on 2026-08-20. It could not speak
Estonian — the language this was built for — and ran one feed where a desk runs
two, so it was a second code path that could never carry the actual service.
Azure went on 2026-08-17. The benchmark summary was removed from the tree.
One result from that comparison still matters, and it names no recording:
on code-switched bilingual audio, Gemini lost to the OpenAI path that has
since been removed.

Gemini Live is a preview API and has changed under this console before, so with
one engine there is no software fallback. Read
`server/web/src/lib/geminiLive.ts` before trusting it with something that
matters.

It takes your own API key — the only credential there is, since the built-in key
was removed on 2026-08-19 — and the translation is billed by Google directly to
you. [How to get one](docs/API-KEYS.md), including the privacy difference
between Google's free and paid tiers: the free tier trains on what you send it,
which matters more for a sermon than for most things.

## Running your own

You need a Vercel project, an Upstash Redis store (for the few hundred bytes of
connection setup each phone needs), and a Google AI Studio API key.

```bash
git clone https://github.com/kkodinsky/ChurchLiveTranslate
cd ChurchLiveTranslate/server
npm install
npm run dev          # console at http://localhost:5173/console
```

Deployment, environment variables, and the optional church-accounts layer are
documented in [`server/DEPLOY.md`](server/DEPLOY.md). The console's Setup tab
walks a new operator through the rest, pointing at each real control in turn.

**Nothing here requires an account with us.** A church can run the whole thing
on its own key, with its settings in its own browser, and never sign in.
Accounts exist only so a church's configuration follows it to whatever laptop
is at the desk that week.

## Things worth knowing before you rely on it

- **Chrome or Edge.** It leans on `setSinkId` and multi-channel WebAudio, which
  Safari and Firefox do not implement compatibly.
- **Gemini Live is a preview API, and it is the only engine.** It has changed
  under us before — sessions that expire on a fixed clock, and a socket that
  closes on any field it does not recognise. There is no second engine to fall
  back to, so the fallback is a human interpreter.
- **Audio is never recorded or stored.** It passes through and is gone.
- **The event log is stored when the console is signed in, and readable for 90 days.** Its
  lines — language names, audio device names, room codes, connection states,
  error messages — are kept with the organization's account so a past service
  can be read back (Live → Event log → Past sessions). Never captions, audio
  or keys. A deployment without accounts stores nothing.
- **The failure this is designed around is silence nobody notices.** That is
  why the console shows a meter, a gate, spoken-utterance counts and an event
  log rather than a green tick, and why the Setup checklist refuses to call an
  input working until the meter has actually seen signal.
- **A booth that runs the slides on the same laptop should pair a remote.**
  Settings → Preferences → Remote control. Otherwise the console spends the
  sermon behind the presentation software, which is the failure above with the
  lights off. A dedicated machine for the console is the better fix and costs
  nothing to try; the remote is worth having either way, because whoever has to
  act on a problem is usually not sitting at the desk.

## Repository layout

```
server/web/        the four web surfaces (Vite, TypeScript, no framework)
server/api/        Vercel function: WebRTC signalling for listeners
supabase/          schema, auth email templates, church-accounts layer
docs/              benchmarks, operator notes, testing procedures
DESIGN.md          the design system, and why each surface looks as it does
PRODUCT.md         who the operator is and what failure means to them
```

`DESIGN.md` and `PRODUCT.md` are the two worth reading if you plan to change
anything: most of what looks like an arbitrary choice in this codebase is
answered in one of them.

## Contributing

Issues and pull requests are welcome. The code is commented heavily and on
purpose — the comments explain *why*, especially where something looks odd, and
a change that invalidates one should update it.

Tests: `npm test` in `server/`. Types: `npm run typecheck`.

## Licence

[GNU Affero General Public License v3.0](LICENSE). Copyright © 2026 Kyler
Kodinsky.

In plain terms: **a church can run this, change it, and self-host it freely,
and owes nobody anything.** What the AGPL adds over an ordinary GPL is section
13 — if you run a *modified* version as a service other people use over a
network, you have to make your source available to those users. That is
deliberate. It keeps the thing usable by any congregation that wants it while
stopping it from being quietly turned into somebody's closed product.
