import { describe, expect, it } from "vitest";
import { failures, maxRepeat, numbersIn, passed, runChecks, scriptShare } from "./checks";

const base = {
  target: "en",
  sourceLang: "et",
  transcript: "karjane juhib oma karja vaiksete vete äärde igal hommikul",
  reference: "the shepherd leads his flock beside the quiet waters every morning",
};

describe("runChecks", () => {
  it("passes a translation close to the reference", () => {
    const results = runChecks({ ...base, output: "The shepherd leads his flock by the quiet waters each morning." });
    expect(passed(results)).toBe(true);
    expect(failures(results)).toEqual([]);
  });

  it("fails a silent translation on everything that describes speech", () => {
    const results = runChecks({ ...base, output: "  " });
    expect(results.spoke).toBe(false);
    expect(passed(results)).toBe(false);
    expect(failures(results)).toContain("spoke");
  });

  it("fails the wrong script", () => {
    const results = runChecks({ ...base, output: "пастырь ведет свое стадо к тихим водам каждое утро" });
    expect(results.language).toBe(false);
    expect(passed(results)).toBe(false);
  });

  it("does not check the script of a language it does not know", () => {
    expect(runChecks({ ...base, target: "sr", output: "пастир води своје стадо поред тихих вода свако јутро" }).language).toBeNull();
  });

  it("fails the speaker's own words said back", () => {
    const results = runChecks({ ...base, output: "karjane juhib oma karja vaiksete vete äärde igal hommikul" });
    expect(results.notEcho).toBe(false);
  });

  it("does not call shared names an echo", () => {
    const results = runChecks({
      target: "en",
      sourceLang: "et",
      transcript: "Nikodeemos tuli Jeesuse juurde",
      reference: "Nicodemus came to Jesus",
      output: "Nicodemus came to Jesus",
    });
    expect(results.notEcho).toBe(true);
  });

  it("fails a loop, and allows a refrain the reference has too", () => {
    const loop = "the shepherd leads his flock " + "beside the quiet waters ".repeat(5);
    expect(runChecks({ ...base, output: loop }).noLoop).toBe(false);
    const refrain = "holy holy holy is the lord ".repeat(4).trim();
    expect(runChecks({ ...base, reference: refrain, output: refrain }).noLoop).toBe(true);
  });

  it("fails half a translation and one twice as long", () => {
    expect(runChecks({ ...base, output: "the shepherd leads" }).complete).toBe(false);
    expect(runChecks({ ...base, output: `${base.reference} ${base.reference} and then some more words` }).complete).toBe(false);
    expect(runChecks({ ...base, output: "the shepherd leads his flock to quiet waters" }).complete).toBe(true);
  });

  it("requires every required term and accepts either spelling", () => {
    const terms = ["shepherd|pastor", "flock"];
    expect(runChecks({ ...base, output: "the pastor leads his flock beside the quiet waters every morning", terms }).terms).toBe(true);
    expect(runChecks({ ...base, output: "the farmer leads his flock beside the quiet waters every morning", terms }).terms).toBe(false);
    expect(runChecks({ ...base, output: base.reference }).terms).toBeNull();
  });

  it("fails a forbidden term", () => {
    const forbidden = ["karjane", "Nepal"];
    expect(runChecks({ ...base, output: "Nepal leads his flock beside the quiet waters every morning", forbidden }).forbidden).toBe(false);
    expect(runChecks({ ...base, output: base.reference, forbidden }).forbidden).toBe(true);
  });

  it("reports a lost number without failing the translation", () => {
    const withYear = { ...base, reference: "in 1517 the shepherd led 1,200 sheep beside the quiet waters" };
    const kept = runChecks({ ...withYear, output: "In 1517 the shepherd led 1200 sheep beside the quiet waters." });
    expect(kept.numbers).toBe(true);
    const lost = runChecks({ ...withYear, output: "In 1571 the shepherd led 1200 sheep beside the quiet waters." });
    expect(lost.numbers).toBe(false);
    expect(passed(lost)).toBe(true);
    expect(runChecks({ ...base, output: base.reference }).numbers).toBeNull();
  });

  it("gives the same answer every time", () => {
    const input = { ...base, output: "the shepherd leads his flock" };
    expect(runChecks(input)).toEqual(runChecks(input));
  });
});

describe("helpers", () => {
  it("reads numbers however they are grouped, and keeps neighbours apart", () => {
    expect(numbersIn("1,517 and 1 517 and 1.517")).toEqual(["1517", "1517", "1517"]);
    expect(numbersIn("in 1945 300 people came")).toEqual(["1945", "300"]);
    expect(numbersIn("3,5 percent, chapter 3, verse 16.")).toEqual(["3.5", "16"]);
  });

  it("measures the share of letters in a language's script", () => {
    expect(scriptShare("привет мир", "ru")).toBe(1);
    expect(scriptShare("hello мир", "ru")).toBeCloseTo(3 / 8);
    expect(scriptShare("こんにちは世界", "ja")).toBe(1);
    expect(scriptShare("123", "en")).toBeNull();
  });

  it("counts the most repeated run", () => {
    expect(maxRepeat("a b c a b c a b c".split(" "), 3)).toBe(3);
    expect(maxRepeat(["a"], 3)).toBe(0);
  });
});
