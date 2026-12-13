import { describe, expect, it } from "vitest";
import { bootstrap, compare, mean, rng } from "./stats";

describe("rng", () => {
  it("repeats for a seed and differs between seeds", () => {
    const a = rng(5);
    const b = rng(5);
    const c = rng(6);
    const first = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(first);
    expect([c(), c(), c()]).not.toEqual(first);
    expect(first.every((v) => v >= 0 && v < 1)).toBe(true);
  });
});

describe("bootstrap", () => {
  it("puts the mean inside its interval and is reproducible", () => {
    const values = [60, 62, 71, 55, 80, 66, 73, 58, 69, 77];
    const one = bootstrap(values)!;
    expect(one.mean).toBeCloseTo(mean(values));
    expect(one.low).toBeLessThan(one.mean);
    expect(one.high).toBeGreaterThan(one.mean);
    expect(bootstrap(values)).toEqual(one);
  });
  it("narrows as recordings are added", () => {
    const random = rng(3);
    const draw = (n: number) => Array.from({ length: n }, () => 50 + random() * 40);
    const few = bootstrap(draw(10))!;
    const many = bootstrap(draw(400))!;
    expect(many.high - many.low).toBeLessThan((few.high - few.low) / 3);
  });
  it("claims no interval from one value, and nothing from none", () => {
    expect(bootstrap([42])).toEqual({ mean: 42, low: 42, high: 42, n: 1 });
    expect(bootstrap([])).toBeNull();
  });
});

describe("compare", () => {
  it("finds a consistent gap even when recordings vary far more than the gap", () => {
    const random = rng(11);
    const hard = Array.from({ length: 40 }, () => 20 + random() * 70);
    const a = hard.map((v) => v + 3 + random());
    const result = compare(a, hard)!;
    expect(result.delta).toBeGreaterThan(3);
    expect(result.significant).toBe(true);
  });
  it("does not call noise a difference", () => {
    const random = rng(12);
    const a = Array.from({ length: 40 }, () => 60 + random() * 20);
    const b = a.map((v) => v + (random() - 0.5) * 10);
    expect(compare(a, b)!.significant).toBe(false);
  });
  it("never calls one recording significant", () => {
    expect(compare([90], [10])!.significant).toBe(false);
  });
  it("refuses unpaired input", () => {
    expect(() => compare([1, 2], [1])).toThrow();
  });
});
