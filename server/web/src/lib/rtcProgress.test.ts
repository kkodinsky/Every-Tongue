import { describe, expect, it } from "vitest";
import { progressFromStats } from "./rtcProgress";

const codec = (id: string, clockRate: number) => ({ type: "codec", id, clockRate });
const inbound = (fields: Record<string, unknown>) => ({
  type: "inbound-rtp",
  kind: "audio",
  ...fields,
});

describe("progressFromStats", () => {
  it("converts received samples to seconds at the codec clock rate", () => {
    const seconds = progressFromStats([
      codec("c1", 48000),
      inbound({ codecId: "c1", totalSamplesReceived: 96000, concealedSamples: 0 }),
    ]);
    expect(seconds).toBe(2);
  });

  // The whole reason this helper exists: a stalled stream keeps incrementing
  // totalSamplesReceived via concealment, which read as a false 100% on the
  // first iPhone run.
  it("subtracts concealed samples so a stalled stream does not read as healthy", () => {
    const seconds = progressFromStats([
      codec("c1", 48000),
      inbound({ codecId: "c1", totalSamplesReceived: 96000, concealedSamples: 96000 }),
    ]);
    expect(seconds).toBe(0);
  });

  it("reports only the audio that genuinely arrived when some was concealed", () => {
    const seconds = progressFromStats([
      codec("c1", 48000),
      inbound({ codecId: "c1", totalSamplesReceived: 96000, concealedSamples: 24000 }),
    ]);
    expect(seconds).toBe(1.5);
  });

  it("never returns a negative figure when concealment exceeds the total", () => {
    const seconds = progressFromStats([
      codec("c1", 48000),
      inbound({ codecId: "c1", totalSamplesReceived: 1000, concealedSamples: 5000 }),
    ]);
    expect(seconds).toBe(0);
  });

  it("falls back to the 48 kHz Opus rate when no codec report is present", () => {
    const seconds = progressFromStats([inbound({ totalSamplesReceived: 48000 })]);
    expect(seconds).toBe(1);
  });

  it("honours a non-default clock rate", () => {
    const seconds = progressFromStats([
      codec("c1", 16000),
      inbound({ codecId: "c1", totalSamplesReceived: 16000 }),
    ]);
    expect(seconds).toBe(1);
  });

  // Safari has not always reported totalSamplesReceived. Null tells the caller
  // to fall back and mark the reading degraded rather than silently report 0,
  // which would look like a suspension that never happened.
  it("returns null when the browser reports no sample counter", () => {
    expect(progressFromStats([inbound({ jitter: 0.01 })])).toBeNull();
    expect(progressFromStats([])).toBeNull();
  });

  it("ignores video inbound reports", () => {
    const seconds = progressFromStats([
      { type: "inbound-rtp", kind: "video", totalSamplesReceived: 999999 },
      codec("c1", 48000),
      inbound({ codecId: "c1", totalSamplesReceived: 48000 }),
    ]);
    expect(seconds).toBe(1);
  });
});
