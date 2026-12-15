import { describe, expect, it } from "vitest";
import {
  baseLanguage,
  canonicalLanguage,
  hasStringsFor,
  languageDirection,
  localizedLanguages,
  nativeLanguageName,
  stringsFor,
  type ListenerStrings,
} from "./listenerStrings";
import { GEMINI_TARGETS } from "./geminiLive";

/// Every language this build can broadcast — the exact set a congregant can be
/// offered on the listener page. GEMINI_TARGETS alone since 2026-08-20; it was a
/// union with the OpenAI engine's 13 outputs until that engine was removed.
const BROADCASTABLE = [...GEMINI_TARGETS].map((l) => l.code);

describe("listener strings", () => {
  it("speaks every language this build can broadcast", () => {
    for (const code of BROADCASTABLE) {
      expect(hasStringsFor(code), `no UI translation for ${code}`).toBe(true);
      expect(nativeLanguageName(code, "fallback")).not.toBe("fallback");
    }
  });

  // The other direction, since a phone may ask for any of these to be started
  // (2026-08-30). A table for a language no feed can be opened in is a language
  // sitting in a congregant's picker that can only ever answer with silence —
  // worse than the English island the test above prevents, because they chose
  // it. The two sets have to move together or not at all.
  it("can broadcast every language it writes itself in", () => {
    const speakable = new Set(BROADCASTABLE.map(baseLanguage));
    for (const code of localizedLanguages()) {
      expect(speakable.has(code), `${code} has a translated page but no feed`).toBe(true);
    }
  });

  it("reduces regional tags to the language they are", () => {
    expect(baseLanguage("et-EE")).toBe("et");
    expect(baseLanguage("pt_BR")).toBe("pt");
    expect(baseLanguage("ZH-Hans")).toBe("zh");
    expect(stringsFor("et-EE").greeting).toBe("Tere tulemast");
  });

  // Norwegian has arrived as both "nb" and "no" depending on the engine. A congregant
  // reading the page cannot be expected to care which engine is running.
  it("treats nb and no as the same language", () => {
    expect(stringsFor("nb")).toEqual(stringsFor("no"));
    expect(nativeLanguageName("nb", "Norwegian")).toBe("Norsk");
  });

  // A Norwegian phone reports "nb-NO"; the console's menu says "no". The
  // picker's auto-select has to see those as one language, or the one
  // congregant whose phone already knows what they speak gets English.
  it("folds aliases so a phone's tag matches the menu's code", () => {
    expect(canonicalLanguage("nb-NO")).toBe("no");
    expect(canonicalLanguage("no")).toBe("no");
    expect(canonicalLanguage("et-EE")).toBe("et");
    expect(canonicalLanguage("pt_BR")).toBe("pt");
    expect(canonicalLanguage("tl-PH")).toBe("fil");
    expect(canonicalLanguage("iw")).toBe("he");
    expect(canonicalLanguage("jw")).toBe("jv");
    expect(canonicalLanguage("in-ID")).toBe("id");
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
      expect(strings.largeCaptions, code).not.toBe("Large captions");
      expect(strings.cancel, code).not.toBe("Cancel");
      expect(strings.retry, code).not.toBe("Try again");
      expect(strings.joinButton, code).not.toBe("Start listening");
      expect(strings.tallyConnected, code).not.toBe("Connected");
      expect(strings.recentRoomsLabel, code).not.toBe("Recent rooms");
      expect(strings.removeSavedRoom("A3B4C6"), code).toContain("A3B4C6");
      expect(strings.removeSavedRoom("A3B4C6"), code).not.toBe("Remove A3B4C6");
      expect(strings.installTitle, code).not.toBe("Add to Home Screen");
      expect(strings.installIosSteps, code).not.toBe(stringsFor("en").installIosSteps);
      expect(strings.installAndroidNote, code).not.toBe(stringsFor("en").installAndroidNote);
      expect(strings.installButton, code).not.toBe("Add to Home Screen");
      expect(strings.installDismiss, code).not.toBe("Got it");
    }
  });

  it("builds the language notes around a name or a count", () => {
    expect(stringsFor("en").langNoteOne("Estonian")).toBe("This event is in Estonian.");
    expect(stringsFor("en").langNoteMany(3)).toBe("This event is in 3 languages.");
    expect(stringsFor("et").langNoteOne("Eesti keel")).toContain("Eesti keel");
    expect(stringsFor("ru").langNoteMany(2)).toContain("2");
  });

  // An Arabic or Hebrew page laid out left to right puts the buttons on the
  // wrong side and reads its punctuation backwards.
  it("lays right-to-left scripts out right to left", () => {
    for (const code of ["ar", "he", "fa", "ur", "sd", "ar-EG"]) {
      expect(languageDirection(code), code).toBe("rtl");
    }
    for (const code of ["en", "pl", "nl", "zh", "hi"]) {
      expect(languageDirection(code), code).toBe("ltr");
    }
  });

  it("speaks Polish, Dutch and Arabic among the 2026-12-13 additions", () => {
    expect(stringsFor("pl").joinButton).not.toBe("Start listening");
    expect(stringsFor("nl-NL").joinButton).not.toBe("Start listening");
    expect(nativeLanguageName("ar", "Arabic")).toBe("العربية");
    expect(BROADCASTABLE.length).toBe(76);
  });
});
