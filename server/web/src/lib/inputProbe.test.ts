import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

  describe("with an audio graph", () => {
    const analyser = {
      fftSize: 0,
      smoothingTimeConstant: 0,
      getFloatTimeDomainData: (buffer: Float32Array) => buffer.fill(0.25),
    };
    let state: AudioContextState;
    let resumed = 0;
    beforeEach(() => {
      state = "running";
      resumed = 0;
      vi.stubGlobal(
        "AudioContext",
        class {
          get state() {
            return state;
          }
          createAnalyser = () => analyser;
          createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
          resume = async () => {
            resumed += 1;
          };
          close = async () => {};
        },
      );
    });
    afterEach(() => vi.unstubAllGlobals());

    const stream = (readyState: "live" | "ended") =>
      ({ getAudioTracks: () => [{ readyState }] }) as unknown as MediaStream;

    it("discards the first read, whose buffer no audio has reached yet", () => {
      const probe = new InputProbe();
      probe.attach(stream("live"));
      expect(probe.read()).toBeNull();
      expect(probe.read()).toBeCloseTo(20 * Math.log10(0.25), 1);
    });

    // Created from a timer, so a browser may start it suspended: a session
    // armed from the paired remote on a laptop nobody has touched.
    it("asks a suspended context to resume, and answers unknown meanwhile", () => {
      state = "suspended";
      const probe = new InputProbe();
      probe.attach(stream("live"));
      expect(probe.read()).toBeNull();
      expect(resumed).toBe(1);
      state = "running";
      probe.read();
      expect(probe.read()).not.toBeNull();
    });

    // The feed that owned the capture reconnected: its stream still feeds the
    // analyser zeros, and zeros are not a quiet room.
    it("answers unknown for a stream whose tracks have ended", () => {
      const probe = new InputProbe();
      probe.attach(stream("ended"));
      probe.read();
      expect(probe.read()).toBeNull();
    });
  });
});
