import { describe, expect, it } from "vitest";
import { Resampler } from "./resample";

const GEMINI = 24000;
const DEVICE = 48000;

const tone = (frequency: number, frames: number, rate: number, amplitude = 0.5) => {
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) out[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / rate);
  return out;
};

/// Energy at one frequency, as a fraction of the signal's total energy. Used to
/// measure where the output's energy actually sits, which is the whole question
/// a resampler has to answer.
const magnitudeAt = (samples: Float32Array, frequency: number, rate: number): number => {
  let re = 0;
  let im = 0;
  for (let i = 0; i < samples.length; i++) {
    const angle = (2 * Math.PI * frequency * i) / rate;
    re += samples[i]! * Math.cos(angle);
    im -= samples[i]! * Math.sin(angle);
  }
  return (2 * Math.hypot(re, im)) / samples.length;
};

/// Feed a signal through in chunks the way the engine delivers it.
const runChunked = (r: Resampler, samples: Float32Array, chunk: number): Float32Array => {
  const pieces: Float32Array[] = [];
  for (let at = 0; at < samples.length; at += chunk) {
    pieces.push(r.process(samples.subarray(at, Math.min(at + chunk, samples.length))));
  }
  const total = pieces.reduce((n, p) => n + p.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const piece of pieces) {
    out.set(piece, offset);
    offset += piece.length;
  }
  return out;
};

describe("Resampler", () => {
  it("passes identical rates straight through", () => {
    const r = new Resampler(DEVICE, DEVICE);
    expect(r.isIdentity).toBe(true);
    const input = tone(1000, 64, DEVICE);
    expect(r.process(input)).toBe(input);
  });

  it("produces output at the ratio of the rates", () => {
    const r = new Resampler(GEMINI, DEVICE);
    // 24000 in at a 2x ratio is 48000 out, give or take the filter's lookahead —
    // which is a fixed handful of samples, not a drift.
    const out = runChunked(r, tone(440, GEMINI, GEMINI), 6000);
    expect(out.length).toBeGreaterThan(DEVICE - 64);
    expect(out.length).toBeLessThanOrEqual(DEVICE);
  });

  it("keeps a tone at its own frequency and level", () => {
    const r = new Resampler(GEMINI, DEVICE);
    const out = runChunked(r, tone(1000, GEMINI, GEMINI, 0.5), 6000);
    // Skip the filter's warm-up before measuring.
    const steady = out.subarray(1000);
    expect(magnitudeAt(steady, 1000, DEVICE)).toBeCloseTo(0.5, 2);
  });

  // THE fix. Upsampling 24→48 kHz mirrors everything below 12 kHz up into
  // 12–24 kHz, and it is how well those images are suppressed that decides
  // whether the feed sounds clean or bit-crushed. Blink's own AudioBuffer
  // resampling is linear interpolation, which leaves the image of an 8 kHz tone
  // (at 16 kHz) roughly a tenth of the fundamental — plainly audible on
  // sibilants. This filter has to do far better than that.
  it("suppresses the upsampling image a linear interpolator would leave", () => {
    const r = new Resampler(GEMINI, DEVICE);
    const out = runChunked(r, tone(8000, GEMINI, GEMINI, 0.5), 6000).subarray(1000);
    const fundamental = magnitudeAt(out, 8000, DEVICE);
    const image = magnitudeAt(out, 16000, DEVICE);
    expect(fundamental).toBeCloseTo(0.5, 2);
    // Linear interpolation lands around -20 dB here; anything at or under
    // -60 dB is inaudible under speech.
    expect(image / fundamental).toBeLessThan(0.001);
  });

  // The second half of the fix: state has to survive the chunk boundary. A
  // per-chunk resampler restarts its filter four times a second, and the
  // discontinuity that leaves is the tick heard under the Gemini voice.
  it("gives the same result however the input is chunked", () => {
    const input = tone(3000, 12000, GEMINI, 0.5);
    const whole = new Resampler(GEMINI, DEVICE).process(input);
    const split = runChunked(new Resampler(GEMINI, DEVICE), input, 617); // deliberately ragged
    expect(split.length).toBe(whole.length);
    for (let i = 0; i < whole.length; i++) {
      expect(split[i]).toBeCloseTo(whole[i]!, 6);
    }
  });

  it("stays continuous across a chunk boundary", () => {
    const r = new Resampler(GEMINI, DEVICE);
    const input = tone(2000, 12000, GEMINI, 0.5);
    const out = runChunked(r, input, 1000).subarray(1000);
    // A restarted filter shows up as a step between neighbouring samples far
    // larger than a 2 kHz tone can climb in one 48 kHz frame (~0.13 at this
    // amplitude). Nothing anywhere in the run may exceed that.
    let worst = 0;
    for (let i = 1; i < out.length; i++) worst = Math.max(worst, Math.abs(out[i]! - out[i - 1]!));
    expect(worst).toBeLessThan(0.2);
  });

  // Downsampling is not a path this app takes today (the engines speak 16 and
  // 24 kHz into devices running at 44.1 or higher), but a resampler that folded
  // instead of filtering would be a trap for whatever needs it next.
  it("band-limits when downsampling instead of folding", () => {
    // 48→24 kHz: an 18 kHz tone has nowhere to go, and would otherwise come
    // back as a 6 kHz whistle sitting right in the middle of the voice.
    const r = new Resampler(DEVICE, GEMINI);
    const out = runChunked(r, tone(18000, DEVICE, DEVICE, 0.5), 4800).subarray(500);
    expect(magnitudeAt(out, 6000, GEMINI) / 0.5).toBeLessThan(0.001);
  });

  it("attenuates the transition band rather than passing it", () => {
    // 15 kHz is only 3 kHz past the 12 kHz cutoff, so it lands inside a 32-tap
    // filter's transition — attenuated by ~39 dB rather than the stopband's 60+.
    // Asserted so a future change to TAPS or the window has to notice that this
    // is where the trade sits, instead of quietly widening the skirt.
    const r = new Resampler(DEVICE, GEMINI);
    const out = runChunked(r, tone(15000, DEVICE, DEVICE, 0.5), 4800).subarray(500);
    expect(magnitudeAt(out, 9000, GEMINI) / 0.5).toBeLessThan(0.02);
  });

  it("handles a non-integer ratio without drifting", () => {
    // 24→44.1 kHz is the awkward case: 147 distinct sub-phases. Position is
    // tracked in integers precisely so a long service cannot accumulate error.
    const r = new Resampler(GEMINI, 44100);
    const out = runChunked(r, tone(1000, GEMINI * 4, GEMINI, 0.5), 6000);
    expect(out.length).toBeGreaterThan(44100 * 4 - 64);
    expect(out.length).toBeLessThanOrEqual(44100 * 4);
    // Four seconds in, a drifting phase would have smeared the tone.
    expect(magnitudeAt(out.subarray(out.length - 20000), 1000, 44100)).toBeCloseTo(0.5, 2);
  });

  it("survives empty and tiny chunks", () => {
    const r = new Resampler(GEMINI, DEVICE);
    expect(r.process(new Float32Array(0)).length).toBe(0);
    // Shorter than the filter, so it can only be absorbed as history.
    expect(r.process(new Float32Array(4)).length).toBe(0);
  });

  it("rejects nonsense rates rather than filtering silently wrong", () => {
    expect(() => new Resampler(0, DEVICE)).toThrow();
    expect(() => new Resampler(GEMINI, -1)).toThrow();
  });
});
