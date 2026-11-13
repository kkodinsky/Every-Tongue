import { describe, expect, it } from "vitest";
import { InputProbe, loudestSliceDbfs } from "./inputProbe";

describe("loudestSliceDbfs", () => {
  it("hears a short phrase in an otherwise silent window", () => {
    // One sixteenth of the window at half scale, the rest silence. The mean of
    // the whole window is about -18 dB below the phrase; the reading must be
    // the phrase.
    const samples = new Float32Array(1600);
    for (let i = 800; i < 900; i += 1) samples[i] = i % 2 === 0 ? 0.5 : -0.5;
    expect(loudestSliceDbfs(samples, 16)).toBeCloseTo(20 * Math.log10(0.5), 1);
  });

  it("reads silence as the floor, not as a number that passes a gate", () => {
    expect(loudestSliceDbfs(new Float32Array(1600), 16)).toBeLessThanOrEqual(-80);
  });
});

describe("InputProbe", () => {
  it("answers unknown, never quiet, when nothing can measure", () => {
    // No AudioContext in this environment, as on a browser that refuses one.
    const probe = new InputProbe();
    probe.attach({} as MediaStream);
    expect(probe.read()).toBeNull();
    probe.attach(null);
    expect(probe.read()).toBeNull();
  });
});
