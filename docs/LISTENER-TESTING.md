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
- A laptop on the same wifi, to send the audio from. **You do not need Kyler for
  this** — see below.

## Sending the audio

You can run the whole thing yourself, on your own schedule:

1. On a laptop on the church wifi, open
   **church-translate-token-nine.vercel.app/broadcast.html**
2. Press **Start broadcasting**. A six-character code appears, with a QR beside
   it.

That page sends a test beep rather than a real sermon, which is exactly what
these tests need — we are checking whether audio keeps *flowing*, not what it
says. (Don't use that page during an actual service; the real thing lives in the
console.)

If Kyler happens to be running the console live, you can join that instead — the
code and QR are on its Live screen. Either works.

## Joining

**Fastest way:** point your phone's camera at the **QR code** on the console's
Live screen (Kyler can press *Show big* to fill the screen with it). That opens
the page with the code already filled in — you only pick your language and tap
**Join**.

Or by hand:

1. On your phone, open: **church-translate-token-nine.vercel.app/listen.html**
2. Type the **six-character code** shown on the console's Live screen.
3. Pick your **language**.
4. Tap **Join**.

Status should reach `connected` within about five seconds, and you should hear a
sound. **If you don't hear anything, say so** — that's a real result, not you
doing it wrong.

## The tests

Each one prints its own verdict on the page. Screenshot it, or tap **Copy log**
and send that.

### 1. Does it keep playing when the phone locks? (2 minutes)

The important one. A sermon is long and people put their phones in a pocket.

1. Join, confirm you can hear it.
2. Tap **Begin window**.
3. **Lock your phone.** Wait at least 30 seconds. Keep listening.
4. Unlock, go back to the page, tap **End window**.
5. Read the verdict.

`survived a locked screen` is a pass. `suspended when locked` or `partial` is a
fail — and a useful one, so report it either way.

### 2. Does it last a whole service? (40 minutes, mostly unattended)

Same as above but leave it much longer. Tap **Begin window**, put the phone down
somewhere and go do something else for 40 minutes, then come back and tap
**End window**. It doesn't need watching.

### 3. Low Power Mode (2 minutes)

Turn on Low Power Mode (iPhone) or Battery Saver (Android), then repeat test 1.
Phones behave differently when the battery is low, and someone at the event will
be.

### 4. Several phones at once

Two or three of you join at the same time and confirm everyone hears it. The
console shows a listener count — it should match how many of you joined.

## What to send back

For each test:

- **Phone and OS version** (e.g. "iPhone 14, iOS 26.1" or "Pixel 8, Android 15")
- Whether you actually **heard** audio
- The **verdict** the page printed
- The log, if it failed

The phone/OS detail matters more than it looks. The only successful test so far
was on a beta version of iOS, which nobody at the event will be running — so a
plain, up-to-date phone is exactly the data we're missing.

## If it doesn't work

Not a problem, it's what testing is for. Useful things to note:

- **Stuck on `connecting` or says `failed`** — almost always the wifi. Check the
  phone isn't on cellular, and that it's on the same network as the laptop, not
  a guest one.
- **Says `connected` but silent** — the most valuable failure to report. Send
  the log.
- **Was working, then stopped** — note roughly when, and what you'd just done
  (locked it, switched apps, a call came in).
