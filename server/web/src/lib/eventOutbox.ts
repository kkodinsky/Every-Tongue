/// The event log's way off the laptop.
///
/// The log on the Live screen is the last 50 lines in one browser's memory,
/// and a reload empties it. After the service on 2026-11-22 a language stalled
/// and, by the time anyone asked what the log had said, there was no log. This
/// holds every line until the organization's account has it
/// (supabase/migrations/20261122180000_console_events.sql), so a past service
/// can be read back.
///
/// Three promises, in order of importance:
///
/// - **It never touches the service.** add() is synchronous and cannot throw;
///   the upload happens on a timer, off to the side, and a failure is just a
///   later attempt.
/// - **A line survives a reload and a dead network.** The queue is mirrored to
///   localStorage on every change, and sent when the console is next open,
///   signed in and connected. Each line carries an id minted here, and the
///   server ignores an id it already holds, so sending twice stores once.
/// - **Tabs do not share a queue.** Each page writes only its own storage
///   key, so there is no read-then-write on shared data for two tabs to race
///   on (localStorage has no transaction). A page takes over the queues other
///   pages left behind — all of them when it opens, and stale ones before
///   each send — copying a queue into its own key before removing the other.
///   The worst a race can do is have two pages send the same line.
/// - **It is bounded.** A laptop offline for a month keeps the newest
///   MAX_HELD lines and says how many it let go.
///
/// Pure of the DOM and of Supabase: the store hands it a clock, a storage and
/// an `upload`, which is what makes the retry rules testable.

import type { KeyValueStorage } from "./settings";

export type EventKind = "state" | "error" | "device";

/// One line as it is held and sent. `churchId` is fixed when the line is
/// written, not when it is sent: a laptop that two organizations share must
/// never deliver one's service to the other.
export interface HeldEvent {
  id: string;
  churchId: string;
  sessionId: string | null;
  atMs: number;
  seq: number;
  kind: EventKind;
  message: string;
}

/// What became of a batch:
/// - `stored`: the server has it; forget it.
/// - `retry`: nothing is known (offline, timed out, signed out, a database
///   without the table yet); keep it and ask again later.
/// - `drop`: the server refused it and always will (the day's limit, a line it
///   cannot parse); keeping it would block every line behind it.
export type UploadResult = "stored" | "retry" | "drop";

export interface EventOutboxDeps {
  storage: KeyValueStorage;
  /// The organization signed in right now, or null. Lines are only ever sent
  /// to the organization they were written under.
  churchId: () => string | null;
  upload: (churchId: string, batch: HeldEvent[]) => Promise<UploadResult>;
  now?: () => number;
  newId?: () => string;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/// Each page's queue is stored under this prefix plus an id of its own.
export const OUTBOX_PREFIX = "eventOutbox.v1.";
/// How long another page's queue goes unwritten before a page that is
/// sending takes it over. A live page rewrites its key on every line and
/// every send; one that has been quiet this long has closed, or has nothing
/// to say that it would mind being said for it.
const STALE_MS = 2 * 60_000;

type Dropped = { count: number; churchId: string; sinceMs: number };
interface StoredQueue {
  savedAtMs: number;
  held: HeldEvent[];
  dropped: Dropped | null;
}

/// The storage keys under OUTBOX_PREFIX. Empty for a storage that cannot list
/// its keys (a test double): such a page still keeps and reloads nothing of
/// another's, and keeps its own in memory.
function outboxKeys(storage: KeyValueStorage): string[] {
  const keys: string[] = [];
  if (typeof storage.length !== "number" || typeof storage.key !== "function") return keys;
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (typeof key === "string" && key.startsWith(OUTBOX_PREFIX)) keys.push(key);
  }
  return keys;
}

function readQueue(storage: KeyValueStorage, key: string): StoredQueue | null {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { savedAtMs?: unknown; held?: unknown; dropped?: unknown };
    const d = parsed.dropped as Partial<Dropped> | null;
    return {
      savedAtMs: typeof parsed.savedAtMs === "number" ? parsed.savedAtMs : 0,
      held: Array.isArray(parsed.held) ? parsed.held.filter(isHeldEvent) : [],
      dropped:
        d && typeof d.count === "number" && typeof d.churchId === "string" && typeof d.sinceMs === "number"
          ? { count: d.count, churchId: d.churchId, sinceMs: d.sinceMs }
          : null,
    };
  } catch {
    return null;
  }
}

