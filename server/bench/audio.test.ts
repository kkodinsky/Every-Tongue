import { describe, expect, it } from "vitest";
import { decodeWav, encodeWav, floatToPcm16, toInputRate } from "./audio";

function tone(rate: number, seconds: number, hz: number): Float32Array {
  const out = new Float32Array(Math.round(rate * seconds));
  for (let i = 0; i < out.length; i++) out[i] = 0.5 * Math.sin((2 * Math.PI * hz * i) / rate);
  return out;
}

function wav(channels: number, rate: number, bits: 16 | 24 | 32, frames: number[][], float = false): Buffer {
  const width = bits / 8;
  const data = Buffer.alloc(frames.length * channels * width);
  frames.forEach((frame, f) =>
    frame.forEach((v, c) => {
      const at = (f * channels + c) * width;
      if (float) data.writeFloatLE(v, at);
      else if (bits === 16) data.writeInt16LE(Math.round(v * 0x7fff), at);
      else if (bits === 24) data.writeIntLE(Math.round(v * 0x7fffff), at, 3);
      else data.writeInt32LE(Math.round(v * 0x7fffffff), at);
    }),
  );
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(float ? 3 : 1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * width, 28);
  header.writeUInt16LE(channels * width, 32);
  header.writeUInt16LE(bits, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe("decodeWav", () => {
  it("round-trips what encodeWav writes", () => {
    const samples = tone(16000, 0.1, 440);
    const decoded = decodeWav(encodeWav(floatToPcm16(samples), 16000));
    expect(decoded.rate).toBe(16000);
    expect(decoded.samples.length).toBe(samples.length);
    for (let i = 0; i < samples.length; i += 97) expect(decoded.samples[i]).toBeCloseTo(samples[i]!, 3);
  });
  it("mixes channels down and reads 24-bit, 32-bit and float", () => {
    expect([...decodeWav(wav(2, 48000, 16, [[0.5, -0.5], [0.25, 0.75]])).samples].map((v) => +v.toFixed(3))).toEqual([0, 0.5]);
    expect(decodeWav(wav(1, 44100, 24, [[0.5]])).samples[0]).toBeCloseTo(0.5, 4);
    expect(decodeWav(wav(1, 44100, 32, [[-0.25]])).samples[0]).toBeCloseTo(-0.25, 4);
    expect(decodeWav(wav(1, 44100, 32, [[0.125]], true)).samples[0]).toBeCloseTo(0.125, 6);
  });
  it("skips chunks it does not know before the audio", () => {
    const plain = wav(1, 16000, 16, [[0.5], [0.25]]);
    const list = Buffer.concat([Buffer.from("LIST"), Buffer.from([3, 0, 0, 0]), Buffer.from("abc"), Buffer.from([0])]);
    const withList = Buffer.concat([plain.subarray(0, 36), list, plain.subarray(36)]);
    expect(decodeWav(withList).samples.length).toBe(2);
  });
  it("refuses what it cannot decode, and says how to fix it", () => {
    expect(() => decodeWav(Buffer.from("ID3 this is an mp3"), "sermon.mp3")).toThrow(/sermon\.mp3 is not a WAV.*ffmpeg/);
    const mulaw = wav(1, 8000, 16, [[0]]);
    mulaw.writeUInt16LE(7, 20);
    expect(() => decodeWav(mulaw)).toThrow(/unsupported WAV/);
  });
});

describe("toInputRate", () => {
  it("leaves 16 kHz alone", () => {
    const samples = tone(16000, 0.1, 300);
    expect(toInputRate({ samples, rate: 16000 })).toBe(samples);
  });
  it("brings 48 kHz down to the right length with the tone intact", () => {
    const out = toInputRate({ samples: tone(48000, 1, 1000), rate: 48000 });
    expect(out.length).toBe(16000);
    let peak = 0;
    for (let i = 2000; i < 14000; i++) peak = Math.max(peak, Math.abs(out[i]!));
    expect(peak).toBeGreaterThan(0.45);
    expect(peak).toBeLessThan(0.55);
  });
  it("removes what 16 kHz cannot carry instead of folding it into the speech band", () => {
    // 11 kHz is above the 8 kHz limit; decimating without a filter would alias it to 5 kHz at full level.
    const out = toInputRate({ samples: tone(48000, 1, 11000), rate: 48000 });
    let peak = 0;
    for (let i = 2000; i < 14000; i++) peak = Math.max(peak, Math.abs(out[i]!));
    expect(peak).toBeLessThan(0.02);
  });
});
