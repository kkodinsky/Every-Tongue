import { describe, expect, it } from "vitest";
import { OUTPUT_LANGUAGES, outputName } from "./languages";

// Mirrors Tests/LanguageTests.swift.
describe("languages", () => {
  it("has thirteen output languages led by English", () => {
    expect(OUTPUT_LANGUAGES).toHaveLength(13);
    expect(OUTPUT_LANGUAGES[0]?.code).toBe("en");
    expect(OUTPUT_LANGUAGES.some((l) => l.code === "ru")).toBe(true);
  });

  it("has unique codes", () => {
    expect(new Set(OUTPUT_LANGUAGES.map((l) => l.code)).size).toBe(OUTPUT_LANGUAGES.length);
  });

  it("outputName falls back to the code", () => {
    expect(outputName("en")).toBe("English");
    expect(outputName("ru")).toBe("Russian");
    expect(outputName("zz")).toBe("zz");
  });
});
