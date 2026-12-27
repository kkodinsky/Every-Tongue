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
}

/// Where transcripts are kept. An interface so the recorder can be tested
/// without a browser database.
export interface TranscriptDb {
  putSession(session: TranscriptSession): Promise<void>;
  /// Lines of a session that has been deleted are dropped, not resurrected.
  addLine(line: TranscriptLine): Promise<void>;
  sessions(): Promise<TranscriptSession[]>;
  lines(sessionId: string): Promise<TranscriptLine[]>;
  remove(sessionId: string): Promise<void>;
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

export class TranscriptRecorder {
  private session: TranscriptSession | null = null;
  private readonly open = new Map<string, OpenLine>();
  private seq = 0;
  private wrote = false;
  private failed = false;
  /// Writes in order, so ending a session cannot overtake its last lines.
  private queue: Promise<void> = Promise.resolve();
  /// Said once per session: the first write that failed.
  onProblem: ((message: string) => void) | null = null;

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

  begin(id: string, churchId: string | null, languages: string[], consentId: string | null = null): void {
    void this.end();
    this.wrote = false;
    this.failed = false;
    this.session = { id, churchId, startedAtMs: this.now(), endedAtMs: null, languages: [...new Set(languages)], consentId };
    this.save(this.session);
  }

  /// Sharing was switched off while this session runs: keep saving it here,
  /// share none of it.
  withdraw(): void {
    if (!this.session || this.session.consentId === null) return;
    this.session.consentId = null;
    this.save(this.session);
  }

  note(language: string, role: TranscriptRole, text: string, model: string): void {
    const session = this.session;
    if (!session || text.length === 0) return;
    if (!session.languages.includes(language)) {
      // A language a phone asked for mid-service.
      session.languages.push(language);
      this.save(session);
    }
    const key = `${role}:${language}`;
    const atMs = this.now();
    let open = this.open.get(key);
    if (open && (atMs - open.lastAtMs > LINE_GAP_MS || open.line.model !== model)) {
      this.close(key);
      open = undefined;
    }
    if (!open) {
      if (text.trim().length === 0) return;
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

  /// Write what is held without ending the session (the page may be going).
  flush(): Promise<void> {
    for (const key of [...this.open.keys()]) this.close(key);
    return this.queue;
  }

  /// End the session. One in which nobody spoke leaves nothing behind.
  end(): Promise<void> {
    const session = this.session;
    if (!session) return this.queue;
    void this.flush();
    this.session = null;
    if (this.wrote) this.save({ ...session, endedAtMs: this.now() });
    else this.run(() => this.db.remove(session.id));
    return this.queue;
  }

  private save(session: TranscriptSession): void {
    const copy = { ...session, languages: [...session.languages] };
    this.run(() => this.db.putSession(copy));
  }

  private close(key: string): void {
    const open = this.open.get(key);
    if (!open) return;
    this.open.delete(key);
    const line = { ...open.line, text: open.line.text.trim() };
    if (line.text.length === 0) return;
    this.wrote = true;
    this.run(() => this.db.addLine(line));
  }

  private run(write: () => Promise<void>): void {
    this.queue = this.queue.then(write).catch((e: unknown) => {
      if (this.failed) return;
      this.failed = true;
      this.onProblem?.(`transcript not fully saved on this laptop: ${e instanceof Error ? e.message : String(e)}`);
    });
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
  const kept: TranscriptSession[] = [];
  for (const session of await db.sessions()) {
    if (session.id !== recordingId && nowMs - session.startedAtMs > TRANSCRIPT_DAYS * DAY_MS) {
      await db.remove(session.id);
    } else if (session.churchId === churchId) {
      kept.push(session);
    }
  }
  return kept.sort((a, b) => b.startedAtMs - a.startedAtMs);
}

/// What became of a batch: `off` when its consent is no longer in force,
/// `later` for anything that may go better another time.
export type ShareResult = "stored" | "off" | "later";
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
): Promise<number> {
  let sent = 0;
  for (const session of await savedTranscripts(db, deps.churchId, deps.nowMs, deps.recordingId)) {
    if (session.consentId !== deps.consentId || session.sharedAtMs !== undefined) continue;
    if (session.id === deps.recordingId) continue;
    if (session.endedAtMs === null && deps.nowMs - session.startedAtMs < ABANDONED_MS) continue;
    const lines = await db.lines(session.id);
    for (let from = 0; from < lines.length; from += SHARE_BATCH) {
      if (deps.busy()) return sent;
      if ((await upload(session, lines.slice(from, from + SHARE_BATCH))) !== "stored") return sent;
    }
    await db.putSession({ ...session, sharedAtMs: deps.nowMs });
    sent += 1;
  }
  return sent;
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

/// The browser's own database, opened on first use.
export class IndexedTranscripts implements TranscriptDb {
  private opening: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    this.opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("every-tongue-transcripts", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("sessions", { keyPath: "id" });
        request.result.createObjectStore("lines", { keyPath: "id" }).createIndex("sessionId", "sessionId");
      };
      request.onsuccess = () => {
        // A newer build in another tab must be able to upgrade.
        request.result.onversionchange = () => {
          request.result.close();
          this.opening = null;
        };
        resolve(request.result);
      };
      request.onerror = () => reject(request.error ?? new Error("could not open the browser's storage"));
    }).catch((e: unknown) => {
      this.opening = null; // the next write tries again
      throw e;
    });
    return this.opening;
  }

  /// Runs `work` in one transaction and settles when it is on disk.
  private async within<T>(
    mode: IDBTransactionMode,
    work: (sessions: IDBObjectStore, lines: IDBObjectStore) => IDBRequest<T> | null,
  ): Promise<T | undefined> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["sessions", "lines"], mode);
      const request = work(tx.objectStore("sessions"), tx.objectStore("lines"));
      tx.oncomplete = () => resolve(request?.result);
      tx.onabort = () => reject(tx.error ?? new Error("the browser's storage refused the write"));
    });
  }

  async putSession(session: TranscriptSession): Promise<void> {
    await this.within("readwrite", (sessions) => {
      sessions.put(session);
      return null;
    });
  }

  async addLine(line: TranscriptLine): Promise<void> {
    await this.within("readwrite", (sessions, lines) => {
      const held = sessions.getKey(line.sessionId);
      held.onsuccess = () => {
        if (held.result !== undefined) lines.put(line);
      };
      return null;
    });
  }

  async sessions(): Promise<TranscriptSession[]> {
    return (await this.within<TranscriptSession[]>("readonly", (sessions) => sessions.getAll())) ?? [];
  }

  async lines(sessionId: string): Promise<TranscriptLine[]> {
    return (
      (await this.within<TranscriptLine[]>("readonly", (_sessions, lines) =>
        lines.index("sessionId").getAll(sessionId),
      )) ?? []
    );
  }

  async remove(sessionId: string): Promise<void> {
    await this.within("readwrite", (sessions, lines) => {
      sessions.delete(sessionId);
      const cursor = lines.index("sessionId").openCursor(sessionId);
      cursor.onsuccess = () => {
        cursor.result?.delete();
        cursor.result?.continue();
      };
      return null;
    });
  }
}