/// Every line any page has waiting in `storage`, oldest first. For tests and
/// diagnostics; the outbox itself never reads storage as one queue.
export function storedEvents(storage: KeyValueStorage): HeldEvent[] {
  const byId = new Map<string, HeldEvent>();
  for (const key of outboxKeys(storage)) {
    for (const e of readQueue(storage, key)?.held ?? []) byId.set(e.id, e);
  }
  return [...byId.values()].sort((a, b) => a.atMs - b.atMs || a.seq - b.seq);
}
/// The most lines held for sending. A service writes a few hundred.
export const MAX_HELD = 2000;
/// The server's own limit on one batch (log_console_events).
export const BATCH_SIZE = 200;
/// The server's limit on one line.
export const MAX_MESSAGE = 500;
/// How long a new line waits for company before it is sent.
const FLUSH_DELAY_MS = 10_000;
/// The longest wait between attempts while the network is away.
const MAX_BACKOFF_MS = 5 * 60_000;

/// Remove anything shaped like a credential, and cut to the server's length.
///
/// Nothing that writes a log line is handed a key or a token — the engine's
/// socket URL carries one and is never put in a message — so this should find
/// nothing. It is here because the lines now leave the laptop, and "should"
/// is not a property of error text that comes from a browser and a provider.
export function scrub(message: string): string {
  const cleaned = message
    // key=…, access_token=…, token=…, apikey=… in a URL or a sentence
    .replace(/\b(key|access_token|refresh_token|token|apikey|api_key|auth)=[^\s&"')]+/gi, "$1=[removed]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/g, "Bearer [removed]")
    // Google API keys, Google ephemeral tokens, Supabase/JWT tokens
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "[removed]")
    .replace(/\bauth_tokens\/[0-9A-Za-z_-]+/g, "auth_tokens/[removed]")
    .replace(/\beyJ[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]+/g, "[removed]")
    .replace(/\bsb_(secret|publishable)_[0-9A-Za-z_-]+/g, "[removed]");
  return cleaned.length > MAX_MESSAGE ? `${cleaned.slice(0, MAX_MESSAGE - 1)}…` : cleaned;
}

export class EventOutbox {
  private held: HeldEvent[] = [];
  /// Lines let go because the queue was full, and when the first one went.
  /// Said as a line of its own once the queue next reaches the server, so the
  /// stored log never looks complete when it is not.
  private dropped: Dropped | null = null;
  /// This page's own storage key. Nothing else writes it.
  private readonly key: string;
  private timer: unknown = null;
  private sending = false;
  private failures = 0;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly setTimer: (run: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly deps: EventOutboxDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.setTimer = deps.setTimer ?? ((run, ms) => setTimeout(run, ms));
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.key = OUTBOX_PREFIX + this.newId();
    // A page that has just opened takes everything: after a reload the old
    // page's queue is nobody's, and that is the case this exists for.
    this.adopt(() => true);
  }

  /// How many lines are waiting to be sent.
  get pending(): number {
    return this.held.length;
  }

  /// Hold a line for `churchId`. With no organization (a deployment without
  /// accounts) there is nowhere to send it, and nothing is kept.
  add(
    churchId: string | null,
    line: { atMs: number; seq: number; kind: EventKind; message: string; sessionId: string | null },
  ): void {
    if (churchId === null) return;
    try {
      const message = scrub(line.message);
      if (message.length === 0) return;
      this.held.push({
        id: this.newId(),
        churchId,
        sessionId: line.sessionId,
        atMs: line.atMs,
        seq: line.seq,
        kind: line.kind,
        message,
      });
      this.trim();
      this.save();
      this.schedule(FLUSH_DELAY_MS);
    } catch {
      /* the log on screen is unaffected; this line is simply not stored */
    }
  }

