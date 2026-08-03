/// A test tone built in memory as a WAV, so the diagnostic pages stay
/// self-contained — no asset to host, nothing to fetch, and they run from any
/// origin over HTTPS.
///
/// Distinct from lib/testTone.ts, which is the console's Web Audio output
/// check. This one must be a *file* a media element can play: the iPhone run on
/// 2026-08-02 established that media-element playback survives a locked screen
/// while an AudioContext is interrupted, so anything measuring background
/// behaviour has to avoid Web Audio entirely.

/// 8 kHz is plenty for a blip and keeps five minutes under ~5 MB, which
/// generates instantly even on an old phone.
export const TONE_SAMPLE_RATE = 8000;

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

/// Mono 16-bit PCM WAV of `seconds`, sampled from `sample(t)`.
export function encodeWav(
  seconds: number,
  sample: (t: number) => number,
  sampleRate = TONE_SAMPLE_RATE,
): Blob {
  const frames = Math.floor(sampleRate * seconds);
  const buffer = new ArrayBuffer(44 + frames * 2);
  const view = new DataView(buffer);
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + frames * 2, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) {
    const v = Math.max(-1, Math.min(1, sample(i / sampleRate)));
    view.setInt16(44 + i * 2, v * 32767, true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/// One blip per second so a listener can hear, with the screen dark, whether
/// audio is still arriving — and can count the gap if it stops.
///
/// The quiet continuous carrier underneath is not decoration: Opus DTX stops
/// transmitting during true silence, which stalls the receiver's sample counter
/// and reads as a suspension that never happened.
export function blipSample(t: number): number {
  const blip = t % 1 < 0.08 ? Math.sin(2 * Math.PI * 660 * t) * 0.22 : 0;
  const carrier = Math.sin(2 * Math.PI * 110 * t) * 0.008;
  return blip + carrier;
}

export function blipToneUrl(seconds: number): string {
  return URL.createObjectURL(encodeWav(seconds, blipSample));
}

export function silenceUrl(seconds: number): string {
  return URL.createObjectURL(encodeWav(seconds, () => 0));
}
