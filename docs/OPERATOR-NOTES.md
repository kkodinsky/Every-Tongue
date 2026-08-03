# Operator notes

Field recipes for the sound team. Everything uses controls already in the
console — no special builds.

## Listeners on their phones

Congregants hear the translation on their own phone and earbuds instead of a
receiver headset. Audio goes direct over the church wifi; nothing leaves the
building.

**Off by default, and the setting lives in that browser** — ticking it on one
laptop does not tick it on another.

1. Settings → Preferences → **Listeners on their phones**.
2. **Go Live.** The room only opens then.
3. The **Listeners** card shows the code, a QR, and a live count. **Show big**
   fills the screen for projecting.

Congregants scan the QR, or open `/listen.html` and type the code. The code is
new every time you go live, so no printed sign can carry it.

A phone that won't connect is almost always the network: same wifi as the
console, not cellular, not a guest SSID that stops devices seeing each other.

> `/broadcast.html` is a **test rig**, not the service — it sends a blip tone,
> not the translation. Use the console.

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

- **Electrical** — their channel is summed into the mix you sent the console.
  Fixable: send an aux/matrix carrying **only the speaker's mic**, and pick that
  channel in Settings → input channel.
- **Acoustic** — their amplified voice reaches the speaker's own capsule through
  the air, so it rides in however you route the send. No routing fixes this.
  Keep the interpreter out of the speakers covering the pulpit, or out of the
  house mix entirely if the console already covers those languages.

Occasional acoustic bleed is normal — a translated line repeating what was just
said. Chase it only if listeners notice.

## Two languages on a plain stereo sound card

No Dante needed. Any stereo output (USB dongle, laptop jack) is two mono
channels:

1. Settings → enable both feeds (e.g. English + Russian).
2. Feed 1 output → **ch 1 mono** (left); feed 2 → **ch 2 mono** (right).
3. Pick the stereo device as the output device.

Left ear = language A, right ear = language B. A splitter cable or the board's
two returns makes that two independent feeds.

## Feeding Zoom / Teams

For **remote** listeners — those in the room should use their phones (above).
Route the console's output into a loopback device and use it as the meeting mic:

1. Install **BlackHole** (macOS) or **VB-CABLE** (Windows), both free.
2. Console: Settings → output device → the loopback device (e.g. "BlackHole
   2ch"), whole device or one channel.
3. Zoom/Teams on the same machine: microphone → that same device.

The meeting hears exactly what the console speaks. Per-machine and desktop-only.
