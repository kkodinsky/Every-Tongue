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
///   on (localStorage has no transaction). And a key is never rewritten:
///   every save goes to a NEW key (the page's id plus a generation), and the
///   page then removes its previous one. So a stored key's content never
///   changes, which is what makes taking a queue over safe — a page takes a
///   queue another has LEFT (released as it closed, or unwritten for
///   STALE_MS) by copying it into its own key and removing exactly the key it
///   read. If the owner was alive after all and wrote meanwhile, that write
///   is under a different key, untouched. The worst any interleaving can do
///   is have two pages send the same line.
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
/// How long another page's queue goes unwritten before it is taken to be
/// abandoned (a tab that crashed, or closed without saying so). A page with
/// lines waiting re-stamps its queue on every attempt to send, and attempts
/// are at most MAX_BACKOFF_MS apart; this is three of those, so a background
/// tab whose timers the browser has slowed is still not mistaken for gone.
/// A page that closes normally releases its queue and is not waited for.
export const STALE_MS = 15 * 60_000;
/// How often a page holding lines it has nobody to send to (their
/// organization is not the one signed in) re-stamps its queue.
const HEARTBEAT_MS = 5 * 60_000;

type Dropped = { count: number; churchId: string; sinceMs: number };
interface StoredQueue {
  /// When its page last wrote it; 0 once that page has released it.
  savedAtMs: number;
  held: HeldEvent[];
  /// Lines let go for room, counted per organization.
  dropped: Dropped[];
}

