import { describe, expect, it } from "vitest";
import type { SessionTiming } from "../types";
import { scoreTiming } from "./timing";

const timing = (over: Partial<SessionTiming>): SessionTiming => ({
  setupMs: 100,
  realtimeFactor: 1,
  clipSeconds: 10,
  audio: [],
  text: [],
  reconnects: 0,
  closes: [],
  ...over,
});

describe("scoreTiming", () => {
  it("plays audio as a phone would: in order, never overlapping", () => {
    // 3 s arrive at t=2 and 6 s more at t=4, before the first has finished.
    const score = scoreTiming(timing({ audio: [{ t: 2, dur: 3 }, { t: 4, dur: 6 }] }))!;
    expect(score.firstAudioS).toBe(2);
    // Plays 2→5, then 5→11: the listener finishes a second after the speaker.
    expect(score.finishLagS).toBeCloseTo(1);
    expect(score.speechRatio).toBeCloseTo(0.9);
  });
  it("waits for audio that arrives late rather than counting it as played", () => {
    const score = scoreTiming(timing({ audio: [{ t: 2, dur: 1 }, { t: 12, dur: 1 }] }))!;
    expect(score.finishLagS).toBeCloseTo(3);
  });
  it("measures lag against a translator that keeps pace with the speaker", () => {
    // Half the text at 7 s (ideal 5 s), all of it at 12 s (ideal 10 s).
    const score = scoreTiming(timing({ text: [{ t: 7, chars: 50 }, { t: 12, chars: 50 }] }))!;
    expect(score.avgLagS).toBeCloseTo(2);
  });
  it("reports nothing it cannot know", () => {
    const silent = scoreTiming(timing({}))!;
    expect(silent.firstAudioS).toBeNull();
    expect(silent.avgLagS).toBeNull();
    expect(silent.finishLagS).toBeNull();
    expect(silent.speechRatio).toBe(0);
  });
  it("refuses to score timing for a recording played faster than speech", () => {
    expect(scoreTiming(timing({ realtimeFactor: 20, audio: [{ t: 1, dur: 1 }] }))).toBeNull();
    expect(scoreTiming(null)).toBeNull();
  });
});
