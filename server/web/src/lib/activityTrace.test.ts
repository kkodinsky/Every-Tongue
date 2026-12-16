import { describe, expect, it } from "vitest";
import {
  TRACE_BUCKETS,
  TRACE_SECONDS,
  activeSecondsSince,
  emptyTrace,
  noteActivity,
  traceBuckets,
  traceSpans,
} from "./activityTrace";

const at = (sec: number) => sec * 1000;

function record(marks: Record<number, boolean>) {
  let trace = emptyTrace();
  for (const [sec, on] of Object.entries(marks)) trace = noteActivity(trace, at(Number(sec)), on);
  return trace;
}

describe("activityTrace", () => {
  it("draws nothing before anything was heard", () => {
    expect(traceSpans(emptyTrace(), at(1000))).toEqual([]);
  });

  it("merges consecutive active seconds into one run ending at now", () => {
    const trace = record({ 998: true, 999: true, 1000: true });
    const spans = traceSpans(trace, at(1000));
    expect(spans).toHaveLength(1);
    expect(spans[0]?.to).toBe(1);
    expect(spans[0]?.from).toBeCloseTo(1 - 3 / TRACE_SECONDS);
  });

  it("shows a pause as a gap between two runs", () => {
    const trace = record({ 990: true, 991: true, 992: false, 993: false, 994: true });
    expect(traceSpans(trace, at(994))).toHaveLength(2);
  });

  it("clears seconds nobody sampled, so a stalled tab comes back as a gap", () => {
    // 100 was active; nothing was sampled until 100 + TRACE_SECONDS, which
    // lands on the same slot and must not inherit its mark.
    let trace = record({ 100: true });
    trace = noteActivity(trace, at(100 + TRACE_SECONDS), false);
    expect(traceSpans(trace, at(100 + TRACE_SECONDS))).toEqual([]);
  });

  it("keeps a second marked when a later sample in the same second is quiet", () => {
    let trace = noteActivity(emptyTrace(), 5_100, true);
    trace = noteActivity(trace, 5_900, false);
    expect(activeSecondsSince(trace, 0, 5_900)).toBe(1);
  });

  it("forgets activity older than the window", () => {
    const trace = record({ 10: true, [10 + TRACE_SECONDS + 5]: false });
    expect(activeSecondsSince(trace, 0, at(10 + TRACE_SECONDS + 5))).toBe(0);
  });

  it("counts only speech AFTER the given moment", () => {
    const trace = record({ 50: true, 51: true, 52: true, 53: true, 54: false, 55: true });
    // The feed last spoke during second 51: seconds 52, 53 and 55 are speech it
    // has not answered.
    expect(activeSecondsSince(trace, at(51) + 400, at(55))).toBe(3);
  });

  it("ignores a sample from before the newest one", () => {
    const trace = record({ 20: true });
    expect(noteActivity(trace, at(19), true)).toBe(trace);
  });

  it("buckets the three-minute window into speech-density fractions", () => {
    expect(traceBuckets(emptyTrace(), at(1000))).toHaveLength(TRACE_BUCKETS);
    expect(traceBuckets(emptyTrace(), at(1000)).every((v) => v === 0)).toBe(true);

    // Last 5 seconds all active -> final bucket is 1; preceding 5 seconds has 2/5 -> 0.4.
    const trace = record({
      991: true,
      994: true,
      996: true,
      997: true,
      998: true,
      999: true,
      1000: true,
    });
    const buckets36 = traceBuckets(trace, at(1000));
    expect(buckets36).toHaveLength(36);
    expect(buckets36[35]).toBeCloseTo(1);
    expect(buckets36[34]).toBeCloseTo(0.4);
    expect(buckets36[33]).toBe(0);

    // 24-bucket remote summary still captures the exact activity at the tail.
    const buckets24 = traceBuckets(trace, at(1000), 24);
    expect(buckets24).toHaveLength(24);
    expect(buckets24[23]).toBeGreaterThan(0.5);
  });
});
