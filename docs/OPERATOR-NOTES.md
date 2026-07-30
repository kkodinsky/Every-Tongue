# Operator notes

Field recipes for the sound team. Everything here uses controls that already
exist in the console — no special builds.

## Two languages on a plain stereo sound card

You do not need the Dante interface for two simultaneous languages. Any
stereo output (a USB headphone dongle, the laptop jack) exposes two mono
channels:

1. Settings → enable both feeds (e.g. English + Russian).
2. Set feed 1's output to **ch 1 mono** (left) and feed 2's to **ch 2 mono**
   (right).
3. Pick the stereo device as the output device.

Left ear = language A, right ear = language B. A splitter cable or the
board's two returns turns that into two independent listener feeds.

## Feeding Zoom / Teams (the "virtual sound card")

To put a translated feed into a Zoom or Teams meeting for remote listeners,
route the console's output into a loopback device and use that device as the
meeting's microphone:

1. Install a loopback driver — **BlackHole** (macOS, free) or **VB-CABLE**
   (Windows, free).
2. In the console: Settings → output device → the loopback device
   (e.g. "BlackHole 2ch"). Whole device, or a channel of it.
3. In Zoom/Teams on the same machine: microphone → the same loopback device.

The meeting hears exactly what the console speaks. This is per-machine and
desktop-only — phones can't host virtual audio devices.

## The input gate (Gate slider on the Live screen)

The gate silences capture below a dBFS floor **before it reaches the
translator**, so the recognizer stops transcribing HVAC rumble and distant
chatter between speakers.

- The meter shows the **pre-gate** signal; the amber mark is the floor.
  Signal left of the mark is not being sent.
- Set the floor in the gap between the room's noise floor and the speaker's
  quietest level — usually −55…−40 dBFS. Watch the meter during speech and
  during silence; the mark goes between them.
- Slider fully left = **off**. Off is the default: a gate set too high
  silently swallows quiet speech, which is worse than a little noise.

What the gate can NOT do: remove the stage interpreter's voice from the
speaker's mic. A gate only knows *how loud*, never *who* — a person close to
the mic is louder than the speaker, so no threshold passes one and blocks the
other. Bleed is fixed at the board: give the console an aux/matrix send
carrying **only the speaker's mic**, and pick that channel in Settings →
input channel.
