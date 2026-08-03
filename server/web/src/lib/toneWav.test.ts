import { describe, expect, it } from "vitest";
import { blipSample, encodeWav, TONE_SAMPLE_RATE } from "./toneWav";

async function header(blob: Blob): Promise<{ view: DataView; ascii: (o: number, n: number) => string }> {
  const view = new DataView(await blob.arrayBuffer());
  const ascii = (offset: number, length: number) =>
    Array.from({ length }, (_, i) => String.fromCharCode(view.getUint8(offset + i))).join("");
  return { view, ascii };
}

describe("encodeWav", () => {
  it("writes a mono 16-bit PCM header a media element can play", async () => {
    const { view, ascii } = await header(encodeWav(1, () => 0, 8000));
    expect(ascii(0, 4)).toBe("RIFF");
    expect(ascii(8, 4)).toBe("WAVE");
    expect(ascii(12, 4)).toBe("fmt ");
    expect(ascii(36, 4)).toBe("data");
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(8000);
    expect(view.getUint16(34, true)).toBe(16); // bits per sample
  });

  it("declares byte rate and sizes consistent with the frame count", async () => {
    const blob = encodeWav(2, () => 0, 8000);
    const { view } = await header(blob);
    const frames = 8000 * 2;
    expect(view.getUint32(28, true)).toBe(8000 * 2); // byte rate = rate * blockAlign
    expect(view.getUint32(40, true)).toBe(frames * 2); // data chunk size
    expect(view.getUint32(4, true)).toBe(36 + frames * 2); // RIFF size
    expect(blob.size).toBe(44 + frames * 2);
  });

  it("clamps samples instead of wrapping them into noise", async () => {
    const { view } = await header(encodeWav(0.001, () => 5, 8000));
    expect(view.getInt16(44, true)).toBe(32767);
    const { view: negative } = await header(encodeWav(0.001, () => -5, 8000));
    expect(negative.getInt16(44, true)).toBe(-32767);
  });
});

describe("blipSample", () => {
  it("blips at the start of each second", () => {
    expect(Math.abs(blipSample(0.02))).toBeGreaterThan(0.05);
    expect(Math.abs(blipSample(1.02))).toBeGreaterThan(0.05);
  });

  // Opus DTX stops sending during true silence, which stalls the receiver's
  // sample counter and reads as a suspension that never happened.
  it("never goes fully silent between blips, so DTX cannot stall the counter", () => {
    for (const t of [0.3, 0.5, 0.9, 1.4, 2.75]) {
      expect(blipSample(t)).not.toBe(0);
    }
  });

  it("stays within the representable range", () => {
    for (let i = 0; i < 2000; i++) {
      const v = blipSample(i / TONE_SAMPLE_RATE);
      expect(v).toBeGreaterThanOrEqual(-1);
      expect(v).toBeLessThanOrEqual(1);
    }
  });
});
