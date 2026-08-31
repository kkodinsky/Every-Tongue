import { describe, expect, it } from "vitest";
import {
  appVersion,
  hasUnreadNotes,
  latestNoteDate,
  RELEASE_NOTES,
  type ReleaseNote,
} from "./releaseNotes";

const notes: ReleaseNote[] = [
  { version: "1.1", date: "2026-09-06", title: "Newer", lines: ["b"] },
  { version: "1.0", date: "2026-08-30", title: "Older", lines: ["a"] },
];

describe("release notes", () => {
  it("raises the dot for a console that has never looked", () => {
    // The case this exists for: a desk running a version nobody introduced it
    // to. Treating "no record" as "nothing new" would hide the notes from
    // every operator who had not already found them, which is all of them.
    expect(hasUnreadNotes(null, notes)).toBe(true);
  });

  it("clears once the newest note has been seen, and returns when one ships", () => {
    expect(hasUnreadNotes("2026-09-06", notes)).toBe(false);
    expect(hasUnreadNotes("2026-08-30", notes)).toBe(true);
  });

  it("has nothing to say when there are no notes", () => {
    expect(latestNoteDate([])).toBeNull();
    expect(appVersion([])).toBeNull();
    expect(hasUnreadNotes(null, [])).toBe(false);
  });

  // The nameplate reads the version off the newest note rather than a separate
  // constant, so the number and the description of what is in it cannot drift.
  it("takes the console's version from the newest note", () => {
    expect(appVersion(notes)).toBe("1.1");
    expect(appVersion()).toBe(RELEASE_NOTES[0]!.version);
  });

  // The seen-date is compared as a string, so the shipped list has to be sorted
  // newest-first and stay ISO. Reordering or back-dating a shipped entry would
  // silently stop raising the dot on every console that had already read it.
  it("ships notes newest first, in ISO dates", () => {
    const dates = RELEASE_NOTES.map((n) => n.date);
    expect(dates).toEqual([...dates].sort().reverse());
    for (const date of dates) expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("writes for the booth, not the repository", () => {
    // An entry naming a symbol is an entry addressed to the wrong reader.
    for (const note of RELEASE_NOTES) {
      expect(note.lines.length, note.title).toBeGreaterThan(0);
      for (const line of note.lines) {
        expect(line, note.title).not.toMatch(/[a-z][A-Z]|`|\(\)/);
      }
    }
  });
});
