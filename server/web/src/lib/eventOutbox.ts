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
/// - **Tabs do not share a queue, and a stored line is never rewritten.**
///   Each line is one storage key of its own, under its page's id, written
///   once and removed once. Nothing reads-then-writes shared data, so there
///   is nothing for two tabs to race on (localStorage has no transaction),
///   and saving a line costs the space of that line, not of the whole queue
///   again. A page takes over lines another has LEFT (released as it closed,
///   or untouched for STALE_MS) one at a time: write its own copy, then
///   remove exactly the key it read. If the owner was alive after all, what
///   it wrote meanwhile is under other keys, untouched. The worst any
///   interleaving can do is have two pages send the same line.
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

/// Everything the outbox stores is under this prefix, then the page's id:
/// `<prefix><page>.e.<n>` is one line, `<prefix><page>.meta` is the page's
/// stamp (when it last showed it was alive) and its counts of lines let go.
export const OUTBOX_PREFIX = "eventOutbox.v1.";
/// How long another page's lines go untouched before they are taken to be
/// abandoned (a tab that crashed, or closed without saying so). A page with
/// lines waiting re-stamps on every attempt to send, and attempts are at most
/// MAX_BACKOFF_MS apart; this is three of those, so a background tab whose
/// timers the browser has slowed is still not mistaken for gone. A page that
/// closes normally releases its lines and is not waited for.
export const STALE_MS = 15 * 60_000;
/// How often a page holding lines it has nobody to send to (their
/// organization is not the one signed in) re-stamps.
const HEARTBEAT_MS = 5 * 60_000;

type Dropped = { count: number; churchId: string; sinceMs: number };
/// A stored line: the line, and when its page wrote it (the page's stamp of
/// last resort, for a page whose meta key is missing).
interface StoredLine {
  w: number;
  e: HeldEvent;
}
interface StoredMeta {
  /// When its page last showed it was alive; 0 once the page has released.
  savedAtMs: number;
  /// Lines let go for room, counted per organization.
  dropped: Dropped[];
}

function isDropped(value: unknown): value is Dropped {
  const d = value as Partial<Dropped> | null;
  return !!d && typeof d.count === "number" && typeof d.churchId === "string" && typeof d.sinceMs === "number";
}

/// The storage keys under OUTBOX_PREFIX. Empty for a storage that cannot list
/// its keys (a test double): such a page keeps its own lines and finds nobody
/// else's.
function outboxKeys(storage: KeyValueStorage): string[] {
  const keys: string[] = [];
  if (typeof storage.length !== "number" || typeof storage.key !== "function") return keys;
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (typeof key === "string" && key.startsWith(OUTBOX_PREFIX)) keys.push(key);
  }
  return keys;
}

function parseLine(raw: string | null): StoredLine | null {
  try {
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { w?: unknown; e?: unknown };
    if (!isHeldEvent(parsed.e)) return null;
    return { w: typeof parsed.w === "number" ? parsed.w : 0, e: parsed.e };
  } catch {
    return null;
  }
}

function parseMeta(raw: string | null): StoredMeta | null {
  try {
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { savedAtMs?: unknown; dropped?: unknown };
    if (typeof parsed.savedAtMs !== "number") return null;
    return {
      savedAtMs: parsed.savedAtMs,
      dropped: Array.isArray(parsed.dropped) ? parsed.dropped.filter(isDropped) : [],
    };
  } catch {
    return null;
  }
}

/// Splits a key into its page and what it is, or null for one that is not
/// the outbox's shape.
function keyParts(key: string): { page: string; kind: "line" | "meta" } | null {
  const rest = key.slice(OUTBOX_PREFIX.length);
  const dot = rest.indexOf(".");
  if (dot <= 0) return null;
  const tail = rest.slice(dot + 1);
  if (tail === "meta") return { page: rest.slice(0, dot), kind: "meta" };
  if (tail.startsWith("e.")) return { page: rest.slice(0, dot), kind: "line" };
  return null;
}

