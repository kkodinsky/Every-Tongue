/// What changed in the console, written for the person operating it.
///
/// The church's desk is not run by the person who built this, and it is
/// sometimes not the same person two weeks running (PRODUCT.md). So a feature
/// that shipped on Sunday is invisible by the following Sunday: nobody
/// announced it, the release lives in a commit log nobody at a sound desk
/// reads, and the operator's only way to discover a new warning line is to
/// trigger the fault it warns about.
///
/// Hand-written, deliberately. Generating these from git history would produce
/// this project's commit messages, which are essays addressed to whoever next
/// edits the code — the wrong register, the wrong audience, and full of names
/// (`inputDelta`, `planReconnect`) that mean nothing in a booth. An entry here
/// is a sentence about what the operator can now do or now see.
///
/// Newest first. `date` is ISO so it sorts and compares as a string; `seen`
/// tracking in settings stores exactly this value, so entries must never be
/// reordered or back-dated once shipped.
export interface ReleaseNote {
  /// The console's version as of this release. The app does not carry a
  /// version anywhere else, deliberately: a number in a constant somewhere and
  /// a list of notes somewhere else drift apart on the first release anyone is
  /// in a hurry for, and the drift is invisible until an operator reads a
  /// version that describes a console they are not running. Shipping a note IS
  /// shipping a version.
  ///
  /// The app predates its own numbering; it ran in a church for months before
  /// anything called it 1.0. This is the first release that announces itself,
  /// so it is the first one with a number.
  version: string;
  date: string;
  title: string;
  lines: string[];
}

export const RELEASE_NOTES: readonly ReleaseNote[] = [
  {
    version: "1.0",
    date: "2026-08-30",
    title: "Phones stay connected, and pick their own language",
    lines: [
      "A phone that drops now reconnects itself instead of showing the join screen again. Nobody has to keep tapping Start listening through a service.",
      "A visitor can pick a language you did not configure, and the console starts a translation for it on the spot. Settings sets how many of these may run at once; each one is billed to this church's API key and appears on the Live screen while it runs.",
      "Korean was added, along with the rest of the languages the listener page can speak.",
      "The console now warns you when its input carries two voices — a speaker and a stage interpreter both reaching the desk send. It appears under the gate fader while the service is running.",
      "Settings has a switch for when a human interpreter is in the room, which asks the translator not to repeat what the interpreter already said.",
      "The QR screen prints. With the church wifi filled in under Settings, the sheet carries a second code that joins the network, so a visitor scans one and then the other.",
    ],
  },
];

/// The newest entry's date, or null when there are no notes at all. This is the
/// value `notesSeenDate` is compared against, so it is the one definition of
/// "up to date" the console has.
export function latestNoteDate(notes: readonly ReleaseNote[] = RELEASE_NOTES): string | null {
  return notes[0]?.date ?? null;
}

/// What this console calls itself, for the nameplate. Read off the newest note
/// so the number and the description of what it contains cannot disagree.
export function appVersion(notes: readonly ReleaseNote[] = RELEASE_NOTES): string | null {
  return notes[0]?.version ?? null;
}

/// Whether the nameplate should carry its unread dot.
///
/// A console that has NEVER recorded a look shows the dot: a desk running a
/// version it has not been introduced to is exactly the case this exists for.
/// The alternative — treating "no record" as "nothing new" — would hide the
/// notes from every operator who had not already found them, which is all of
/// them.
export function hasUnreadNotes(
  seenDate: string | null,
  notes: readonly ReleaseNote[] = RELEASE_NOTES,
): boolean {
  const latest = latestNoteDate(notes);
  if (latest === null) return false;
  return seenDate === null || seenDate < latest;
}
