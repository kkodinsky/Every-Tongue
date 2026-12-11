# Operator notes

Field recipes for the sound team. Everything uses controls already in the
console — no special builds.

## Setting up a console for the first time

**The console moved to `/console`.** The site root is now the public page a
church finds by searching; its "Set up your church" button opens the console.
Update the booth laptop's bookmark — the old root URL now shows the public page,
not the desk.

The console asks who you are first: sign in, or create an account, or take the
quiet **"Use this console without an account"** link, which keeps the old
behaviour of settings living in that browser. A church that signs in gets its
setup on any laptop at the desk; a church that never signs in loses nothing it
had before.

Then it lands on **Setup** — the list of everything it still
needs, in signal order. Work down it; each row says what is true right now, and
flips to `SET` on its own when it is satisfied. Nothing is remembered, so the
list is as honest on the fiftieth Sunday as on the first — a row that goes back
to `NEEDED` is telling you something changed.

1. **Account** — how translation gets paid for: your church's own provider key,
   in Settings → Account & key → *Add a key*. Usage bills to your church's account,
   and the key never leaves this browser — it goes straight to Google and never
   to us. There is no other option; the shared passphrase that used to
   run on somebody else's account was removed on 2026-08-19.

   One consequence worth knowing: signing in on a *new* laptop brings back every
   other setting, but not the key. Somebody has to paste it once per machine.
2. **Languages** — Settings → Languages. Which languages it speaks: one feed
   per language, as many as you add. Each is its own billed session, and the
   line under the list says how many this computer should run at once. (The translation model, if you want to change it from the default, is under Settings → Account & key.)
3. **Sound in** — pick the desk's send in Settings → Sound, then talk into the
   speaker's mic. This row only completes when the meter actually moves: a
   correctly chosen device carrying nothing is the failure nobody notices.
4. **Sound out** — pick the output, then **Test audio output** and listen. The
   console can only tell you it sent the beep; whether it reached the room is
   your ears' job.
5. **Phones** — always on, see below.

**Live is the only screen that locks.** Until the console has an API key (or
included translation time on a signed-in account) it cannot reach a translator,
so Go Live would be a lie. Settings
always opens, because that is where the credential is entered.

Settings live in *this browser on this laptop*. A different machine — or a
cleared browser — starts from an empty list.

## Listeners on their phones

Congregants hear the translation on their own phone and earbuds instead of a
receiver headset. Audio goes direct over the church wifi; nothing leaves the
building.

**Always on** (since 2026-12-11 — there is no switch). Every Go Live opens
the phone room.

1. **Go Live.** The room only opens then.
2. The **Listeners** card shows the code, a QR, and a live count. **Show big**
   fills the screen for projecting.
3. To stop phones for one service, press **Close room** on the card (with
   phones listening it asks a second time). It opens again at the next Go
   Live, and nothing is saved. **Reopen the room** brings it back mid-service.

If the organization's account cannot open a phone room (no plan, or signed
out), the card says so and the event log notes it once; translation to the
desk outputs runs as normal.

Congregants scan the QR, or open the listener page (`/listen`) and type the code.
By default the code is new every time you go live, so no printed sign can carry
it — see below if you want one that can.

A phone that joins starts **silent**: the listener reads along until they tap
**Turn sound on**, so nobody's phone announces itself mid-sermon before their
earbuds are in.

A phone that won't connect is almost always the network: same wifi as the
console, not cellular, not a guest SSID that stops devices seeing each other.

### Languages you did not configure

A visitor whose language is not one of your feeds can still pick it on
their phone. The console opens a translation for it there and then — audio to
that phone only, never onto a headset channel — and drops it again once nobody
is listening.

Settings → Phones & QR code → **Let phones choose any language** turns this on
or off. **Off on a new console**, so phones are offered only the languages your
desk is running until you turn it on. Each language a phone starts is another
session, billed to your organization's own API key — or, on a deployment with
billing switched on and no key selected, spending its included time. A console
that had phones switched on
before this setting changed (and had not set the old on-request number to 0)
starts with it on.

How many may run *at the same time* is not a number you set: the console allows
what this laptop should carry (the suggestion under Settings → Languages) less
the languages your desk is running, so phones cannot overload it mid-service.
A console updated from an older version keeps its old **Languages started on
request** number as an upper limit (2, if phones were on and you never changed
it). It stays the limit if you switch the setting off and on again.

While one is running, the Live screen shows it — a feed tile in ENGINE reading
*on request · phones*, with the same state word and utterance count as your own
feeds, and a line in the **Listeners** card naming them against the ceiling
(e.g. `On request: Korean — 1/2 extra feeds`). Nothing starts without appearing
there.

