/// Pure selection and note logic for the listener page's language dropdown.
///
/// The dropdown is filled from the room once a code is known (live languages
/// first, followed by any on-demand languages the room can start), or from the
/// full fallback list before a room is read. Selecting a language re-typesets
/// the page immediately without joining — the listener taps Start listening
/// when they are ready.
import {
  canonicalLanguage,
  nativeLanguageName,
  type ListenerStrings,
} from "./listenerStrings";
import type { RoomFeed } from "./signaling";

export type LangNote =
  | { kind: "enterCode" }
  | { kind: "one"; name: string }
  | { kind: "many"; count: number }
  | { kind: "unreadable" }
  | { kind: "notOpen" };

/// Which language the dropdown should hold after its options are replaced.
///
/// 1. Keep the congregant's existing choice when the new list still carries it
///    — the picker refills while they are typing the code, and having their
///    selection jump on the last character would be its own bug.
/// 2. Otherwise match the phone's own language (folding aliases like nb-NO -> no).
/// 3. Otherwise fall back to the first option in the list.
export function pickSelectedLanguage(
  list: readonly RoomFeed[],
  current: string,
  phoneLanguage: string,
): string | null {
  if (current && list.some((l) => l.code === current)) return current;
  const phone = canonicalLanguage(phoneLanguage);
  const match = list.find((l) => canonicalLanguage(l.code) === phone);
  return match?.code ?? list[0]?.code ?? null;
}

/// What the room's feed list says about how many languages are already live.
///
/// Counts only languages currently being SPOKEN, not on-demand entries: a room
/// with two live feeds and nineteen on-request languages is in 2 languages,
/// not 21.
export function roomLangNote(feeds: readonly RoomFeed[]): LangNote {
  const live = feeds.filter((f) => !f.onDemand);
  if (live.length === 1) {
    return { kind: "one", name: nativeLanguageName(live[0]!.code, live[0]!.name) };
  }
  if (live.length > 1) return { kind: "many", count: live.length };
  // A room with a menu but nothing live yet: say nothing misleading.
  return { kind: "enterCode" };
}

/// The line under the language dropdown, answering whichever question is live.
///
/// When the selected language would have to be STARTED on request, that answer
/// wins over the room summary — the congregant is about to wait several seconds
/// after tapping Start listening, and telling them beforehand is the whole point.
export function resolveLangNote(
  note: LangNote,
  selectedIsOnDemand: boolean,
  strings: ListenerStrings,
): string {
  if (selectedIsOnDemand) return strings.langNoteOnDemand;
  switch (note.kind) {
    case "one":
      return strings.langNoteOne(note.name);
    case "many":
      return strings.langNoteMany(note.count);
    case "unreadable":
      return strings.langNoteUnreadable;
    case "notOpen":
      return strings.langNoteNotOpen;
    case "enterCode":
      return strings.langNoteEnterCode;
  }
}

export type SwitchFailReason = "noLanguage" | "roomFull" | "failed";

export interface SwitchFallback {
  room: string;
  lang: string;
}

/// Choose the fallback language option after a switch attempt fails, or `null`
/// when the fallback no longer applies (e.g. listener changed room code, old
/// language disappeared from the picker, or we are already on that language).
export function planSwitchFallback(
  fallback: SwitchFallback | null,
  currentRoom: string,
  currentLang: string,
  findOption: (code: string) => string | null,
): string | null {
  if (!fallback || currentRoom !== fallback.room) return null;
  const matched = findOption(fallback.lang);
  if (!matched || matched === currentLang) return null;
  return matched;
}
