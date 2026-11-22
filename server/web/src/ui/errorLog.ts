/// Rolling log of connection events and errors, surfaced on the Diagnostics
/// screen so a misbehavior during a service is legible after the fact rather
/// than a shrug. Pure: callers stamp the time (Date.now()) so this stays
/// testable. Newest entries are last; capped so a long service can't grow it
/// without bound.
export type ErrorKind = "state" | "error" | "device";

export interface LogEntry {
  /// Monotonic id (never reused, survives eviction) so a renderer can append
  /// only genuinely-new rows even after the cap has wrapped.
  seq: number;
  atMs: number;
  kind: ErrorKind;
  message: string;
}

const MAX_ENTRIES = 50;

export class ErrorLog {
  private log: LogEntry[] = [];
  private nextSeq = 0;
  /// Told of every line as it is written, before the cap can evict it: this is
  /// how the log reaches the organization's account (lib/eventOutbox.ts).
  /// Clearing the screen's log does not un-tell it.
  onRecord: ((entry: LogEntry) => void) | null = null;

  get entries(): LogEntry[] {
    return this.log.slice();
  }

  record(atMs: number, kind: ErrorKind, message: string): void {
    const entry = { seq: this.nextSeq++, atMs, kind, message };
    this.log.push(entry);
    if (this.log.length > MAX_ENTRIES) {
      this.log.splice(0, this.log.length - MAX_ENTRIES);
    }
    try {
      this.onRecord?.(entry);
    } catch {
      /* a listener's fault must never cost the console its own log */
    }
  }

  clear(): void {
    this.log = [];
  }
}