The congregant's side: their language is offered in the picker, and when they
pick one nobody is speaking yet the page tells them so, in their language, and
says it takes a few seconds to start. Feeds are dropped about a minute and a
half after their last listener leaves — long enough that someone stepping into
the foyer and coming back does not pay for another start.

### A printed QR (permanent room code)

Settings → Phones & QR code → **Permanent room code**. Set one (or hit **Suggest**)
and the room opens on that code every week, so the QR never changes and can go
on the bulletin, a sign by the door, or a card in the pew. The Live screen
shows the code and its QR even before you go live, so **Show big** is where you
photograph or screenshot the one to print.

A phone that scans the sign before the service sees the languages appear by
itself when you go live. One that also tapped **Start listening** early is
told "this service hasn't started yet", and then starts listening by itself the
moment you go live — no re-scan, no refresh, no second tap — as long as the
page is still open on the screen.

Leave the field blank to keep the old behaviour, a fresh code per service. The
trade is yours to make: a permanent code is a permanent thing to guess, and
what a guesser gets is the service you are already broadcasting to the room.

The code on the sign does not let anyone *run* your room. When the console goes
live it claims the code with a secret only it holds, and only that console can
answer phones or publish languages under it. Two things follow. A console that
crashes mid-service and is reopened on the same laptop takes its room straight
back. And if the event log ever says **room XXXXXX is held by another
console**, some other console is live on your permanent code right now — a
second laptop at the desk, or another church that picked the same six letters.
Stop the other one — stopping hands the code back at once, so a rehearsal on
the office laptop does not block the booth laptop minutes later — or pick a
different code and reprint the sign. A console that vanished without stopping
(a crash, a shut lid) lets go on its own in about three minutes.

> `/broadcast.html` is a **test rig**, not the service — it sends a blip tone,
> not the translation. Use the console.

## Watching the console from a phone or tablet

For the desk where the laptop running the translation is also running the
slides. The console then spends the whole sermon behind the presentation
software, and a translation that dies is a translation nobody sees die — which
is the one failure this console is built to make impossible.

A **remote** is that console on a device you can hold. It shows the same meter,
the same feeds, the same words, the same event log, and it can go live, hold,
resume, end the session, move the gate and volume, open or close the listener
room, and start a language on request.

**Always on (since 2026-12-11), and it pairs to one console.** There is no
switch. What keeps a stranger out is the pairing code, which only appears in
Settings, blurred.

1. Console: Settings → Remote control. Click the blurred code to show it; it
   blurs itself again after about five seconds.
2. Point the phone or tablet's camera at the code. It opens the remote page
   already paired, and stays paired — the device reconnects on its own after it
   sleeps, and after the console restarts.
3. If the camera will not read it, the line under the code is the same link;
   paste it into **Or paste the pairing link** on the device.

Anyone who sees the code can control the session, so show it only at the
desk. **Unpair all devices** makes a new code and disconnects every device.
A remote's **Phones** switch closes or reopens the listener room for that
session only, like **Close room** on the Live screen.

Everything after pairing goes device-to-laptop over the church's own network,
like listener audio. Nothing about the service passes through our servers.

**Read the top line.** The band says which console this is and the state of the
link to it: `LINKED` means what you are reading is current. If the link goes,
the page says so and greys everything except the band — every number on it is
then of unknown age, and the device tells you rather than showing you a service
that stopped being true minutes ago.

**Anyone at the desk can see what the device did.** Every command lands in the
console's event log in words (`remote: hold`, `remote: gate -40 dBFS`), and the
console's status band shows `remote` while a device is connected. Nobody
standing at the laptop should have to guess why the session was held.

**What it cannot do.** It is not a second console: it holds no audio, and the
service does not depend on it. Close it, drop it, run out of battery — the
translation carries on. Routing, devices, languages and the API key stay on the
console, because those are set before a service and not from a pew.

**One code for every device.** *Unpair all devices* mints a new one, so every
device that had the old one has to scan again. Do that when a device is lost or
leaves with somebody.

**It has to be the https address.** Pairing uses browser cryptography that only
works on a secure address, so a phone opening `http://192.168.…` on the church
wifi cannot pair — the page says so rather than failing at the handshake. Use
the same https address the console is on. The two devices still
have to be on the same wifi after that, because the connection between them is
direct.

**The better fix, if you can:** give the console its own machine — an old laptop
or a mini PC at the desk that does nothing else. Sharing with the slides means
sharing one screen, one set of USB ports, and one browser's attention. Pair a
remote anyway; whoever has to act on a problem is usually not the person sitting
at the desk.

