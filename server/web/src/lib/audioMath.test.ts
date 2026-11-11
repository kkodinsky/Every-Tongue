import { describe, expect, it } from "vitest";
import {
  DBFS_FLOOR,
  dbfsToFraction,
  dbToGain,
  FADER_FLOOR_DB,
  faderToGain,
  HOUSE_TRIM_DB,
  litSegments,
  ClockWatch,
  CLOCK_STALL_MS,
  rmsToDbfs,
} from "./audioMath";

describe("litSegments", () => {
  it("lights nothing at the floor", () => {
    expect(litSegments(DBFS_FLOOR, 10)).toBe(0);
  });

  it("lights every segment at full scale", () => {
    expect(litSegments(0, 10)).toBe(10);
  });

  it("lights proportionally in between", () => {
    const lit = litSegments(-40, 10);
    expect(lit).toBeGreaterThan(0);
    expect(lit).toBeLessThan(10);
  });

  it("clamps a level above full scale", () => {
    expect(litSegments(20, 10)).toBe(10);
  });

  it("clamps a level below the floor", () => {
    expect(litSegments(-200, 10)).toBe(0);
  });
});

describe("rmsToDbfs", () => {
  it("maps full-scale RMS to 0 dBFS", () => {
    expect(rmsToDbfs(1)).toBeCloseTo(0, 5);
  });

  it("halving amplitude is about -6 dBFS", () => {
    expect(rmsToDbfs(0.5)).toBeCloseTo(-6.02, 1);
  });

  it("one tenth is -20 dBFS", () => {
    expect(rmsToDbfs(0.1)).toBeCloseTo(-20, 5);
  });

  it("floors silence at the display floor instead of -Infinity", () => {
    expect(rmsToDbfs(0)).toBe(DBFS_FLOOR);
    expect(rmsToDbfs(-0.001)).toBe(DBFS_FLOOR);
  });
});

describe("dbfsToFraction", () => {
  it("maps the floor to 0 and 0 dBFS to 1", () => {
    expect(dbfsToFraction(DBFS_FLOOR)).toBe(0);
    expect(dbfsToFraction(0)).toBe(1);
  });

  it("maps the midpoint proportionally", () => {
    expect(dbfsToFraction(-40)).toBeCloseTo(0.5, 5);
  });

  it("clamps out-of-range values", () => {
    expect(dbfsToFraction(-200)).toBe(0);
    expect(dbfsToFraction(20)).toBe(1);
  });
});

describe("faderToGain", () => {
  it("mutes at the bottom and is unity at the top", () => {
    expect(faderToGain(0)).toBe(0);
    expect(faderToGain(1)).toBeCloseTo(1, 10);
  });

  it("spreads the travel in dB, so the middle is audibly quieter than −6 dB", () => {
    // Halfway is −20 dB (0.1), not the 0.5 (−6 dB) a linear fader gave.
    expect(faderToGain(0.5)).toBeCloseTo(0.1, 6);
    expect(faderToGain(0.05)).toBeCloseTo(dbToGain(FADER_FLOOR_DB * 0.95), 10);
  });

  it("clamps out-of-range positions", () => {
    expect(faderToGain(-1)).toBe(0);
    expect(faderToGain(2)).toBeCloseTo(1, 10);
  });

  it("trims the house by 10 dB", () => {
    expect(dbToGain(HOUSE_TRIM_DB)).toBeCloseTo(0.3162, 4);
  });
});

describe("ClockWatch", () => {
  it("is quiet while the audio clock advances, however full the queue", () => {
    const watch = new ClockWatch();
    for (let t = 0; t < 60; t += 1) expect(watch.stalled(t * 0.25, t * 250)).toBe(false);
  });

  /// A suspended or parked output stops its clock while audio keeps arriving.
  /// Everything queued then used to play at once when the device came back.
  it("calls a clock that has not moved for two seconds stopped", () => {
    const watch = new ClockWatch();
    expect(watch.stalled(5, 0)).toBe(false);
    expect(watch.stalled(5, CLOCK_STALL_MS - 1)).toBe(false);
    expect(watch.stalled(5, CLOCK_STALL_MS)).toBe(true);
  });

  it("recovers the moment the clock moves again", () => {
    const watch = new ClockWatch();
    watch.stalled(5, 0);
    expect(watch.stalled(5, 5000)).toBe(true);
    expect(watch.stalled(5.1, 5100)).toBe(false);
  });
});
