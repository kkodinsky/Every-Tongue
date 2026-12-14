# Testing listener audio on phones

## What this is

People can now hear the live translation **on their own phone with their own
earbuds**, instead of borrowing a receiver headset.

The console sends the translated audio straight to each phone over the church
wifi. The audio never leaves the building and there's no extra hardware — the
laptop that already runs the translation does all of it.

It works today on one phone. Before we use it at the event we need to know it
works on *your* phones, which is what these tests are for.

## Before you start

- **Your phone must be on the same wifi as the console laptop.** Not cellular
  data. This is the single most common reason it won't connect — the phone and
  the laptop talk to each other directly, so they have to be on the same
  network.
- Bring **earbuds** (wired or Bluetooth, either is fine).
- The console, running on a laptop on that same wifi.

## Starting the console

Run it as you normally would, with one extra step — listener streaming is off
until you switch it on, and the setting is remembered per computer, so it has to
be ticked on whichever laptop you use.

1. Open the console (`/console` on your deployment)
2. **Settings** → Phones & QR code → tick **Listeners on their phones**
3. Still in Settings, check the input device and the target language. For a test
   the laptop's own microphone is fine — you can just talk into it.
4. Back to **Live** → **Go Live**

The **Listeners** card now shows a six-character code and a QR. **Show big**
fills the screen with the QR, which is handy when several people are joining.

The code is new every time you go live, so don't write it down for next time —
unless the console has a **Permanent room code** set in Settings → Phones & QR code,
in which case it is the same every week and the QR can be printed.

## Joining

**Fastest way:** point your phone's camera at the **QR code** on the console's
Live screen. That opens the page with the code already filled in — you only pick
your language and tap **Start listening**.

Or by hand:

1. On your phone, open the listener page (`/listen` on your deployment)
2. Type the **six-character code** shown on the console's Live screen.
3. Pick your **language**.
4. Tap **Start listening**.

The page speaks the language you picked, from the moment you pick it — buttons,
notes and all. Report anything that reads wrong or awkward in your language;
that is a real bug, not nitpicking.

**Sound starts off.** Once you are connected, tap **Turn sound on** (the button
with the speaker on it, lit amber) with your earbuds in. Until then the phone
stays silent and shows the words.

Status should reach `connected` within about five seconds. Now **talk into the
laptop** — after a few seconds, with sound on, you should hear yourself
translated on the phone.

**If you don't hear anything, say so** — that's a real result, not you doing it
wrong.

## The tests

There is no test panel on the page any more — the page is only what a
congregant sees. Every test below comes down to one question: **did the audio
keep playing?** Note what you heard and roughly when, and if something stopped,
what the page said when you looked at it: the Status line while joining, or the
pill at the top once connected (`Connected`, `No audio`, `Reconnecting`, `Lost
signal`).

### 1. Does it keep playing when the phone locks? (2 minutes)

The important one. A sermon is long and people put their phones in a pocket.

1. Join, turn sound on, and confirm you can hear the translation.
2. **Lock your phone.** Keep the earbuds in and keep listening for at least 30
   seconds. Someone should keep talking into the laptop the whole time.
3. Unlock and go back to the page. The pill should still say `Connected`.

Audio that carried on through the whole locked stretch, without a gap, is a
pass. Audio that stopped when the screen locked, or dropped out and came back,
is a fail — and a useful one, so report it either way, with roughly how long
after locking it stopped.

### 2. Does it last a whole service? (40 minutes, mostly unattended)

Same as above but much longer. Join, lock the phone, put it down and go do
something else for 40 minutes, then come back. Is it still playing, and does the
pill still say `Connected`?

Nobody needs to talk for 40 minutes — leave the console live and let the room be
quiet. We are testing whether the phone stays connected, not what it hears. If
the pill says `No audio` while the room is silent, note it, but the real
question is whether the sound comes back: say a few words into the laptop when
you return and confirm you hear them. Do close it down afterwards, though: a
live console is using paid translation credits the whole time it's on air.

### 3. Low Power Mode (2 minutes)

Turn on Low Power Mode (iPhone) or Battery Saver (Android), then repeat test 1.
Phones behave differently when the battery is low, and someone at the event will
be.

### 4. Several phones at once

Two or three of you join at the same time and confirm everyone hears it. The
console's listener count should match how many of you joined.

If two of you pick **different languages**, each should hear their own — worth
checking, since that is what the event actually needs.

### 5. Reading instead of listening (2 minutes)

For anyone who forgot earbuds: the words appear on the page as they are spoken,
and the sound can be turned off so the phone is silent while you read.

1. Join. **Without turning sound on**, read the words appearing under the
   language name — they should follow the speaker within a few seconds.
2. Tap **Turn sound on** and confirm you can hear the translation, with no
   re-joining and no second tap.
3. Tap **Turn sound off**. The button lights amber, the speaker icon crosses
   out, and the phone goes silent.
4. Keep talking into the console. **The words should keep coming.**

Two things worth reporting:

- Whether the words match what you would have heard, in the language you picked
  (if two of you picked different languages, each should see your own).
- Whether the words keep up, or lag badly behind the voice.

Note: reading works with the screen **on**. Unlike the audio, the words are not
expected to survive a locked screen — if you lock the phone with sound off,
expect the text to stop and catch up when you unlock. That is worth confirming,
not a surprise.

## What to send back

For each test:

- **Phone and OS version** (e.g. "iPhone 14, iOS 26.1" or "Pixel 8, Android 15")
- Whether you actually **heard** audio, and whether it **kept playing** for the
  whole test
- If it stopped: roughly **when**, what you had just done, and what the page
  said (the Status line, or the pill at the top)

The phone/OS detail matters more than it looks. The only successful test so far
was on a beta version of iOS, which nobody at the event will be running — so a
plain, up-to-date phone is exactly the data we're missing.

## If it doesn't work

Not a problem, it's what testing is for. Useful things to note:

- **Stuck on `connecting` or says `failed`** — almost always the wifi. Check the
  phone isn't on cellular, and that it's on the same network as the laptop, not
  a guest one.
- **Says "this service hasn't started yet"** — the console isn't on air yet. The
  page keeps checking on its own; leave it open.
- **Says `Connected` but silent** — check you tapped **Turn sound on** first. If
  you did, this is the most valuable failure to report; the phone model and OS
  version matter most here.
- **Was working, then stopped** — note roughly when, and what you'd just done
  (locked it, switched apps, a call came in).
