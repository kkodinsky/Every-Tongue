import { describe, expect, it } from "vitest";
import {
  baseLanguage,
  hasStringsFor,
  nativeLanguageName,
  stringsFor,
  type ListenerStrings,
} from "./listenerStrings";
import { AZURE_TARGETS } from "./azureLanguages";
import { GEMINI_TARGETS } from "./geminiLive";
import { OUTPUT_LANGUAGES } from "./languages";

/// Every language any engine in this build can broadcast — the exact set a
/// congregant can be offered on the listener page.
const BROADCASTABLE = [...OUTPUT_LANGUAGES, ...AZURE_TARGETS, ...GEMINI_TARGETS].map(
  (l) => l.code,
);

describe("listener strings", () => {
  it("speaks every language this build can broadcast", () => {
    for (const code of BROADCASTABLE) {
      expect(hasStringsFor(code), `no UI translation for ${code}`).toBe(true);
      expect(nativeLanguageName(code, "fallback")).not.toBe("fallback");
    }
  });

  it("reduces regional tags to the language they are", () => {
    expect(baseLanguage("et-EE")).toBe("et");
    expect(baseLanguage("pt_BR")).toBe("pt");
    expect(baseLanguage("ZH-Hans")).toBe("zh");
    expect(stringsFor("et-EE").greeting).toBe("Tere tulemast");
  });

  // Norwegian arrives as "nb" from Azure and "no" from Gemini. A congregant
  // reading the page cannot be expected to care which engine is running.
  it("treats nb and no as the same language", () => {
    expect(stringsFor("nb")).toEqual(stringsFor("no"));
    expect(nativeLanguageName("nb", "Norwegian")).toBe("Norsk");
  });

  it("falls back to English rather than to a blank", () => {
    const unknown = stringsFor("zz");
    expect(unknown.joinButton).toBe("Start listening");
    expect(nativeLanguageName("zz", "Klingon")).toBe("Klingon");
    expect(hasStringsFor("zz")).toBe(false);
  });

  // The point of the table is that nothing on the page is left in a language
  // the reader did not ask for, so every key has to be answered — a Partial
  // that quietly dropped one would show as an English island.
  it("answers every key in every language it claims to speak", () => {
    const keys = Object.keys(stringsFor("en")) as (keyof ListenerStrings)[];
    for (const code of new Set(BROADCASTABLE.map(baseLanguage))) {
      const strings = stringsFor(code);
      for (const key of keys) {
        expect(strings[key], `${code}.${key}`).toBeTruthy();
      }
      if (code === "en") continue;
      // ...and answered in that language, not passed through from English.
      expect(strings.joinButton, code).not.toBe("Start listening");
      expect(strings.tallyConnected, code).not.toBe("Connected");
    }
  });

  it("builds the language notes around a name or a count", () => {
    expect(stringsFor("en").langNoteOne("Estonian")).toBe("This service is in Estonian.");
    expect(stringsFor("en").langNoteMany(3)).toBe("This service is in 3 languages.");
    expect(stringsFor("et").langNoteOne("Eesti keel")).toContain("Eesti keel");
    expect(stringsFor("ru").langNoteMany(2)).toContain("2");
  });
});
