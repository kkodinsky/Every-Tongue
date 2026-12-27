/// The session transcript an operator may choose to keep: what the translator
/// heard the speaker say, beside what it said in each language.
///
/// OFF unless the console's owner turns it on, and then kept on this laptop
/// alone. It exists because the stored event log (lib/eventOutbox.ts) answers
/// "did it stay connected?" and deliberately never "was it right?", and a
/// mistranslation reported on Monday could not be looked at by anyone.
///
/// IndexedDB rather than localStorage: a long service in several languages is
/// hundreds of kilobytes of text, and localStorage's few megabytes are shared
/// with the settings and the event outbox, which a service depends on.
///
/// Never in the way of the service. Every write here is after the fact and
/// every failure ends as one sentence (`onProblem`), never as a throw into the
/// socket's message loop.

import { geminiTargetName } from "./geminiLive";
import { GEMINI_LIVE_MODELS } from "./geminiModels";

/// `heard` is the translator's own transcript of the speaker, `said` its
/// translation. Both are the model's words, not a person's.
export type TranscriptRole = "heard" | "said";

export interface TranscriptLine {
  id: string;
  sessionId: string;
  /// The feed it belongs to. Each language is its own session with its own
  /// hearing of the speaker, so `heard` is kept per feed too: a wrong
  /// translation is explained by what THAT feed heard.
  language: string;
  role: TranscriptRole;
  atMs: number;
  /// Orders lines that began in the same millisecond.
  seq: number;
  model: string;
  text: string;
}

export interface TranscriptSession {
  id: string;
  /// The organization that pressed Go Live; null on a console without
  /// accounts. Another organization signing in on this laptop is not shown it.
  churchId: string | null;
  startedAtMs: number;
  /// Null while it runs, and for good if the laptop died mid-session.
  endedAtMs: number | null;
  languages: string[];
  /// The organization's consent to share that was in force at Go Live, or null
  /// when there was none. A session is only ever shared under this one: turning
  /// sharing on later does not reach back to what was said before.
  consentId?: string | null;
  /// When the last of it was sent; absent until then.
  sharedAtMs?: number;
  /// The server will never take it, so it is not sent again.
  shareRefused?: true;
}

/// Where transcripts are kept. An interface so the recorder can be tested
/// without a browser database.
export interface TranscriptDb {
  /// Store lines and their session in one go. Every write carries the session,
  /// so one that failed is made good by the next. False when the session has
  /// been deleted, here or in another window: nothing is stored, and nothing
  /// brings a deleted session back.
  write(session: TranscriptSession, lines: TranscriptLine[]): Promise<boolean>;
  /// `write` for a page that is closing: issued whole before it returns, with
  /// no answer waited for. `session` only when it has never been stored.
  writeLast(session: TranscriptSession | null, lines: TranscriptLine[]): void;
  sessions(): Promise<TranscriptSession[]>;
  lines(sessionId: string): Promise<TranscriptLine[]>;
  remove(sessionId: string): Promise<void>;
  /// Forget everything that began before `beforeMs`.
  sweep(beforeMs: number, keepId: string | null): Promise<void>;
}

/// The same number of days the event log keeps, so there is one answer to
/// "how far back can we look?".
export const TRANSCRIPT_DAYS = 90;
const DAY_MS = 86_400_000;