  /// Send what is held now rather than on the timer: at End Session, on
  /// sign-in, and when the console opens with lines left from last time.
  /// Resolves when this attempt is over, whatever came of it.
  async flush(): Promise<void> {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    if (this.sending) return;
    this.sending = true;
    try {
      // One batch after another, until the queue has nothing for this
      // organization or an attempt fails.
      for (;;) {
        const churchId = this.deps.churchId();
        if (churchId === null) return;
        // A tab that closed with lines unsent left them under its own key,
        // and no page is coming back for them.
        this.adopt((queue) => this.now() - queue.savedAtMs > STALE_MS);
        this.noteDropped(churchId);
        const batch = this.held.filter((e) => e.churchId === churchId).slice(0, BATCH_SIZE);
        if (batch.length === 0) return;
        let result: UploadResult;
        try {
          result = await this.deps.upload(churchId, batch);
        } catch {
          result = "retry";
        }
        if (result === "retry") {
          this.failures += 1;
          this.schedule(Math.min(FLUSH_DELAY_MS * 2 ** this.failures, MAX_BACKOFF_MS));
          return;
        }
        this.failures = 0;
        // By id, not by position: lines were added while the batch was away.
        const sent = new Set(batch.map((e) => e.id));
        this.held = this.held.filter((e) => !sent.has(e.id));
        this.save();
      }
    } finally {
      this.sending = false;
    }
  }

  private schedule(ms: number): void {
    if (this.timer !== null) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.flush();
    }, ms);
  }

  private trim(): void {
    const over = this.held.length - MAX_HELD;
    if (over <= 0) return;
    const gone = this.held.splice(0, over);
    const first = gone[0]!;
    if (this.dropped) this.dropped.count += over;
    else this.dropped = { count: over, churchId: first.churchId, sinceMs: first.atMs };
  }

  /// Turn the count of lines let go into a line of its own, at the head of
  /// the queue, once the organization it belongs to is the one sending.
  private noteDropped(churchId: string): void {
    const dropped = this.dropped;
    if (!dropped || dropped.churchId !== churchId) return;
    this.dropped = null;
    this.held.unshift({
      id: this.newId(),
      churchId,
      sessionId: null,
      atMs: dropped.sinceMs,
      seq: 0,
      kind: "error",
      message:
        `event log: ${dropped.count} earlier ${dropped.count === 1 ? "line was" : "lines were"} ` +
        "not stored — this console was offline for too long",
    });
    this.save();
  }

  /// Take over other pages' queues that `wanted` picks. The lines are in
  /// this page's own key BEFORE the other key is removed, so there is no
  /// moment at which storage does not hold them. If the other page is in fact
  /// still open it rewrites its key at its next line and both pages send —
  /// which stores once.
  private adopt(wanted: (queue: StoredQueue) => boolean): void {
    try {
      const taken: string[] = [];
      const have = new Set(this.held.map((e) => e.id));
      for (const key of outboxKeys(this.deps.storage)) {
        if (key === this.key) continue;
        const queue = readQueue(this.deps.storage, key);
        if (queue === null) {
          taken.push(key); // unreadable: nothing in it can ever be sent
          continue;
        }
        if (!wanted(queue)) continue;
        for (const e of queue.held) {
          if (have.has(e.id)) continue;
          have.add(e.id);
          this.held.push(e);
        }
        if (queue.dropped) {
          if (!this.dropped) this.dropped = queue.dropped;
          else if (this.dropped.churchId === queue.dropped.churchId) {
            this.dropped.count += queue.dropped.count;
            this.dropped.sinceMs = Math.min(this.dropped.sinceMs, queue.dropped.sinceMs);
          }
        }
        taken.push(key);
      }
      if (taken.length === 0) return;
      this.held.sort((a, b) => a.atMs - b.atMs || a.seq - b.seq);
      this.trim();
      if (!this.save()) return; // could not write ours: leave theirs where it is
      for (const key of taken) this.deps.storage.removeItem(key);
    } catch {
      /* storage is unavailable; whatever is there stays for a page that can read it */
    }
  }

  /// Write this page's queue to its own key. False when storage refused.
  private save(): boolean {
    try {
      if (this.held.length === 0 && !this.dropped) this.deps.storage.removeItem(this.key);
      else {
        const queue: StoredQueue = { savedAtMs: this.now(), held: this.held, dropped: this.dropped };
        this.deps.storage.setItem(this.key, JSON.stringify(queue));
      }
      return true;
    } catch {
      /* a full or forbidden localStorage: the queue lives in memory for this page */
      return false;
    }
  }
}


function isHeldEvent(value: unknown): value is HeldEvent {
  const e = value as Partial<HeldEvent> | null;
  return (
    !!e &&
    typeof e.id === "string" &&
    typeof e.churchId === "string" &&
    (e.sessionId === null || typeof e.sessionId === "string") &&
    typeof e.atMs === "number" &&
    typeof e.seq === "number" &&
    (e.kind === "state" || e.kind === "error" || e.kind === "device") &&
    typeof e.message === "string"
  );
}
