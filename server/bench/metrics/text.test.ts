import { describe, expect, it } from "vitest";
import { chrfpp, editDistance, errorRate, lengthRatio, normalize, termRecall } from "./text";

describe("normalize", () => {
  it("drops case, punctuation and extra spaces", () => {
    expect(normalize("  Hello,   WORLD!  ")).toBe("hello world");
    expect(normalize("«Привет», — сказал он.")).toBe("привет сказал он");
  });
  it("joins a word across an apostrophe or hyphen instead of splitting it", () => {
    expect(normalize("didn't well-known")).toBe("didnt wellknown");
  });
});

describe("chrfpp", () => {
  it("is 100 for the same sentence, whatever its punctuation", () => {
    expect(chrfpp("For God so loved the world.", "for god so loved the world")).toBeCloseTo(100, 5);
  });
  it("is 0 for an empty translation and for no shared characters", () => {
    expect(chrfpp("", "something was said")).toBe(0);
    expect(chrfpp("zzzz", "aaaa bbbb")).toBe(0);
  });
  it("ranks a near translation above a far one", () => {
    const reference = "the shepherd leads his sheep beside still waters";
    const near = chrfpp("the shepherd leads the sheep by still waters", reference);
    const far = chrfpp("a man walks with animals near a lake", reference);
    expect(near).toBeGreaterThan(far + 30);
  });
  it("gives credit for the right word in a neighbouring case, which is why it is used", () => {
    // Estonian: "in the church" against the reference "into the church".
    const inflected = chrfpp("me läksime kirikus", "me läksime kirikusse");
    const wrongWord = chrfpp("me läksime poodi", "me läksime kirikusse");
    expect(inflected).toBeGreaterThan(wrongWord + 20);
    expect(inflected).toBeLessThan(100);
  });
  it("penalizes a translation that stops halfway", () => {
    const reference = "blessed are the poor in spirit for theirs is the kingdom of heaven";
    expect(chrfpp("blessed are the poor in spirit", reference)).toBeLessThan(75);
  });
});

describe("errorRate", () => {
  it("counts word edits against the true transcript", () => {
    expect(editDistance(["a", "b", "c"], ["a", "x", "c", "d"])).toBe(2);
    expect(errorRate("the cat sat", "The cat sat.", "en")).toBe(0);
    expect(errorRate("the cat", "the cat sat down", "en")).toBe(0.5);
    expect(errorRate("", "one two", "en")).toBe(1);
  });
  it("scores languages without spaces by character", () => {
    expect(errorRate("今日は晴れ", "今日は雨", "ja")).toBeCloseTo(2 / 4);
  });
  it("has nothing to say without a transcript", () => {
    expect(errorRate("anything", "", "en")).toBeNull();
  });
});

describe("termRecall", () => {
  it("counts required terms, accepting alternatives and inflected forms", () => {
    expect(termRecall("Paulus kirjutas roomlastele", ["Paulus|Paul", "roomlas", "Timoteos"])).toBeCloseTo(2 / 3);
  });
  it("is null when no terms are required", () => {
    expect(termRecall("text", undefined)).toBeNull();
    expect(termRecall("text", [])).toBeNull();
  });
});

describe("lengthRatio", () => {
  it("compares normalized lengths", () => {
    expect(lengthRatio("ab", "abcd")).toBe(0.5);
    expect(lengthRatio("ab", "")).toBeNull();
  });
});
