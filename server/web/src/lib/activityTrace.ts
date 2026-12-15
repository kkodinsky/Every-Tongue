/// A rolling record of WHEN something was making sound, one mark per second.
///
/// The Live rail draws the speaker and every language on one three-minute
/// clock (DESIGN.md, 2026-11-13), because the two things an operator has to
/// tell apart look identical on a meter: a preacher who has paused, and a feed
/// that has died. On a shared clock they do not — a pause is a gap in every
/// row, a fault is a gap in one row under a speaker who kept talking. The band
/// applies the same comparison to decide what to say (lib/consoleView).
///
/// Pure, with the clock passed in, like the rest of the telemetry: it is acted
/// on mid-service and has to be testable without a microphone or a socket.

/// How much history the rail shows.
export const TRACE_SECONDS = 180;
/// Number of density bars drawn across the three-minute activity window.
export const TRACE_BUCKETS = 36;

export interface ActivityTrace {
  /// One slot per second, addressed by `second % TRACE_SECONDS`.
  readonly marks: boolean[];
  /// The newest second written, or null before anything has been.
  readonly headSec: number | null;
}

export function emptyTrace(): ActivityTrace {
  return { marks: new Array<boolean>(TRACE_SECONDS).fill(false), headSec: null };
}

const slot = (sec: number): number => ((sec % TRACE_SECONDS) + TRACE_SECONDS) % TRACE_SECONDS;

/// Record whether the source was active during the second containing `atMs`.
///
/// Seconds skipped since the last call are cleared rather than left holding
/// whatever was there three minutes ago: a tab the browser stopped ticking
/// must come back showing a gap, not a replay.
export function noteActivity(prior: ActivityTrace, atMs: number, active: boolean): ActivityTrace {
  const sec = Math.floor(atMs / 1000);
  if (prior.headSec !== null && sec < prior.headSec) return prior;
  const marks = prior.marks.slice();
  if (prior.headSec === null || sec - prior.headSec >= TRACE_SECONDS) {
    marks.fill(false);
  } else {
    for (let s = prior.headSec + 1; s <= sec; s += 1) marks[slot(s)] = false;
  }
  // A second already marked stays marked: two samples can land in one second,
  // and sound heard in the first half of it was still heard.
  marks[slot(sec)] = (prior.headSec === sec && marks[slot(sec)] === true) || active;
  return { marks, headSec: sec };
}

function markedAt(trace: ActivityTrace, sec: number): boolean {
  if (trace.headSec === null || sec > trace.headSec || sec <= trace.headSec - TRACE_SECONDS) {
    return false;
  }
  return trace.marks[slot(sec)] === true;
}

/// A run of activity as fractions of the window: 0 is three minutes ago, 1 is now.
export interface TraceSpan {
  from: number;
  to: number;
}

/// The runs of activity in the window ending at `nowMs`, oldest first.
export function traceSpans(trace: ActivityTrace, nowMs: number): TraceSpan[] {
  const nowSec = Math.floor(nowMs / 1000);
  const first = nowSec - TRACE_SECONDS + 1;
  const spans: TraceSpan[] = [];
  let runStart: number | null = null;
  for (let s = first; s <= nowSec + 1; s += 1) {
    const on = s <= nowSec && markedAt(trace, s);
    if (on && runStart === null) runStart = s;
    if (!on && runStart !== null) {
      spans.push({ from: (runStart - first) / TRACE_SECONDS, to: (s - first) / TRACE_SECONDS });
      runStart = null;
    }
  }
  return spans;
}

/// Measured speech density (0…1) in `count` equal slices across the
/// three-minute window ending at `nowMs`, oldest first.
export function traceBuckets(
  trace: ActivityTrace,
  nowMs: number,
  count = TRACE_BUCKETS,
): number[] {
  if (count <= 0) return [];
  const buckets = new Array<number>(count).fill(0);
  if (trace.headSec === null) return buckets;
  const nowSec = Math.floor(nowMs / 1000);
  const first = nowSec - TRACE_SECONDS + 1;
  const hits = new Array<number>(count).fill(0);
  const totals = new Array<number>(count).fill(0);
  for (let s = 0; s < TRACE_SECONDS; s += 1) {
    const b = Math.min(count - 1, Math.floor((s * count) / TRACE_SECONDS));
    totals[b] = (totals[b] ?? 0) + 1;
    if (markedAt(trace, first + s)) hits[b] = (hits[b] ?? 0) + 1;
  }
  for (let b = 0; b < count; b += 1) {
    const total = totals[b] ?? 0;
    buckets[b] = total > 0 ? (hits[b] ?? 0) / total : 0;
  }
  return buckets;
}

/// How many seconds the source was active AFTER `sinceMs`, up to `nowMs`.
///
/// What a stalled feed is measured in. Wall-clock seconds since a feed last
/// spoke cannot tell a dead feed from a quiet room; seconds of SPEECH since it
/// last spoke can. Capped at the window: a feed quiet for longer than the rail
/// remembers is judged on the last three minutes.
export function activeSecondsSince(trace: ActivityTrace, sinceMs: number, nowMs: number): number {
  const nowSec = Math.floor(nowMs / 1000);
  const from = Math.max(Math.floor(sinceMs / 1000) + 1, nowSec - TRACE_SECONDS + 1);
  let count = 0;
  for (let s = from; s <= nowSec; s += 1) if (markedAt(trace, s)) count += 1;
  return count;
}