/// Every line any page has waiting in `storage`, oldest first. For tests and
/// diagnostics; the outbox itself never reads storage as one queue.
export function storedEvents(storage: KeyValueStorage): HeldEvent[] {
  const byId = new Map<string, HeldEvent>();
  for (const key of outboxKeys(storage)) {
    if (keyParts(key)?.kind !== "line") continue;
    const line = parseLine(storage.getItem(key));
    if (line) byId.set(line.e.id, line.e);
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
  /// Every line id this page has held, its own or taken over. A line taken
  /// over stays in storage if this page could not write its own copy (a full
  /// disk); without this, each pass would take it again and send it again.
  private readonly seen = new Set<string>();
  /// Which storage key holds each line this page has on disk. A line that
  /// could not be written (a full disk) is held in memory and absent here.
  private readonly keyOf = new Map<string, string>();
  private readonly page: string;
  private lineCount = 0;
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
    // No dots: a key is split at its first one (keyParts).
    this.page = this.newId().replace(/\./g, "-");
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
      const event: HeldEvent = {
        id: this.newId(),
        churchId,
        sessionId: line.sessionId,
        atMs: line.atMs,
        seq: line.seq,
        kind: line.kind,
        message,
      };
      this.seen.add(event.id);
      this.held.push(event);
      // Room first: on a full disk, letting the oldest line go is what makes
      // space for this one.
      this.trim();
      this.persistUnsaved();
      this.stamp();
      this.schedule(FLUSH_DELAY_MS);
    } catch {
      /* the log on screen is unaffected; this line is simply not stored */
    }
  }

  /// This page is going away (pagehide): mark its lines as nobody's, so the
  /// page that opens next — the reload — takes them at once instead of
  /// waiting for them to go stale. A page that turns out not to have gone
  /// (restored from the back-forward cache) re-stamps at its next write; if
  /// another page took the lines meanwhile, both send them and they store
  /// once.
  release(): void {
    this.persistUnsaved();
    this.stamp(0);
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
      // A tab that closed with lines unsent left them under its own keys, and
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
          this.persistUnsaved();
          this.stamp();
          this.schedule(Math.min(FLUSH_DELAY_MS * 2 ** this.failures, MAX_BACKOFF_MS));
          return;
        }
        this.failures = 0;
        // By id, not by position: lines were added while the batch was away.
        const sent = new Set(batch.map((e) => e.id));
        this.held = this.held.filter((e) => !sent.has(e.id));
        this.forget(sent);
        // Sending freed room on disk; lines that had none may have it now.
        this.persistUnsaved();
        this.stamp();
      }
      // Come back without being asked: for another page's lines once they
      // would be stale (nothing else will wake this page for them), and to
      // re-stamp this page's own while it still holds lines it cannot send.
      if (othersWaiting) this.schedule(STALE_MS + 1000);
      else if (this.held.length > 0) {
        this.persistUnsaved();
        this.stamp();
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
    const gone = this.held.splice(0, over);
    for (const e of gone) this.noteGone(e.churchId, 1, e.atMs);
    this.forget(gone.map((e) => e.id));
  }

  /// Turn the count of lines let go into a line of its own, at the head of
  /// the queue, once the organization it belongs to is the one sending.
  private noteDropped(churchId: string): void {
    const dropped = this.dropped.find((d) => d.churchId === churchId);
    if (!dropped) return;
    this.dropped = this.dropped.filter((d) => d !== dropped);
    const event: HeldEvent = {
      id: this.newId(),
      churchId,
      sessionId: null,
      atMs: dropped.sinceMs,
      seq: 0,
      kind: "error",
      message:
        `event log: ${dropped.count} earlier ${dropped.count === 1 ? "line was" : "lines were"} ` +
        "not stored — this console was offline for too long",
    };
    this.seen.add(event.id);
    this.held.unshift(event);
    this.persist(event);
    this.stamp();
  }

  /// Take over the lines other pages have left: released, or untouched for
  /// STALE_MS. Returns whether a page was passed over as still in use, so the
  /// caller can come back for it.
  ///
  /// One line at a time: write this page's own copy, then remove the key
  /// that was read. A line whose copy could not be written (a full disk)
  /// keeps its key, because that key is then its only durable copy; a line
  /// this page has already sent has its key removed without one.
  private adopt(): boolean {
    let othersWaiting = false;
    try {
      const storage = this.deps.storage;
      const pages = new Map<
        string,
        { metaKey: string | null; metaRaw: string | null; meta: StoredMeta | null; lines: { key: string; line: StoredLine }[] }
      >();
      const junk: string[] = [];
      for (const key of outboxKeys(storage)) {
        const parts = keyParts(key);
        if (parts === null) {
          junk.push(key);
          continue;
        }
        if (parts.page === this.page) continue;
        let entry = pages.get(parts.page);
        if (!entry) pages.set(parts.page, (entry = { metaKey: null, metaRaw: null, meta: null, lines: [] }));
        const raw = storage.getItem(key);
        if (parts.kind === "meta") {
          entry.metaKey = key;
          entry.metaRaw = raw;
          entry.meta = parseMeta(raw);
        } else {
          const line = parseLine(raw);
          if (line) entry.lines.push({ key, line });
          else junk.push(key); // unreadable: nothing in it can ever be sent
        }
      }
      for (const key of junk) storage.removeItem(key);

      const heldIds = new Set(this.held.map((e) => e.id));
      let gained = false;
      for (const entry of pages.values()) {
        // The page's stamp; without one, its newest line stands in for it.
        const stampMs = entry.meta ? entry.meta.savedAtMs : Math.max(0, ...entry.lines.map((l) => l.line.w));
        const released = entry.meta !== null && entry.meta.savedAtMs === 0;
        if (!released && this.now() - stampMs <= STALE_MS) {
          if (entry.lines.length > 0 || (entry.meta?.dropped.length ?? 0) > 0) othersWaiting = true;
          continue;
        }
        let left = 0;
        for (const { key, line } of entry.lines) {
          const e = line.e;
          if (!this.seen.has(e.id)) {
            this.seen.add(e.id);
            this.held.push(e);
            heldIds.add(e.id);
            gained = true;
          }
          // Removed when this page no longer needs it (already sent), or has
          // its own copy on disk — made now if it was not before. "Has" is
          // read from the disk, not remembered: a page restored from the
          // back-forward cache remembers keys that another page took and
          // removed while it was away, and trusting that memory here would
          // remove the line's last copy.
          if (!heldIds.has(e.id) || this.onDisk(e.id) || this.persist(e)) storage.removeItem(key);
          else left += 1;
        }
        if (entry.metaKey !== null) {
          let counted = true;
          if (entry.meta && entry.meta.dropped.length > 0) {
            // Counted once: a meta this page could not remove is read again.
            const mark = `dropped:${entry.metaKey}:${entry.metaRaw}`;
            if (!this.seen.has(mark)) {
              this.seen.add(mark);
              for (const d of entry.meta.dropped) this.noteGone(d.churchId, d.count, d.sinceMs);
            }
            counted = this.stamp();
          }
          // Kept while any of its lines are still there (it is what says the
          // page released them), or while its counts are not safely ours.
          if (left === 0 && counted) storage.removeItem(entry.metaKey);
        }
      }
      if (gained) {
        this.held.sort((a, b) => a.atMs - b.atMs || a.seq - b.seq);
        this.trim();
        this.stamp();
      }
    } catch {
      /* storage is unavailable; whatever is there stays for a page that can read it */
    }
    return othersWaiting;
  }

  /// Write one line under a key of its own. Written once, never again. False
  /// when storage refused: the line is then in memory only.
  private persist(event: HeldEvent): boolean {
    try {
      const key = `${OUTBOX_PREFIX}${this.page}.e.${++this.lineCount}`;
      const stored: StoredLine = { w: this.now(), e: event };
      this.deps.storage.setItem(key, JSON.stringify(stored));
      this.keyOf.set(event.id, key);
      return true;
    } catch {
      return false;
    }
  }

  /// Whether this page's own copy of a line is really in storage.
  private onDisk(id: string): boolean {
    const key = this.keyOf.get(id);
    if (key === undefined) return false;
    try {
      if (this.deps.storage.getItem(key) !== null) return true;
    } catch {
      return false;
    }
    this.keyOf.delete(id);
    return false;
  }

  /// Try again for every held line that has no copy on disk: written while
  /// storage was full, and worth another attempt whenever room may have
  /// appeared (a line let go, a batch sent, another tab clearing its own).
  /// Stops at the first refusal — the disk is still full.
  private persistUnsaved(): void {
    if (this.keyOf.size >= this.held.length) return;
    for (const event of this.held) {
      if (this.keyOf.has(event.id)) continue;
      if (!this.persist(event)) return;
    }
  }

  /// Remove the stored copies of lines this page is finished with.
  private forget(ids: Iterable<string>): void {
    for (const id of ids) {
      const key = this.keyOf.get(id);
      if (key === undefined) continue;
      this.keyOf.delete(id);
      try {
        this.deps.storage.removeItem(key);
      } catch {
        /* left behind; a later page will send it again and it stores once */
      }
    }
  }

  /// Say this page was alive at `at`, and record its counts of lines let go;
  /// with nothing held and nothing counted, say nothing at all. This small
  /// key is the only one ever rewritten, and losing it loses no line: a page
  /// without one is judged by its newest line instead. False when storage
  /// refused.
  private stamp(at: number = this.now()): boolean {
    const key = `${OUTBOX_PREFIX}${this.page}.meta`;
    try {
      if (this.held.length === 0 && this.dropped.length === 0) this.deps.storage.removeItem(key);
      else {
        const meta: StoredMeta = { savedAtMs: at, dropped: this.dropped };
        this.deps.storage.setItem(key, JSON.stringify(meta));
      }
      return true;
    } catch {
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
