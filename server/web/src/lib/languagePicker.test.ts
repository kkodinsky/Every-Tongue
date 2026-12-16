import { describe, expect, it } from "vitest";
import {
  pickSelectedLanguage,
  planSwitchFallback,
  resolveLangNote,
  roomLangNote,
} from "./languagePicker";
import { stringsFor } from "./listenerStrings";
import type { RoomFeed } from "./signaling";

const feed = (code: string, name = code, onDemand = false): RoomFeed => ({
  code,
  name,
  ...(onDemand ? { onDemand: true } : {}),
});

describe("pickSelectedLanguage", () => {
  const room = [feed("en", "English"), feed("ru", "Russian"), feed("no", "Norwegian"), feed("ko", "Korean", true)];

  it("keeps the listener's current selection when the new list still carries it", () => {
    expect(pickSelectedLanguage(room, "ko", "ru-RU")).toBe("ko");
  });

  it("picks the phone's language when the current selection is absent or empty", () => {
    expect(pickSelectedLanguage(room, "", "ru-RU")).toBe("ru");
    expect(pickSelectedLanguage(room, "de", "ru-RU")).toBe("ru");
  });

  it("folds language aliases when matching the phone's language", () => {
    expect(pickSelectedLanguage(room, "", "nb-NO")).toBe("no");
  });

  it("falls back to the first option when neither current nor phone matches", () => {
    expect(pickSelectedLanguage(room, "de", "sw-KE")).toBe("en");
  });

  it("returns null for an empty list", () => {
    expect(pickSelectedLanguage([], "en", "en-US")).toBeNull();
  });
});

describe("roomLangNote", () => {
  it("names the single live language in its own script", () => {
    const feeds = [feed("et", "Estonian"), feed("ko", "Korean", true), feed("de", "German", true)];
    expect(roomLangNote(feeds)).toEqual({ kind: "one", name: "Eesti keel" });
  });

  it("counts only live languages, not on-demand entries", () => {
    const feeds = [
      feed("en", "English"),
      feed("ru", "Russian"),
      feed("ko", "Korean", true),
      feed("de", "German", true),
    ];
    expect(roomLangNote(feeds)).toEqual({ kind: "many", count: 2 });
  });

  it("falls back to enterCode when a room has no live feeds yet", () => {
    const feeds = [feed("ko", "Korean", true)];
    expect(roomLangNote(feeds)).toEqual({ kind: "enterCode" });
  });
});

describe("resolveLangNote", () => {
  const en = stringsFor("en");

  it("prefers the on-demand note whenever the selected option is on-demand", () => {
    expect(resolveLangNote({ kind: "many", count: 2 }, true, en)).toBe(en.langNoteOnDemand);
    expect(resolveLangNote({ kind: "one", name: "Eesti keel" }, true, en)).toBe(
      en.langNoteOnDemand,
    );
  });

  it("renders the room note when the selected option is already live", () => {
    expect(resolveLangNote({ kind: "one", name: "Eesti keel" }, false, en)).toBe(
      "This event is in Eesti keel.",
    );
    expect(resolveLangNote({ kind: "many", count: 3 }, false, en)).toBe(
      "This event is in 3 languages.",
    );
    expect(resolveLangNote({ kind: "notOpen" }, false, en)).toBe(en.langNoteNotOpen);
    expect(resolveLangNote({ kind: "unreadable" }, false, en)).toBe(en.langNoteUnreadable);
    expect(resolveLangNote({ kind: "enterCode" }, false, en)).toBe(en.langNoteEnterCode);
  });
});

describe("planSwitchFallback", () => {
  const options = new Set(["en", "ru", "ar"]);
  const findOption = (code: string) => (options.has(code) ? code : null);

  it("restores the prior language when the room matches and the option still exists", () => {
    expect(planSwitchFallback({ room: "ABC234", lang: "en" }, "ABC234", "ar", findOption)).toBe(
      "en",
    );
  });

  it("returns null if the room code changed before fallback ran", () => {
    expect(planSwitchFallback({ room: "ABC234", lang: "en" }, "XYZ789", "ar", findOption)).toBeNull();
  });

  it("returns null if the prior language is no longer offered", () => {
    expect(planSwitchFallback({ room: "ABC234", lang: "de" }, "ABC234", "ar", findOption)).toBeNull();
  });

  it("returns null when already on the fallback language or when no fallback is armed", () => {
    expect(planSwitchFallback({ room: "ABC234", lang: "en" }, "ABC234", "en", findOption)).toBeNull();
    expect(planSwitchFallback(null, "ABC234", "ar", findOption)).toBeNull();
  });
});