## The input gate (Live screen)

Silences capture below a dBFS floor **before it reaches the translator**, so the
recognizer stops chewing on HVAC rumble and between-speaker chatter.

- The meter is **pre-gate**; the amber mark is the floor. Signal left of the
  mark is not being sent.
- Set the floor in the gap between the room's noise floor and the speaker's
  quietest level — usually −55…−40 dBFS. Watch it during speech and during
  silence; the mark goes between them.
- Fully left = **off**, which is the default. A gate set too high silently
  swallows quiet speech — worse than a little noise.

## Interpreter bleed

The gate cannot remove the stage interpreter's voice: a gate knows *how loud*,
never *who*, and someone close to a mic is louder than the distant speaker.
Do not try to solve this with the gate. Raising the floor far enough to lose
the interpreter loses the speaker first.

### Check this before every service — 10 seconds

With the console open on Settings (or Live before you go live), have someone
**talk into the interpreter's mic** and watch the input meter.

- Meter moves → their voice is in the console's channel. Fix it below, now.
- Meter stays down → the send is clean. Go.

This is the check that was skipped on 2026-08-30, when the overall mix was
sent to the console for most of a service and every translated line came out
twice. Nobody found it from the desk; confused listeners found it, minutes in.

The meter moves for either kind of bleed below, which is the right answer to
"is the interpreter reaching the input" but does not say which one you have.
To tell them apart: close the speaker's mic channel and talk into the
interpreter's mic again. Still moving means their signal is in the send.

### The two kinds

- **Electrical** — their channel is in the mix you sent the console. This is
  the common one, and it usually takes one specific form: **the main mix got
  used as the send.** That is what happened on 2026-08-30 — the overall mix
  went to the laptop, so the app heard everything the house heard, interpreter
  included. Fixable: send an aux/matrix carrying **only the speaker's mic**,
  and pick that channel in Settings → Sound → Input channel. A fader pulled down works
  for the rest of the service; the aux send works every week without anyone
  remembering.
- **Acoustic** — their amplified voice reaches the speaker's own capsule
  through the air, so it rides in however you route the send. No routing fixes
  this. Keep the interpreter out of the speakers covering the pulpit, or out of
  the house mix entirely if the console already covers those languages.

Occasional acoustic bleed is normal — one translated line repeating what was
just said, once or twice in a service. Chase that only if listeners notice.
A *pattern* of doubled lines is not acoustic bleed and is not normal: it is
the electrical case, and it is fixed at the desk in one move.

**The console now says so, under the gate fader.** It watches its own source
transcript, and when that starts alternating Latin and Cyrillic — Estonian
sentence, Russian sentence, Estonian sentence — it prints a caution line in
the INPUT section and writes it to the event log. That is the electrical case
above, caught while the service is still running instead of by a listener
afterwards. It takes a couple of minutes of the pattern to appear on purpose:
one crossing is a quoted verse, not a fault.

It cannot see an interpreter working between two languages that share the Latin
alphabet (Estonian and English, Estonian and Finnish) — there is no alphabet
change to notice. Nothing about it touches the audio: it never moves the gate,
never changes the level, never stops the session. The fix is still the aux send,
and it is still yours to make.

### There is no interpreter switch any more

Settings used to have *Someone also interprets out loud in the room*, which
added a sentence to every session asking the translator to skip what the
interpreter had already said. It was removed on 2026-12-11: nobody could tell
whether it worked. Proper echo protection is planned. Until then the aux send
is the fix, and the warning above still tells you when it is needed.

## Two languages on a plain stereo sound card

No Dante needed. Any stereo output (USB dongle, laptop jack) is two mono
channels:

1. Settings → Languages → **Add another language** so there are two feeds (e.g.
   English + Russian).
2. Feed 1 output → **ch 1 mono** (left); feed 2 → **ch 2 mono** (right).
3. Pick the stereo device as the output device.

Left ear = language A, right ear = language B. A splitter cable or the board's
two returns makes that two independent feeds.

## Feeding Zoom / Teams

For **remote** listeners — those in the room should use their phones (above).
Route the console's output into a loopback device and use it as the meeting mic:

1. Install **BlackHole** (macOS) or **VB-CABLE** (Windows), both free.
2. Console: Settings → Sound → Output → the loopback device (e.g. "BlackHole
   2ch"), whole device or one channel.
3. Zoom/Teams on the same machine: microphone → that same device.

The meeting hears exactly what the console speaks. Per-machine and desktop-only.
