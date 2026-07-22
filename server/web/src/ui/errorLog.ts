/// Rolling log of connection events and errors, surfaced on the Diagnostics
/// screen so a misbehavior during a service is legible after the fact rather
/// than a shrug. Pure: callers stamp the time (Date.now()) so this stays
/// testable. Newest entries are last; capped so a long service can't grow it
/// without bound.
export type ErrorKind = "state" | "error" | "device";

export interface LogEntry {
  atMs: number;
  kind: ErrorKind;
  message: string;
}

const MAX_ENTRIES = 50;

export class ErrorLog {
  private log: LogEntry[] = [];

  get entries(): LogEntry[] {
    return this.log.slice();
  }

  record(atMs: number, kind: ErrorKind, message: string): void {
    this.log.push({ atMs, kind, message });
    if (this.log.length > MAX_ENTRIES) {
      this.log.splice(0, this.log.length - MAX_ENTRIES);
    }
  }

  clear(): void {
    this.log = [];
  }
}
