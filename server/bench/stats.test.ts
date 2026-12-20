import { describe, expect, it } from "vitest";
import { bootstrap, compare, holm, mean, minRecordingsFor, rng, signFlipP } from "./stats";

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
  it("never calls a handful of recordings significant, however one-sided", () => {
    expect(compare([90], [10])!.significant).toBe(false);
    // Five recordings all in A's favour: 2 sign patterns in 32 are this extreme, p = 0.0625.
    const five = compare([90, 80, 70, 85, 75], [10, 20, 30, 15, 25])!;
    expect(five.p).toBeCloseTo(2 / 32);
    expect(five.significant).toBe(false);
    // Six is the fewest that can: 2 in 64.
    const six = compare([90, 80, 70, 85, 75, 95], [10, 20, 30, 15, 25, 5])!;
    expect(six.p).toBeCloseTo(2 / 64);
    expect(six.significant).toBe(true);
  });
  it("holds its false-alarm rate on pure noise at a small sample", () => {
    const random = rng(21);
    let alarms = 0;
    const rounds = 400;
    for (let k = 0; k < rounds; k++) {
      const a = Array.from({ length: 8 }, () => random() * 100);
      const b = Array.from({ length: 8 }, () => random() * 100);
      if (compare(a, b, k)!.significant) alarms += 1;
    }
    // 5% nominal. A bootstrap interval read as a test runs well above this at n = 8.
    expect(alarms / rounds).toBeLessThan(0.08);
  });
  it("refuses unpaired input", () => {
    expect(() => compare([1, 2], [1])).toThrow();
  });
});

describe("signFlipP", () => {
  it("is 1 for no difference and for no data, and agrees with itself across the exact and sampled paths", () => {
    expect(signFlipP([])).toBe(1);
    expect(signFlipP([0, 0, 0])).toBe(1);
    const random = rng(4);
    const diffs = Array.from({ length: 14 }, () => random() * 10 - 3);
    const exact = signFlipP(diffs);
    // One more near-zero difference tips it onto the sampled path; the answer should barely move.
    expect(Math.abs(signFlipP([...diffs, 0]) - exact)).toBeLessThan(0.02);
  });
});

describe("holm", () => {
  it("charges for every comparison made together, and never reorders them", () => {
    const adjusted = holm([0.01, 0.04, 0.03]);
    expect(adjusted[0]).toBeCloseTo(0.03);
    expect(adjusted[2]).toBeCloseTo(0.06);
    expect(adjusted[1]).toBeCloseTo(0.06);
    expect(holm([0.5, 0.9])).toEqual([1, 1]);
    expect(holm([0.02])).toEqual([0.02]);
    expect(holm([])).toEqual([]);
  });
  it("knows how many recordings a table needs before anything in it can be significant", () => {
    expect(minRecordingsFor(1)).toBe(6);
    expect(minRecordingsFor(3)).toBe(7);
    expect(minRecordingsFor(9)).toBe(9);
    // And the arithmetic agrees with the test itself: seven one-sided recordings, three comparisons.
    const seven = compare([9, 8, 7, 9, 8, 7, 9], [1, 2, 3, 1, 2, 3, 1])!;
    expect(holm([seven.p, seven.p, seven.p])[0]).toBeLessThan(0.05);
    const six = compare([9, 8, 7, 9, 8, 7], [1, 2, 3, 1, 2, 3])!;
    expect(holm([six.p, six.p, six.p])[0]).toBeGreaterThan(0.05);
  });
});
