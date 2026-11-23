/// How a stored session is named on the Live screen's "Past sessions" list.
/// Pure, and in the console's own clock: the operator is finding "last
/// Sunday's service", which is a day and a time on their wall.

import type { PastSession } from "./account";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/// "Sun 22 Nov" — with the year only once it is not this one.
export function sessionDay(atMs: number, nowMs: number): string {
  const d = new Date(atMs);
  const day = `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === new Date(nowMs).getFullYear() ? day : `${day} ${d.getFullYear()}`;
}

/// "10:02–11:34": the first and last line the console stored, which for a
/// session cut off by a closed laptop is as much as anyone knows.
export function sessionSpan(session: PastSession): string {
  return `${hhmm(new Date(session.startedAtMs))}–${hhmm(new Date(session.endedAtMs))}`;
}

/// "142 lines" and, apart from it, "3 errors" — or null when there were none,
/// so the list is quiet about a service that went well.
export function sessionCounts(session: PastSession): { lines: string; errors: string | null } {
  return {
    lines: `${session.lines} ${session.lines === 1 ? "line" : "lines"}`,
    errors: session.errors > 0 ? `${session.errors} ${session.errors === 1 ? "error" : "errors"}` : null,
  };
}