/// A line ends at a sentence, at this length, or when the talking stopped for
/// this long. The last two are for speech the model never punctuates.
const MAX_LINE = 400;
const LINE_GAP_MS = 5_000;
const SENTENCE_END = /[.!?。！？।؟]["'”’»)\]]?\s*$/;

interface OpenLine {
  line: TranscriptLine;
  lastAtMs: number;
}

/// The most lines held for a database that is refusing them: about an hour of
/// one language, so a laptop with a full disk does not run out of memory too.
const MAX_UNSAVED = 1_000;

export class TranscriptRecorder {
  private session: TranscriptSession | null = null;
  private readonly open = new Map<string, OpenLine>();
  private seq = 0;
  /// Finished lines not yet known to be on disk, the ones being written now
  /// included.
  private unsaved: TranscriptLine[] = [];
  private changed = false;
  private writing: Promise<void> | null = null;
  private wrote = false;
  /// Sessions ended while a write was under way, each finished in turn.
  private closing: Promise<void> = Promise.resolve();
  /// The last write failed: what is said now is not on disk yet. The screen
  /// says so rather than "saving".
  failing = false;
  /// One sentence for the event log, the first time a session's write fails
  /// and when its transcript is deleted from under it.
  onProblem: ((message: string) => void) | null = null;
  private complained = false;

  constructor(
    private readonly db: TranscriptDb,
    private readonly now: () => number = () => Date.now(),
    private readonly newId: () => string = () => crypto.randomUUID(),
  ) {}

  /// Whether the running session will be shared once it ends.
  get sharing(): boolean {
    return typeof this.session?.consentId === "string";
  }

  /// The session being saved right now, or null.
  get recordingId(): string | null {
    return this.session?.id ?? null;
  }

  /// Nothing is written until somebody speaks, so a session in which nobody
  /// did leaves nothing behind.
  begin(id: string, churchId: string | null, languages: string[], consentId: string | null = null): void {
    void this.end();
    this.session = {
      id,
      churchId,
      startedAtMs: this.now(),
      endedAtMs: null,
      languages: [...new Set(languages)],
      consentId,
    };
  }

  /// Sharing was switched off while this session runs: keep saving it here,
  /// share none of it.
  withdraw(): void {
    if (!this.session || this.session.consentId === null) return;
    this.session.consentId = null;
    if (!this.wrote && this.unsaved.length === 0) return; // nothing stored says otherwise
    this.changed = true;
    this.writing ??= this.save();
  }

  note(language: string, role: TranscriptRole, text: string, model: string): void {
    const session = this.session;
    if (!session || text.length === 0) return;
    const key = `${role}:${language}`;
    const atMs = this.now();
    let open = this.open.get(key);
    if (open && (atMs - open.lastAtMs > LINE_GAP_MS || open.line.model !== model)) {
      this.close(key);
      open = undefined;
    }
    if (!open) {
      if (text.trim().length === 0) return;
      // A language a phone asked for mid-service.
      if (!session.languages.includes(language)) session.languages.push(language);
      open = {
        line: { id: this.newId(), sessionId: session.id, language, role, atMs, seq: this.seq++, model, text: "" },
        lastAtMs: atMs,
      };
      this.open.set(key, open);
    }
    open.line.text += text;
    open.lastAtMs = atMs;
    if (open.line.text.length >= MAX_LINE || SENTENCE_END.test(open.line.text)) this.close(key);
  }

  /// A feed's connection ended: its half-finished lines are finished, so the
  /// next connection's first words are not glued to them.
  breakLines(language: string): void {
    this.close(`heard:${language}`);
    this.close(`said:${language}`);
  }

  /// Finish the open lines and wait until they are on disk.
  async flush(): Promise<void> {
    this.closeAll();
    await this.settled();
  }

  /// Everything asked for so far has been written, or has failed.
  async settled(): Promise<void> {
    await this.closing;
    await this.writing;
  }

  /// The page is going away. Every line goes in one write that is issued now:
  /// waiting for the write before it, or for any answer, is waiting for
  /// something a closing page never gets. Lines already being written are sent
  /// again, which stores them once.
  release(): void {
    if (!this.session) return;
    // Held off, so that finishing the open lines does not start an ordinary
    // write for this one to queue behind.
    const { writing } = this;
    this.writing ??= Promise.resolve();
    this.closeAll();
    this.writing = writing;
    if (this.unsaved.length > 0) {
      this.db.writeLast(this.wrote ? null : this.copy(this.session), [...this.unsaved]);
    }
  }

  /// End the session.
  end(): Promise<void> {
    const session = this.session;
    if (!session) return this.closing;
    this.closeAll();
    const { unsaved, writing } = this;
    const spoke = this.wrote || unsaved.length > 0;
    session.endedAtMs = this.now();
    this.session = null;
    this.unsaved = [];
    this.writing = null;
    this.wrote = this.changed = this.failing = this.complained = false;
    if (spoke) {
      this.closing = Promise.all([this.closing, writing])
        .then(() => this.db.write(this.copy(session), unsaved))
        .then(() => {}, (e: unknown) => this.complain(e));
    }
    return this.closing;
  }

  private closeAll(): void {
    for (const key of [...this.open.keys()]) this.close(key);
  }

  private close(key: string): void {
    const open = this.open.get(key);
    if (!open) return;
    this.open.delete(key);
    const line = { ...open.line, text: open.line.text.trim() };
    if (line.text.length === 0) return;
    this.unsaved.push(line);
    if (this.unsaved.length > MAX_UNSAVED) this.unsaved.shift();
    this.changed = true;
    this.writing ??= this.save();
  }

  private copy(session: TranscriptSession): TranscriptSession {
    return { ...session, languages: [...session.languages] };
  }

  /// Write until there is nothing new. A failure keeps its lines for the next
  /// line to bring along.
  private async save(): Promise<void> {
    const session = this.session;
    while (session && this.session === session && this.changed) {
      this.changed = false;
      const batch = [...this.unsaved];
      try {
        const kept = await this.db.write(this.copy(session), batch);
        if (this.session !== session) return;
        if (!kept) {
          this.session = null;
          this.open.clear();
          this.unsaved = [];
          this.onProblem?.("transcript deleted in another window; this session is no longer being saved");
          break;
        }
        this.wrote = true;
        this.failing = false;
        const done = new Set(batch.map((line) => line.id));
        this.unsaved = this.unsaved.filter((line) => !done.has(line.id));
      } catch (e) {
        if (this.session !== session) return;
        this.failing = true;
        if (!this.complained) this.complain(e);
        this.complained = true;
      }
    }
    this.writing = null;
  }

  private complain(e: unknown): void {
    this.onProblem?.(`transcript not fully saved on this laptop: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/// The saved sessions this organization may see, newest first. Anything past
/// its 90 days is deleted on the way, whoever it belongs to.
export async function savedTranscripts(
  db: TranscriptDb,
  churchId: string | null,
  nowMs: number,
  recordingId: string | null = null,
): Promise<TranscriptSession[]> {
  await db.sweep(nowMs - TRANSCRIPT_DAYS * DAY_MS, recordingId);
  const kept = (await db.sessions()).filter((session) => session.churchId === churchId);
  return kept.sort((a, b) => b.startedAtMs - a.startedAtMs);
}

/// What became of a batch: `off` when its consent is no longer in force,
/// `refused` when the server will never take this session (deleted, or text it
/// cannot store), `later` for anything that may go better another time.
export type ShareResult = "stored" | "off" | "refused" | "later";
export type ShareUpload = (session: TranscriptSession, lines: TranscriptLine[]) => Promise<ShareResult>;

export const SHARE_BATCH = 200;
/// A session with no end is one that is still running in another tab, or one
/// whose laptop died. Past this long it is taken to be the second.
const ABANDONED_MS = 12 * 3_600_000;

/// Send every finished session recorded under `consentId` that has not been
/// sent. Never the running one: a service's connection is for the service.
/// A line the server already has is skipped there, so a session interrupted
/// half-way is simply sent again.
export async function shareTranscripts(
  db: TranscriptDb,
  deps: { churchId: string; consentId: string; nowMs: number; recordingId: string | null; busy: () => boolean },
  upload: ShareUpload,
): Promise<{ sent: number; off: boolean }> {
  let sent = 0;
  for (const session of await savedTranscripts(db, deps.churchId, deps.nowMs, deps.recordingId)) {
    if (session.consentId !== deps.consentId || session.sharedAtMs !== undefined || session.shareRefused) continue;
    if (session.id === deps.recordingId) continue;
    if (session.endedAtMs === null && deps.nowMs - session.startedAtMs < ABANDONED_MS) continue;
    const lines = await db.lines(session.id);
    let result: ShareResult = "stored";
    for (let from = 0; from < lines.length && result === "stored"; from += SHARE_BATCH) {
      if (deps.busy()) return { sent, off: false };
      result = await upload(session, lines.slice(from, from + SHARE_BATCH));
    }
    if (result === "refused") {
      await db.write({ ...session, shareRefused: true }, []);
      continue; // it must not hold up the others
    }
    if (result !== "stored") return { sent, off: result === "off" };
    if (await db.write({ ...session, sharedAtMs: deps.nowMs }, [])) sent += 1;
  }
  return { sent, off: false };
}

export function modelLabel(id: string): string {
  return GEMINI_LIVE_MODELS.find((model) => model.id === id)?.label ?? id;
}

const two = (n: number): string => String(n).padStart(2, "0");
const day = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};
const time = (ms: number, seconds = false): string => {
  const d = new Date(ms);
  return `${two(d.getHours())}:${two(d.getMinutes())}${seconds ? `:${two(d.getSeconds())}` : ""}`;
};

export function transcriptTitle(session: TranscriptSession): string {
  const until = session.endedAtMs === null ? "" : `–${time(session.endedAtMs)}`;
  return `${day(session.startedAtMs)}, ${time(session.startedAtMs)}${until}`;
}

export function transcriptFileName(session: TranscriptSession): string {
  return `transcript-${day(session.startedAtMs)}-${time(session.startedAtMs).replace(":", "")}.txt`;
}

/// The transcript as a file a person can read: one part per language, what was
/// heard and what was said in the order they happened.
export function transcriptText(session: TranscriptSession, lines: readonly TranscriptLine[]): string {
  const ordered = [...lines].sort((a, b) => a.atMs - b.atMs || a.seq - b.seq);
  // From the lines too: a phone may have added a language since `session` was read.
  const languages = [...new Set([...session.languages, ...ordered.map((line) => line.language)])];
  const models = [...new Set(ordered.map((line) => modelLabel(line.model)))];
  const out = [
    `Every Tongue transcript, ${transcriptTitle(session)}`,
    `Languages: ${languages.map(geminiTargetName).join(", ")}`,
    `Model: ${models.join(", ") || "unknown"}`,
    "",
    '"Heard" is what the translator understood the speaker to say. "Translated" is what it said to listeners.',
    "Both were written by the translator, so either can be wrong.",
  ];
  for (const language of languages) {
    const own = ordered.filter((line) => line.language === language);
    if (own.length === 0) continue;
    out.push("", geminiTargetName(language).toUpperCase(), "");
    for (const line of own) {
      out.push(`${time(line.atMs, true)}  ${line.role === "heard" ? "Heard:     " : "Translated:"} ${line.text}`);
    }
  }
  return `${out.join("\n")}\n`;
}

/// What stays of a deleted session until its 90 days are up: its id, so that a
/// window still recording it cannot bring it back, and none of its words.
interface DeletedSession {
  id: string;
  deleted: true;
  startedAtMs: number;
}
type StoredSession = TranscriptSession | DeletedSession;

/// The browser's own database, opened on first use.
export class IndexedTranscripts implements TranscriptDb {
  private db: IDBDatabase | null = null;
  private opening: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    this.opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("every-tongue-transcripts", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("sessions", { keyPath: "id" });
        request.result.createObjectStore("lines", { keyPath: "id" }).createIndex("sessionId", "sessionId");
      };
      request.onsuccess = () => {
        const db = request.result;
        // A newer build in another tab must be able to upgrade.
        db.onversionchange = () => {
          db.close();
          this.forget();
        };
        // The browser closed it: site data cleared, or a disk fault.
        db.onclose = () => this.forget();
        this.db = db;
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error("could not open the browser's storage"));
    }).catch((e: unknown) => {
      this.forget(); // the next call tries again
      throw e;
    });
    return this.opening;
  }

  private forget(): void {
    this.db = null;
    this.opening = null;
  }

  /// Runs `work` in one transaction and settles when it is on disk. On a
  /// connection that is already open the requests are issued before this
  /// returns, which is what lets a closing page get its last lines in.
  private within<T>(
    mode: IDBTransactionMode,
    work: (sessions: IDBObjectStore, lines: IDBObjectStore) => () => T,
  ): Promise<T> {
    const run = (db: IDBDatabase): Promise<T> =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(["sessions", "lines"], mode);
        const result = work(tx.objectStore("sessions"), tx.objectStore("lines"));
        tx.oncomplete = () => resolve(result());
        tx.onabort = () => reject(tx.error ?? new Error("the browser's storage refused the write"));
      });
    if (!this.db) return this.open().then(run);
    return run(this.db).catch((e: unknown) => {
      // A connection that died without saying so: once more on a new one.
      if (!(e instanceof DOMException) || e.name !== "InvalidStateError") throw e;
      this.forget();
      return this.open().then(run);
    });
  }

  write(session: TranscriptSession, added: TranscriptLine[]): Promise<boolean> {
    return this.within("readwrite", (sessions, lines) => {
      let kept = true;
      // The lines first, without waiting for the answer below: see `within`.
      for (const line of added) lines.put(line);
      const held = sessions.get(session.id) as IDBRequest<StoredSession | undefined>;
      held.onsuccess = () => {
        if (held.result && "deleted" in held.result) {
          kept = false;
          for (const line of added) lines.delete(line.id);
        } else {
          sessions.put(session);
        }
      };
      return () => kept;
    });
  }

  writeLast(session: TranscriptSession | null, added: TranscriptLine[]): void {
    try {
      // No connection yet means no time to open one.
      const tx = this.db?.transaction(["sessions", "lines"], "readwrite");
      if (!tx) return;
      if (session) tx.objectStore("sessions").put(session);
      // Not checked against a deletion, which would take an answer; the sweep
      // clears up after a session deleted at this very moment.
      for (const line of added) tx.objectStore("lines").put(line);
      tx.commit();
    } catch {
      /* the page is closing; there is nobody to tell */
    }
  }

  sessions(): Promise<TranscriptSession[]> {
    return this.within("readonly", (sessions) => {
      const all = sessions.getAll() as IDBRequest<StoredSession[]>;
      return () => all.result.filter((session): session is TranscriptSession => !("deleted" in session));
    });
  }

  lines(sessionId: string): Promise<TranscriptLine[]> {
    return this.within("readonly", (_sessions, lines) => {
      const all = lines.index("sessionId").getAll(sessionId) as IDBRequest<TranscriptLine[]>;
      return () => all.result;
    });
  }

  remove(sessionId: string): Promise<void> {
    return this.within("readwrite", (sessions, lines) => {
      const held = sessions.get(sessionId) as IDBRequest<StoredSession | undefined>;
      held.onsuccess = () => {
        const mark: DeletedSession = {
          id: sessionId,
          deleted: true,
          startedAtMs: held.result?.startedAtMs ?? Date.now(),
        };
        sessions.put(mark);
      };
      deleteLines(lines, sessionId);
      return () => undefined;
    });
  }

  sweep(beforeMs: number, keepId: string | null): Promise<void> {
    return this.within("readwrite", (sessions, lines) => {
      const all = sessions.getAll() as IDBRequest<StoredSession[]>;
      all.onsuccess = () => {
        for (const session of all.result) {
          if (session.id === keepId) continue;
          const old = session.startedAtMs < beforeMs;
          if (old) sessions.delete(session.id);
          // A deleted session's too: a window closing as it was deleted may
          // have left a last line behind.
          if (old || "deleted" in session) deleteLines(lines, session.id);
        }
      };
      return () => undefined;
    });
  }
}

function deleteLines(lines: IDBObjectStore, sessionId: string): void {
  const cursor = lines.index("sessionId").openCursor(sessionId);
  cursor.onsuccess = () => {
    cursor.result?.delete();
    cursor.result?.continue();
  };
}