function isDropped(value: unknown): value is Dropped {
  const d = value as Partial<Dropped> | null;
  return !!d && typeof d.count === "number" && typeof d.churchId === "string" && typeof d.sinceMs === "number";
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

function parseQueue(raw: string | null): StoredQueue | null {
  try {
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { savedAtMs?: unknown; held?: unknown; dropped?: unknown };
    return {
      savedAtMs: typeof parsed.savedAtMs === "number" ? parsed.savedAtMs : 0,
      held: Array.isArray(parsed.held) ? parsed.held.filter(isHeldEvent) : [],
      dropped: Array.isArray(parsed.dropped) ? parsed.dropped.filter(isDropped) : [],
    };
  } catch {
    return null;
  }
}

function readQueue(storage: KeyValueStorage, key: string): StoredQueue | null {
  try {
    return parseQueue(storage.getItem(key));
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
  /// Lines let go because the queue was full, per organization, and when the
  /// first one went. Said as a line of its own once that organization's
  /// queue next reaches the server, so the stored log never looks complete
  /// when it is not.
  private dropped: Dropped[] = [];
  /// Every line id this page has held, its own or taken over. A queue taken
  /// over stays in storage if this page could not write its own copy (a full
  /// disk); without this, each pass would take the same lines again and send
  /// them again, for as long as the sends kept succeeding.
  private readonly seen = new Set<string>();
  /// This page's keys all start with this. Nothing else writes under it.
  private readonly ownPrefix: string;
  /// The key holding this page's queue now, or null when it holds nothing.
  /// Replaced, never rewritten: see the file header.
  private currentKey: string | null = null;
  private generation = 0;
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
    this.ownPrefix = `${OUTBOX_PREFIX}${this.newId()}.`;
    // What the last page left when it closed (release) is this one's at once;
    // anything fresher belongs to a page that may still be open, and is
    // looked at again once it would be stale.
    if (this.adopt()) this.schedule(STALE_MS + 1000);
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
      const id = this.newId();
      this.seen.add(id);
      this.held.push({
        id,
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

  /// This page is going away (pagehide): mark its queue as nobody's, so the
  /// page that opens next — the reload — takes it at once instead of waiting
  /// for it to go stale. A page that turns out not to have gone (restored
  /// from the back-forward cache) re-stamps the key at its next write; if
  /// another page took the lines meanwhile, both send them and they store
  /// once.
  release(): void {
    this.save(0);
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
      // A tab that closed with lines unsent left them under its own key, and
      // no page is coming back for them. Once per attempt, not per batch.
      const othersWaiting = this.adopt();
      // One batch after another, until the queue has nothing for this
      // organization or an attempt fails.
      for (;;) {
        const churchId = this.deps.churchId();
        if (churchId === null) break;
        this.noteDropped(churchId);
        const batch = this.held.filter((e) => e.churchId === churchId).slice(0, BATCH_SIZE);
        if (batch.length === 0) break;
        let result: UploadResult;
        try {
          result = await this.deps.upload(churchId, batch);
        } catch {
          result = "retry";
        }
        if (result === "retry") {
          this.failures += 1;
          // Still here, still trying: say so in storage, so the wait before
          // the next attempt is not read by another page as abandonment.
          this.save();
          this.schedule(Math.min(FLUSH_DELAY_MS * 2 ** this.failures, MAX_BACKOFF_MS));
          return;
        }
        this.failures = 0;
        // By id, not by position: lines were added while the batch was away.
        const sent = new Set(batch.map((e) => e.id));
        this.held = this.held.filter((e) => !sent.has(e.id));
        this.save();
      }
      // Come back without being asked: for another page's queue once it
      // would be stale (nothing else will wake this page for it), and to
      // re-stamp this page's own while it still holds lines it cannot send.
      if (othersWaiting) this.schedule(STALE_MS + 1000);
      else if (this.held.length > 0) {
        this.save();
        this.schedule(HEARTBEAT_MS);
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

  private noteGone(churchId: string, count: number, sinceMs: number): void {
    const known = this.dropped.find((d) => d.churchId === churchId);
    if (known) {
      known.count += count;
      known.sinceMs = Math.min(known.sinceMs, sinceMs);
    } else this.dropped.push({ churchId, count, sinceMs });
  }

  private trim(): void {
    const over = this.held.length - MAX_HELD;
    if (over <= 0) return;
    for (const e of this.held.splice(0, over)) this.noteGone(e.churchId, 1, e.atMs);
  }

  /// Turn the count of lines let go into a line of its own, at the head of
  /// the queue, once the organization it belongs to is the one sending.
  private noteDropped(churchId: string): void {
    const dropped = this.dropped.find((d) => d.churchId === churchId);
    if (!dropped) return;
    this.dropped = this.dropped.filter((d) => d !== dropped);
    const id = this.newId();
    this.seen.add(id);
    this.held.unshift({
      id,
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

  /// Take over the queues other pages have left: released, or unwritten for
  /// STALE_MS. Returns whether a queue was passed over as still in use, so
  /// the caller can come back for it.
  ///
  /// Copy, save, then remove — and the remove happens only after THIS pass's
  /// save succeeded, whether or not the pass gained anything: a queue this
  /// page read earlier but could not copy to disk (storage was full) is
  /// already in memory, and must not lose its only durable copy because a
  /// later pass found nothing new in it.
  private adopt(): boolean {
    let othersWaiting = false;
    try {
      const taken: string[] = [];
      let readable = false;
      for (const key of outboxKeys(this.deps.storage)) {
        if (key.startsWith(this.ownPrefix)) continue;
        const queue = readQueue(this.deps.storage, key);
        if (queue === null) {
          taken.push(key); // unreadable: nothing in it can ever be sent
          continue;
        }
        if (queue.savedAtMs !== 0 && this.now() - queue.savedAtMs <= STALE_MS) {
          if (queue.held.length > 0 || queue.dropped.length > 0) othersWaiting = true;
          continue;
        }
        readable = true;
        for (const e of queue.held) {
          if (this.seen.has(e.id)) continue;
          this.seen.add(e.id);
          this.held.push(e);
        }
        for (const d of queue.dropped) {
          // Counted once: a queue this page could not remove is read again.
          const mark = `dropped:${key}:${d.churchId}`;
          if (this.seen.has(mark)) continue;
          this.seen.add(mark);
          this.noteGone(d.churchId, d.count, d.sinceMs);
        }
        taken.push(key);
      }
      if (taken.length === 0) return othersWaiting;
      if (readable) {
        this.held.sort((a, b) => a.atMs - b.atMs || a.seq - b.seq);
        this.trim();
        if (!this.save()) return othersWaiting; // could not write ours: leave theirs where it is
      }
      // Safe whatever the owner is doing: a key's content never changes, so
      // this removes exactly what was copied. Anything the owner wrote since
      // is under another key.
      for (const key of taken) this.deps.storage.removeItem(key);
    } catch {
      /* storage is unavailable; whatever is there stays for a page that can read it */
    }
    return othersWaiting;
  }

  /// Write this page's queue to a new key stamped `at`, then remove the key
  /// it replaces. False when storage refused — the previous key, if any, is
  /// then left as the best durable copy there is.
  private save(at: number = this.now()): boolean {
    try {
      const previous = this.currentKey;
      if (this.held.length === 0 && this.dropped.length === 0) {
        if (previous !== null) this.deps.storage.removeItem(previous);
        this.currentKey = null;
        return true;
      }
      const queue: StoredQueue = { savedAtMs: at, held: this.held, dropped: this.dropped };
      const next = `${this.ownPrefix}${++this.generation}`;
      this.deps.storage.setItem(next, JSON.stringify(queue));
      this.currentKey = next;
      if (previous !== null) this.deps.storage.removeItem(previous);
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
