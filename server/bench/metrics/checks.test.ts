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

  it("fails a silent translation", () => {
    const results = runChecks({ ...base, output: "  " });
    expect(results.spoke).toBe(false);
    expect(passed(results)).toBe(false);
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

  it("leaves a silent translation out of every check but the one it failed", () => {
    expect(failures(runChecks({ ...base, output: "", terms: ["shepherd"], forbidden: ["x"], reference: "in 1517 the shepherd" }))).toEqual(["spoke"]);
    const results = runChecks({ ...base, output: "" });
    expect([results.language, results.notEcho, results.noLoop, results.complete]).toEqual([null, null, null, null]);
    expect(failures(results)).toEqual(["spoke"]);
  });

  it("does not call ordinary Japanese or Chinese a loop", () => {
    const ja = "彼は来ました。彼は見ました。彼は勝ちました。彼は帰りました。彼は食べました。彼は寝ました。彼は起きました。";
    expect(runChecks({ target: "ja", sourceLang: "en", transcript: "he came he saw he won", reference: "彼は来た。見た。勝った。帰った。食べた。寝た。起きた。", output: ja }).noLoop).toBe(true);
    const zh = "我们可以去公园。我们可以去商店。我们可以去学校。我们可以去海边。";
    expect(runChecks({ target: "zh", sourceLang: "en", transcript: "we can go to the park", reference: "我们能去公园、商店、学校和海边。", output: zh }).noLoop).toBe(true);
    const stuck = "我们可以去公园看看风景".repeat(5);
    expect(runChecks({ target: "zh", sourceLang: "en", transcript: "we can go to the park", reference: "我们可以去公园看看风景。", output: stuck }).noLoop).toBe(false);
  });

  it("accepts katakana, and a sentence that is mostly foreign names", () => {
    const ja = runChecks({ target: "ja", sourceLang: "en", transcript: "the computer server data", reference: "コンピューターサーバーのデータ", output: "コンピューターサーバーのデータ" });
    expect(ja.language).toBe(true);
    const ru = runChecks({ target: "ru", sourceLang: "en", transcript: "this is an iPhone and a MacBook from Apple", reference: "Это iPhone и MacBook от Apple", output: "Это iPhone и MacBook от Apple" });
    // Its reference is mostly Latin names too, so the script is not judged at all.
    expect(ru.language).toBeNull();
    // The same words where the reference is in Cyrillic throughout are the wrong language.
    expect(runChecks({ target: "ru", sourceLang: "en", transcript: "x", reference: "Это телефон и ноутбук от компании", output: "This is a phone and a laptop from the company" }).language).toBe(false);
  });

  it("forbids a whole word, or a stem when it is written with a star", () => {
    const ru = { target: "ru", sourceLang: "et", transcript: "me palvetame eile ja täna koos", reference: "мы молились вчера и сегодня вместе" };
    const nepal = "мы были в Непале вчера и сегодня вместе";
    expect(runChecks({ ...ru, output: nepal, forbidden: ["Непал"] }).forbidden).toBe(true);
    expect(runChecks({ ...ru, output: nepal, forbidden: ["Непал*"] }).forbidden).toBe(false);
    const article = "the shepherd wrote an article about his flock by the quiet waters";
    expect(runChecks({ ...base, output: article, forbidden: ["art"] }).forbidden).toBe(true);
    expect(runChecks({ ...base, output: article, forbidden: ["art*"] }).forbidden).toBe(false);
    expect(runChecks({ ...base, output: "James leads his flock in January beside the quiet waters", forbidden: ["ja"] }).forbidden).toBe(true);
    expect(runChecks({ ...base, output: "the shepherd ja his flock beside the quiet waters", forbidden: ["karjane|ja"] }).forbidden).toBe(false);
    expect(runChecks({ ...base, output: "the shepherd leads the quiet waters flock", forbidden: ["quiet waters"] }).forbidden).toBe(false);
  });

  it("finds a forbidden word after an apostrophe, and in a language without spaces", () => {
    expect(runChecks({ ...base, target: "fr", output: "le berger aime l'art et mène son troupeau chaque matin", forbidden: ["art"] }).forbidden).toBe(false);
    expect(runChecks({ ...base, output: "Nepal's shepherd leads his flock beside the quiet waters", forbidden: ["Nepal"] }).forbidden).toBe(false);
    expect(runChecks({ target: "ko", sourceLang: "en", transcript: "we went", reference: "우리는 갔습니다", output: "네팔에 갔습니다", forbidden: ["네팔*"] }).forbidden).toBe(false);
    expect(runChecks({ target: "km", sourceLang: "en", transcript: "we went", reference: "យើងបានទៅ", output: "យើងបានទៅនេប៉ាល់", forbidden: ["នេប៉ាល់"] }).forbidden).toBe(false);
    expect(runChecks({ target: "zh", sourceLang: "en", transcript: "we went", reference: "我们去了教堂", output: "我们去了尼泊尔", forbidden: ["尼泊尔"] }).forbidden).toBe(false);
  });

  it("does not judge the script against a reference that is mostly foreign names, and catches a short wrong-language answer", () => {
    expect(runChecks({ target: "ru", sourceLang: "en", transcript: "ok google play spotify", reference: "OK Google, play Spotify", output: "OK Google, play Spotify now please" }).language).toBeNull();
    expect(runChecks({ ...base, output: "我们今天去教堂做礼拜" }).language).toBe(false);
    expect(runChecks({ ...base, output: "Да, конечно" }).language).toBe(false);
    expect(runChecks({ ...base, output: "Yes." }).language).toBeNull();
  });

  it("leaves heart alone, and matches a required term as a stem", () => {
    expect(runChecks({ ...base, output: "the shepherd has a good heart and leads his flock every morning", forbidden: ["art"] }).forbidden).toBe(true);
    expect(runChecks({ ...base, output: "the shepherd makes art beside the quiet waters every morning", forbidden: ["art"] }).forbidden).toBe(false);
    const ru = { target: "ru", sourceLang: "en", transcript: "the letters of the apostle Paul", reference: "послания апостола Павла" };
    expect(runChecks({ ...ru, output: "послания апостола Павла", terms: ["Павл"] }).terms).toBe(true);
    expect(runChecks({ ...ru, output: "послания апостола Павла", terms: ["Павел"] }).terms).toBe(false);
  });

  it("does not call a few shared names an echo when there is no reference", () => {
    const names = { target: "en", sourceLang: "et", transcript: "Tallinn, Tartu, Pärnu.", reference: null, output: "Tallinn, Tartu, Pärnu." };
    expect(runChecks(names).notEcho).toBeNull();
    expect(runChecks({ ...base, reference: null, output: base.transcript }).notEcho).toBe(false);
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
    expect(scriptShare("コンピューター", "ja")).toBe(1);
    expect(scriptShare("こんにちは世界", "ja")).toBe(1);
    expect(scriptShare("123", "en")).toBeNull();
  });

  it("counts the most repeated run", () => {
    expect(maxRepeat("a b c a b c a b c".split(" "), 3)).toBe(3);
    expect(maxRepeat(["a"], 3)).toBe(0);
  });
});
