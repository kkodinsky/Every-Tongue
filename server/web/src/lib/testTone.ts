/// Builds a short 16 kHz mono 16-bit PCM WAV in memory — the same shape Azure's
/// synthesized utterances arrive in — so the console can push a known-good
/// signal through the real output path and prove whether audio reaches the
/// interface, without needing a microphone or a live translation session.

/// Default beep length. Long enough to walk-verify: the operator clicks Test,
/// looks up at the interface's meters (or listens on the far side of the
/// room), and still catches the tone. The original 0.6 s was gone before
/// anyone's attention arrived — the field report that set this length.
export const TEST_TONE_SECONDS = 2.5;

export function makeToneWav(
  seconds = TEST_TONE_SECONDS,
  frequency = 440,
  sampleRate = 16000,
): ArrayBuffer {
  const samples = Math.floor(sampleRate * seconds);
  const dataBytes = samples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM header size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);

  // Fade in/out so the beep doesn't click, which on a PA sounds alarming.
  const fade = Math.min(samples / 4, sampleRate * 0.02);
  for (let i = 0; i < samples; i++) {
    const envelope = Math.min(1, i / fade, (samples - i) / fade);
    const value = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 0.3 * envelope;
    view.setInt16(44 + i * 2, Math.round(value * 32767), true);
  }
  return buffer;
}
