import type { TranscriptDb, TranscriptLine, TranscriptSession } from "../../lib/transcripts";

/// TranscriptDb in memory, with the database's own rule that a deleted session
/// stays deleted.
export class MemoryTranscripts implements TranscriptDb {
  held = new Map<string, TranscriptSession>();
  kept = new Map<string, TranscriptLine>();
  deleted = new Set<string>();
  fail = false;
  async write(session: TranscriptSession, lines: TranscriptLine[]) {
    if (this.fail) throw new Error("disk full");
    if (this.deleted.has(session.id)) return false;
    this.held.set(session.id, session);
    for (const line of lines) this.kept.set(line.id, line);
    return true;
  }
  writeLast(session: TranscriptSession | null, lines: TranscriptLine[]) {
    if (session) this.held.set(session.id, session);
    for (const line of lines) this.kept.set(line.id, line);
  }
  async sessions() {
    return [...this.held.values()];
  }
  async lines(id: string) {
    return [...this.kept.values()].filter((line) => line.sessionId === id);
  }
  async remove(id: string) {
    this.deleted.add(id);
    this.drop(id);
  }
  async sweep(beforeMs: number, keepId: string | null) {
    for (const s of [...this.held.values()]) if (s.startedAtMs < beforeMs && s.id !== keepId) this.drop(s.id);
  }
  private drop(id: string) {
    this.held.delete(id);
    for (const line of [...this.kept.values()]) if (line.sessionId === id) this.kept.delete(line.id);
  }
}
