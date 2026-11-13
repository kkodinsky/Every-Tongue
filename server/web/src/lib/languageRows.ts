/// Which languages the listener page offers as rows, and in what order.
///
/// The join used to be a dropdown that opened on English and a button under
/// it (until 2026-11-13). The person using it is the one least able to: they
/// may read no English, and they are hunting a 21-item native menu for the
/// shape of their own script. Now each language is a row, in its own script,
/// and tapping it joins — so the question is which rows come first.
///
/// 1. The phone's own language, when the room can speak it. It is almost
///    always the answer, so it is the row under the thumb.
/// 2. The languages this service is already speaking.
/// 3. Everything else, behind one "Other languages" row. They start on
///    request and take a few seconds; a screen of twenty equal rows would bury
///    the two that are already running.
///
/// When the room could not be read, or has not opened, nothing is known to be
/// running: the phone's language leads and the rest fold away.
import { canonicalLanguage } from "./listenerStrings";
import type { RoomFeed } from "./signaling";

export interface LanguageRows {
  /// Shown at once. The first is the phone's own language when `mine` is set.
  primary: RoomFeed[];
  /// Behind the "Other languages" row.
  more: RoomFeed[];
  /// The code of the phone's language, when it is among the rows.
  mine: string | null;
}

export function languageRows(
  list: readonly RoomFeed[],
  phoneLanguage: string,
  runningKnown: boolean,
): LanguageRows {
  const phone = canonicalLanguage(phoneLanguage);
  const own = list.find((l) => canonicalLanguage(l.code) === phone) ?? null;
  const running = runningKnown ? list.filter((l) => l.onDemand !== true && l !== own) : [];
  const primary = [...(own ? [own] : []), ...running];
  const shown = new Set(primary);
  const more = list.filter((l) => !shown.has(l));
  // Nothing to lead with — an unknown phone language and an unread room. A
  // lone "Other languages" row would be a menu with the menu hidden.
  if (primary.length === 0) return { primary: [...list], more: [], mine: null };
  return { primary, more, mine: own?.code ?? null };
}
