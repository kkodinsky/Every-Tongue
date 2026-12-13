import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadCaseAudio, loadCorpus, validateManifest } from "./corpus";
import { testCases, writeCorpus } from "./testing";

const isTarget = (code: string) => ["en", "ru", "et"].includes(code);

describe("validateManifest", () => {
  it("accepts a complete manifest", () => {
    expect(validateManifest({ name: "sermons", description: "", cases: testCases(2) }, isTarget)).toEqual([]);
  });

  it("lists every problem at once", () => {
    const problems = validateManifest(
      {
        name: "bad name!",
        cases: [
          { id: "a", audio: "a.wav", sourceLang: "et", transcript: "tere", references: { en: "", xx: "hi", et: "tere" } },
          { id: "a", audio: "", sourceLang: "et", transcript: " ", references: [], terms: { en: "Paul" }, tags: "x" },
          "nope",
        ],
      },
      isTarget,
    );
    expect(problems).toEqual([
      "name may only use letters, digits, . _ -",
      "description is missing",
      "case a: references.en is empty",
      "case a: references.xx is not a language the console translates into",
      "case a: references.et is the source language",
      "case a: id is used twice",
      "case a: audio is missing",
      "case a: transcript is missing",
      "case a: references must be an object (it may be empty)",
      "case a: terms.en must be a list of words",
      "case a: tags must be a list of words",
      "cases[2] must be an object",
    ]);
  });

  it("allows a case with no reference: it is still judged against its transcript", () => {
    expect(validateManifest({ name: "n", description: "", cases: [{ ...testCases(1)[0], references: {} }] }, isTarget)).toEqual([]);
  });

  it("refuses an empty corpus", () => {
    expect(validateManifest({ name: "n", description: "", cases: [] }, isTarget)).toEqual(["cases is empty"]);
    expect(validateManifest([], isTarget)).toEqual(["manifest.json must be an object"]);
  });
});

describe("loadCorpus", () => {
  it("loads a corpus and hashes it by content", () => {
    const first = loadCorpus(writeCorpus(3), isTarget);
    expect(first.manifest.cases.length).toBe(3);
    expect(loadCaseAudio(first, first.manifest.cases[0]!).length).toBe(16000);
    expect(loadCorpus(writeCorpus(3), isTarget).hash).toBe(first.hash);
    const edited = writeCorpus(3, "test-corpus", (m) => (m.cases[0]!.references.en = "a different reference"));
    expect(loadCorpus(edited, isTarget).hash).not.toBe(first.hash);
  });

  it("refuses a missing, undecodable or too-short recording before anything runs", () => {
    const dir = writeCorpus(3, "test-corpus", (m) => (m.cases[2]!.audio = "audio/missing.wav"));
    writeFileSync(join(dir, "audio", "1.wav"), "not audio");
    writeFileSync(join(dir, "audio", "2.wav"), Buffer.from(loadCorpusBytes(0.1)));
    expect(() => loadCorpus(dir, isTarget)).toThrow(
      /3 problem\(s\)[\s\S]*case-1: audio\/1\.wav is not a WAV[\s\S]*case-2: audio\/2\.wav is under half a second[\s\S]*case-3: audio\/missing\.wav not found/,
    );
  });

  it("refuses a recording outside the corpus directory", () => {
    const dir = writeCorpus(1, "test-corpus", (m) => (m.cases[0]!.audio = "../../etc/passwd"));
    expect(() => loadCorpus(dir, isTarget)).toThrow(/audio must be inside the corpus directory/);
  });

  it("says which file is not JSON, or is not there", () => {
    const dir = writeCorpus(1);
    writeFileSync(join(dir, "manifest.json"), "{ nope");
    expect(() => loadCorpus(dir, isTarget)).toThrow(/manifest\.json is not valid JSON/);
    expect(() => loadCorpus(join(dir, "absent"), isTarget)).toThrow(/manifest\.json not found/);
  });
});

function loadCorpusBytes(seconds: number): Buffer {
  const pcm = Buffer.alloc(Math.round(16000 * seconds) * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
