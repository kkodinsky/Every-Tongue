import { describe, expect, it } from "vitest";
import { DBFS_FLOOR, dbfsToFraction, litSegments, rmsToDbfs } from "./audioMath";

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
