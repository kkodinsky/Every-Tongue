import { describe, expect, it } from "vitest";
import {
  BATCH_SIZE,
  EventOutbox,
  MAX_HELD,
  MAX_MESSAGE,
  OUTBOX_PREFIX,
  STALE_MS,
  storedEvents,
  scrub,
  type HeldEvent,
  type UploadResult,
} from "./eventOutbox";

class MemoryStorage {
  readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  get length(): number {
    return this.map.size;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
}

let rigs = 0;
function rig(options: { storage?: MemoryStorage; church?: string | null } = {}) {
  const storage = options.storage ?? new MemoryStorage();
  // Every page mints its own ids, as crypto.randomUUID does.
  const page = `p${rigs++}`;
  const state = {
    nowMs: 1_000_000,
    church: options.church === undefined ? "church-a" : options.church,
    answers: [] as UploadResult[],
    uploads: [] as { churchId: string; batch: HeldEvent[] }[],
    timers: [] as { run: () => void; ms: number }[],
    ids: 0,
  };
  const outbox = new EventOutbox({
    storage,
    churchId: () => state.church,
    upload: async (churchId, batch) => {
      state.uploads.push({ churchId, batch });
      const answer = state.answers.shift() ?? "stored";
      if ((answer as string) === "throw") throw new Error("network");
      return answer;
    },
    newId: () => `${page}-${state.ids++}`,
    now: () => state.nowMs,
    setTimer: (run, ms) => {
      const timer = { run, ms };
      state.timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      state.timers = state.timers.filter((t) => t !== handle);
    },
  });
  const line = (n: number, sessionId: string | null = "s1") => ({
    atMs: 1000 + n,
    seq: n,
    kind: "state" as const,
    message: `line ${n}`,
    sessionId,
  });
  return { outbox, storage, state, line };
}

/// Run the outbox's own "write the backlog a slice at a time" timers until it
/// stops booking them. Returns how many slices ran.
function runDrain(state: { timers: { run: () => void; ms: number }[] }): number {
  let slices = 0;
  for (;;) {
    const index = state.timers.findIndex((t) => t.ms === 250);
    if (index < 0) return slices;
    const [timer] = state.timers.splice(index, 1);
    timer!.run();
    slices += 1;
    if (slices > 1000) throw new Error("the drain never stops");
  }
}

describe("EventOutbox", () => {
  it("holds a line, mirrors it to storage and sends it on the timer", async () => {
    const { outbox, storage, state, line } = rig();
    outbox.add("church-a", line(1));
    expect(outbox.pending).toBe(1);
    expect(storedEvents(storage)).toHaveLength(1);
    expect(state.timers).toHaveLength(1);
    expect(state.timers[0]!.ms).toBe(10_000);

    state.timers.shift()!.run();
    await Promise.resolve();
    await outbox.flush();
    expect(state.uploads).toHaveLength(1);
    expect(state.uploads[0]!.batch[0]).toMatchObject({ churchId: "church-a", sessionId: "s1", seq: 1, message: "line 1" });
    expect(outbox.pending).toBe(0);
    expect(storage.map.size).toBe(0);
  });

  it("batches lines that arrive together into one send", async () => {
    const { outbox, state, line } = rig();
    for (let n = 0; n < 5; n++) outbox.add("church-a", line(n));
    expect(state.timers).toHaveLength(1);
    await outbox.flush();
    expect(state.uploads).toHaveLength(1);
    expect(state.uploads[0]!.batch).toHaveLength(5);
  });

  it("keeps nothing when there is no organization to send to", () => {
    const { outbox, storage, state, line } = rig();
    outbox.add(null, line(1));
    expect(outbox.pending).toBe(0);
    expect(storage.map.size).toBe(0);
    expect(state.timers).toHaveLength(0);
  });

  it("keeps the lines and backs off when a send fails, then delivers them", async () => {
    const { outbox, state, line } = rig();
    outbox.add("church-a", line(1));
    state.answers.push("retry", "throw" as UploadResult, "stored");
    await outbox.flush();
    expect(outbox.pending).toBe(1);
    expect(state.timers.at(-1)!.ms).toBe(20_000);
    await outbox.flush();
    expect(outbox.pending).toBe(1);
    expect(state.timers.at(-1)!.ms).toBe(40_000);
    await outbox.flush();
    expect(outbox.pending).toBe(0);
    // The same id every time: the server stores a line once however often it
    // is sent.
    expect(new Set(state.uploads.map((u) => u.batch[0]!.id)).size).toBe(1);
  });

  it("never waits longer than five minutes between attempts", async () => {
    const { outbox, state, line } = rig();
    outbox.add("church-a", line(1));
    for (let n = 0; n < 12; n++) {
      state.answers.push("retry");
      await outbox.flush();
    }
    expect(state.timers.at(-1)!.ms).toBe(5 * 60_000);
  });

  it("drops a batch the server will always refuse, so the lines behind it still go", async () => {
    const { outbox, state, line } = rig();
    for (let n = 0; n < BATCH_SIZE + 3; n++) outbox.add("church-a", line(n));
    state.answers.push("drop", "stored");
    await outbox.flush();
    expect(state.uploads.map((u) => u.batch.length)).toEqual([BATCH_SIZE, 3]);
    expect(outbox.pending).toBe(0);
  });

  it("survives a reload: a new outbox on the same storage sends what the old one held", async () => {
    const storage = new MemoryStorage();
    const first = rig({ storage });
    first.state.answers.push("retry");
    first.outbox.add("church-a", first.line(1));
    await first.outbox.flush();
    first.outbox.release(); // pagehide

    const second = rig({ storage });
    expect(second.outbox.pending).toBe(1);
    await second.outbox.flush();
    expect(second.state.uploads[0]!.batch[0]!.message).toBe("line 1");
    expect(storage.map.size).toBe(0);
  });

  /// THE ONE THAT MATTERS. Console tabs on one laptop used to share one
  /// storage key, each writing its whole queue over it: tab B's write erased
  /// A's unsent line, and A's next successful send removed the key with B's
  /// line in it. localStorage has no transaction to make a shared key safe,
  /// so each page now writes only a key of its own.
  it("two tabs never write each other's storage, so neither can erase the other's lines", async () => {
    const storage = new MemoryStorage();
    const a = rig({ storage });
    const b = rig({ storage });
    a.state.church = null; // neither can send yet
    b.state.church = null;
    a.outbox.add("church-a", { ...a.line(1), message: "from A" });
    b.outbox.add("church-a", { ...b.line(2), message: "from B" });
    a.outbox.add("church-a", { ...a.line(3), message: "from A again" });
    // Three lines and two stamps, every key under its own page's id.
    expect(storage.map.size).toBe(5);
    expect(new Set([...storage.map.keys()].map((k) => k.split(".")[2])).size).toBe(2);
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["from A", "from B", "from A again"]);

    // A sends. B's line is still in storage, under B's key.
    a.state.church = "church-a";
    await a.outbox.flush();
    expect(a.state.uploads.flatMap((u) => u.batch).map((e) => e.message)).toEqual(["from A", "from A again"]);
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["from B"]);
  });

  it("a page that opens takes over what a closed page left, and sends it", async () => {
    const storage = new MemoryStorage();
    const closed = rig({ storage, church: null });
    closed.outbox.add("church-a", { ...closed.line(1), message: "left behind" });
    closed.outbox.release();

    const next = rig({ storage });
    expect(next.outbox.pending).toBe(1);
    // Not moved: the line is still under the closed page's key, the one
    // durable copy there has been all along, until it is sent.
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["left behind"]);
    expect([...storage.map.keys()].filter((k) => k.includes(".e."))).toHaveLength(1);
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["left behind"]);
    await next.outbox.flush();
    expect(next.state.uploads[0]!.batch[0]!.message).toBe("left behind");
    expect(storage.map.size).toBe(0);
  });

  /// The other half: B closes with a line unsent while A stays open. Nothing
  /// reloads, so nothing "opens" to find B's queue — A has to, when it sends.
  it("a page that stays open sends the lines of a tab that closed beside it", async () => {
    const storage = new MemoryStorage();
    const a = rig({ storage });
    const b = rig({ storage, church: null });
    b.outbox.add("church-a", { ...b.line(1), message: "B's last line" });
    // B is closed here: it never runs again.

    a.outbox.add("church-a", { ...a.line(2), message: "A's line" });
    await a.outbox.flush();
    // Too soon to call B gone: it may be a live tab about to send for itself.
    expect(a.state.uploads.flatMap((u) => u.batch).map((e) => e.message)).toEqual(["A's line"]);
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["B's last line"]);

    a.state.nowMs += STALE_MS + 1;
    await a.outbox.flush();
    expect(a.state.uploads.flatMap((u) => u.batch).map((e) => e.message)).toEqual(["A's line", "B's last line"]);
    expect(storage.map.size).toBe(0);
  });

  it("a page that released and then lived on (back-forward cache) loses nothing: both send, under one id", async () => {
    const storage = new MemoryStorage();
    const live = rig({ storage, church: null });
    live.outbox.add("church-a", { ...live.line(1), message: "mine" });
    live.outbox.release();
    const opened = rig({ storage }); // takes the released queue
    await opened.outbox.flush();
    live.state.church = "church-a";
    live.outbox.add("church-a", { ...live.line(2), message: "mine too" });
    await live.outbox.flush();
    const sent = [...opened.state.uploads, ...live.state.uploads].flatMap((u) => u.batch);
    expect(sent.map((e) => e.message).sort()).toEqual(["mine", "mine", "mine too"]);
    expect(new Set(sent.filter((e) => e.message === "mine").map((e) => e.id)).size).toBe(1);
    expect(storage.map.size).toBe(0);
  });

  /// THE ONE THAT MATTERS. Taking a queue is copy-then-remove, and the remove
  /// used to be unconditional: a page that opened beside a live one copied
  /// its queue, the live one wrote a newer line, and the remove deleted the
  /// key with that line in it.
  it("never takes a queue that is being written", async () => {
    const storage = new MemoryStorage();
    const live = rig({ storage, church: null });
    live.outbox.add("church-a", { ...live.line(1), message: "b1" });
    const opened = rig({ storage });
    expect(opened.outbox.pending).toBe(0);
    live.outbox.add("church-a", { ...live.line(2), message: "b2" });
    await opened.outbox.flush();
    expect(opened.state.uploads).toHaveLength(0);
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["b1", "b2"]);
  });

  it("writes the one line over the bound, too, when the page goes", async () => {
    const storage = new MemoryStorage();
    const set = storage.setItem.bind(storage);
    let full = true;
    storage.setItem = (key: string, value: string) => {
      if (full) throw new Error("QuotaExceededError");
      set(key, value);
    };
    const page = rig({ storage });
    for (let n = 0; n < MAX_HELD + 1; n++) page.outbox.add("church-a", page.line(n));
    page.state.answers.push("retry");
    await page.outbox.flush(); // offline: the note about the lost line joins a full queue
    expect(page.outbox.pending).toBe(MAX_HELD + 1);
    full = false;
    page.outbox.release(); // before any timer runs
    expect(storedEvents(storage)).toHaveLength(MAX_HELD + 1);
  });

  /// A page taken for gone that was not: it writes a line while another
  /// page is sending the ones it took. Nothing of the owner's is removed
  /// except the keys of lines the server now has, so the new line stays.
  it("loses nothing when the owner writes while its lines are being sent for it", async () => {
    const storage = new MemoryStorage();
    const owner = rig({ storage, church: null });
    owner.outbox.add("church-a", { ...owner.line(1), message: "b1" });
    owner.outbox.release();
    const taker = rig({ storage });
    const remove = storage.removeItem.bind(storage);
    let staged = false;
    storage.removeItem = (key: string) => {
      if (key.includes(".e.") && !staged) {
        staged = true;
        owner.outbox.add("church-a", { ...owner.line(2), message: "b2" }); // the owner was alive
      }
      remove(key);
    };
    await taker.outbox.flush();
    storage.removeItem = remove;
    expect(staged).toBe(true);
    expect(taker.state.uploads.flatMap((u) => u.batch).map((e) => e.message)).toEqual(["b1"]);
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["b2"]);
    owner.state.church = "church-a";
    await owner.outbox.flush();
    const sent = [...taker.state.uploads, ...owner.state.uploads].flatMap((u) => u.batch).map((e) => e.message);
    expect(new Set(sent)).toEqual(new Set(["b1", "b2"]));
    expect(storage.map.size).toBe(0);
  });

  /// Two pages take the same abandoned line, both go into the back-forward
  /// cache, both come back and find each other released. With copies, each
  /// saw its own and removed the other's. There are no copies now: the line
  /// has one key, and it goes when the line is sent.
  it("two pages that took the same line cannot remove it between them", async () => {
    const storage = new MemoryStorage();
    const dead = rig({ storage, church: null });
    dead.outbox.add("church-a", { ...dead.line(1), message: "the line" });
    dead.outbox.release();
    const x = rig({ storage });
    const y = rig({ storage });
    x.state.answers.push("retry", "retry", "retry");
    y.state.answers.push("retry", "retry", "retry");
    expect(x.outbox.pending).toBe(1);
    expect(y.outbox.pending).toBe(1);
    x.outbox.release();
    y.outbox.release();
    await x.outbox.flush(); // both resume, offline, and read each other's stamps
    await y.outbox.flush();
    await x.outbox.flush();
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["the line"]);
    expect(rig({ storage }).outbox.pending).toBe(1);
  });

  /// A big line that will not fit must not stand in front of a small one
  /// that will.
  it("saves a short line when an earlier, longer one has no room", () => {
    const storage = new MemoryStorage();
    const set = storage.setItem.bind(storage);
    storage.setItem = (key: string, value: string) => {
      if (key.includes(".e.") && value.length > 300) throw new Error("QuotaExceededError");
      set(key, value);
    };
    const page = rig({ storage, church: null });
    page.outbox.add("church-a", { ...page.line(1), message: "x".repeat(450) });
    page.outbox.add("church-a", { ...page.line(2), message: "short" });
    page.outbox.add("church-a", { ...page.line(3), message: "also short" });
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["short", "also short"]);
    page.outbox.release();
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["short", "also short"]);
  });

  /// Everything here runs on the console's one thread, beside the audio and
  /// the sockets. When room comes back after a long stretch without any, a
  /// backlog of thousands is written a slice at a time with the page given
  /// back in between — not inside the logging call, and not in one sitting
  /// on a timer either.
  it("writes a backlog in small slices, never all at once", () => {
    const storage = new MemoryStorage();
    const set = storage.setItem.bind(storage);
    let full = true;
    let writes = 0;
    let attempts = 0;
    storage.setItem = (key: string, value: string) => {
      if (key.includes(".e.")) attempts += 1;
      if (full) throw new Error("QuotaExceededError");
      if (key.includes(".e.")) writes += 1;
      set(key, value);
    };
    const page = rig({ storage, church: null });
    for (let n = 0; n < 500; n++) page.outbox.add("church-a", page.line(n));
    // While full: once round every line without saving one, and it stops.
    const round = runDrain(page.state);
    expect(round).toBeGreaterThanOrEqual(500 / 40);
    expect(round).toBeLessThanOrEqual(500 / 40 + 2);

    full = false;
    attempts = 0;
    page.outbox.add("church-a", page.line(500));
    expect(attempts).toBeLessThanOrEqual(10); // inside the logging call
    let most = 0;
    let slices = 0;
    for (;;) {
      const index = page.state.timers.findIndex((t) => t.ms === 250);
      if (index < 0) break;
      const before = attempts;
      page.state.timers.splice(index, 1)[0]!.run();
      most = Math.max(most, attempts - before);
      slices += 1;
    }
    expect(most).toBeLessThanOrEqual(40);
    expect(slices).toBeGreaterThan(10);
    expect(writes).toBe(501);
    expect(storedEvents(storage)).toHaveLength(501);
  });

  it("a failed send on a full disk tries a slice, not the whole backlog", async () => {
    const storage = new MemoryStorage();
    let attempts = 0;
    storage.setItem = (key: string) => {
      if (key.includes(".e.")) attempts += 1;
      throw new Error("QuotaExceededError");
    };
    const page = rig({ storage });
    for (let n = 0; n < MAX_HELD; n++) page.outbox.add("church-a", page.line(n));
    runDrain(page.state);
    attempts = 0;
    page.state.answers.push("retry");
    await page.outbox.flush();
    expect(attempts).toBe(0); // nothing in the attempt itself
    // Then slices of forty, with the page given back between them.
    let most = 0;
    for (;;) {
      const index = page.state.timers.findIndex((t) => t.ms === 250);
      if (index < 0) break;
      const before = attempts;
      page.state.timers.splice(index, 1)[0]!.run();
      most = Math.max(most, attempts - before);
    }
    expect(most).toBeLessThanOrEqual(40);
    expect(attempts).toBeLessThanOrEqual(MAX_HELD + 40); // once round, then it stops
  });

  it("gets past lines that keep being refused to ones further on that fit", () => {
    const storage = new MemoryStorage();
    const set = storage.setItem.bind(storage);
    let full = true;
    storage.setItem = (key: string, value: string) => {
      if (key.includes(".e.") && (full || value.length > 300)) throw new Error("QuotaExceededError");
      set(key, value);
    };
    const page = rig({ storage, church: null });
    // A hundred long lines that will never fit, then some short ones.
    for (let n = 0; n < 100; n++) page.outbox.add("church-a", { ...page.line(n), message: "x".repeat(450) });
    for (let n = 100; n < 110; n++) page.outbox.add("church-a", { ...page.line(n), message: `short ${n}` });
    runDrain(page.state);
    expect(storedEvents(storage)).toHaveLength(0);
    full = false;
    // Room for short lines appears. The next line in wakes the drain, which
    // does not give up at a slice of long ones: it goes once round.
    page.outbox.add("church-a", { ...page.line(110), message: "short 110" });
    runDrain(page.state);
    expect(storedEvents(storage)).toHaveLength(11);
  });

  /// Reload while lines are still waiting for room that has just appeared.
  /// Nothing booked for later runs on a page that is gone, so the page
  /// writes all of them as it leaves.
  it("writes every unsaved line when the page goes, in the one call it gets", () => {
    const storage = new MemoryStorage();
    const set = storage.setItem.bind(storage);
    let full = true;
    storage.setItem = (key: string, value: string) => {
      if (full || (key.includes(".e.") && value.length > 300)) throw new Error("QuotaExceededError");
      set(key, value);
    };
    const page = rig({ storage, church: null });
    for (let n = 0; n < 200; n++) page.outbox.add("church-a", { ...page.line(n), message: "x".repeat(450) });
    for (let n = 200; n < 300; n++) page.outbox.add("church-a", { ...page.line(n), message: `short ${n}` });
    full = false;
    page.outbox.release(); // exactly once, and no timer runs after it
    expect(storedEvents(storage)).toHaveLength(100);
    expect(rig({ storage, church: null }).outbox.pending).toBe(100);
  });

  /// An abandoned page held lines for two organizations and a count of lines
  /// let go for one of them. The count used to wait until every line of that
  /// page was gone — which, with the other organization never signed in, was
  /// never.
  it("reports an organization's lost lines even while another organization's line cannot be sent", async () => {
    const storage = new MemoryStorage();
    const gone = rig({ storage, church: null });
    for (let n = 0; n < MAX_HELD + 4; n++) gone.outbox.add("church-a", gone.line(n));
    gone.outbox.add("church-b", { ...gone.line(9000), message: "B's line" });
    gone.outbox.release();

    const next = rig({ storage }); // signed in to church-a, and only ever to it
    await next.outbox.flush();
    const sent = next.state.uploads.flatMap((u) => u.batch);
    const note = sent.filter((e) => e.message.startsWith("event log:"));
    expect(note).toHaveLength(1);
    expect(note[0]!.message).toMatch(/^event log: 5 earlier lines were not stored/);
    expect(sent.every((e) => e.churchId === "church-a")).toBe(true);
    // B's line is still held and still on disk, and the count is not told twice.
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["B's line"]);
    await next.outbox.flush();
    expect(next.state.uploads.flatMap((u) => u.batch).filter((e) => e.message.startsWith("event log:"))).toHaveLength(1);
    // Nor by the page after this one.
    next.outbox.release();
    const later = rig({ storage });
    await later.outbox.flush();
    expect(later.state.uploads).toHaveLength(0);
    expect(later.outbox.pending).toBe(1);
  });

  it("writes each line once, under a key of its own, and never rewrites it", () => {
    const storage = new MemoryStorage();
    const writes = new Map<string, number>();
    const set = storage.setItem.bind(storage);
    storage.setItem = (key: string, value: string) => {
      writes.set(key, (writes.get(key) ?? 0) + 1);
      set(key, value);
    };
    const a = rig({ storage, church: null });
    for (let n = 0; n < 5; n++) a.outbox.add("church-a", a.line(n));
    const lineKeys = [...writes.keys()].filter((k) => k.includes(".e."));
    expect(lineKeys).toHaveLength(5);
    expect(lineKeys.every((k) => writes.get(k) === 1)).toBe(true);
  });

  /// THE ONE THAT MATTERS. The queue used to be one key, written whole on
  /// every line — and, to be safe to take over, written to a new key before
  /// the old one was removed. So a save needed room for two whole queues, and
  /// in a long outage the moment came when one fitted and two did not: every
  /// save after that failed, and the newest lines of the outage (the ones
  /// that explain it) were in memory only and died with the page.
  it("goes on saving new lines when the disk has room for one queue but not two", () => {
    const storage = new MemoryStorage();
    const LIMIT = 60_000; // characters, standing in for the browser's quota
    const used = () => [...storage.map.entries()].reduce((n, [k, v]) => n + k.length + v.length, 0);
    const set = storage.setItem.bind(storage);
    storage.setItem = (key: string, value: string) => {
      const before = storage.map.get(key);
      const after = used() - (before === undefined ? 0 : key.length + before.length) + key.length + value.length;
      if (after > LIMIT) throw new Error("QuotaExceededError");
      set(key, value);
    };
    const page = rig({ storage, church: null });
    const long = "x".repeat(400);
    // Fill past half: from here a second copy of the queue could not be written.
    let n = 0;
    while (used() < LIMIT * 0.6) page.outbox.add("church-a", { ...page.line(n++), message: `${long} ${n}` });
    const atSixty = storedEvents(storage).length;
    expect(atSixty).toBe(n);
    // Every further line that fits is still saved as it is written.
    for (let more = 0; more < 20; more++) page.outbox.add("church-a", { ...page.line(n++), message: `${long} ${n}` });
    expect(storedEvents(storage).length).toBe(atSixty + 20);
    expect(used()).toBeGreaterThan(LIMIT * 0.6);

    // And a reload finds all of them.
    page.outbox.release();
    storage.setItem = set;
    expect(rig({ storage }).outbox.pending).toBe(n);
  });

  it("keeps a line in memory when the disk is truly full, and saves later ones once there is room", async () => {
    const storage = new MemoryStorage();
    const set = storage.setItem.bind(storage);
    let full = true;
    storage.setItem = (key: string, value: string) => {
      if (full) throw new Error("QuotaExceededError");
      set(key, value);
    };
    const page = rig({ storage, church: null });
    page.outbox.add("church-a", { ...page.line(1), message: "memory only" });
    full = false;
    page.outbox.add("church-a", { ...page.line(2), message: "on disk" });
    expect(page.outbox.pending).toBe(2);
    // The earlier line is saved too, now that it can be: a reload during the
    // outage finds both.
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["memory only", "on disk"]);
    page.outbox.release();
    const reloaded = rig({ storage, church: null });
    expect(reloaded.outbox.pending).toBe(2);
    page.state.church = "church-a";
    await page.outbox.flush();
    expect(page.state.uploads.flatMap((u) => u.batch).map((e) => e.message)).toEqual(["memory only", "on disk"]);
  });

  it("saves a line that had no room as soon as a later attempt finds some", async () => {
    const storage = new MemoryStorage();
    const set = storage.setItem.bind(storage);
    let full = true;
    storage.setItem = (key: string, value: string) => {
      if (full) throw new Error("QuotaExceededError");
      set(key, value);
    };
    const page = rig({ storage });
    page.state.answers.push("retry");
    page.outbox.add("church-a", { ...page.line(1), message: "no room yet" });
    expect(storedEvents(storage)).toHaveLength(0);
    full = false; // another tab sent its lines and freed the space
    await page.outbox.flush(); // offline: the attempt fails, but it books a save
    runDrain(page.state);
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["no room yet"]);
  });

  it("on a full disk, lets the oldest line go to make room for the newest", () => {
    const storage = new MemoryStorage();
    const set = storage.setItem.bind(storage);
    // Room for exactly MAX_HELD lines (and the stamp).
    storage.setItem = (key: string, value: string) => {
      const lines = [...storage.map.keys()].filter((k) => k.includes(".e.")).length;
      if (key.includes(".e.") && !storage.map.has(key) && lines >= MAX_HELD) throw new Error("QuotaExceededError");
      set(key, value);
    };
    const page = rig({ storage, church: null });
    for (let n = 0; n < MAX_HELD + 1; n++) page.outbox.add("church-a", page.line(n));
    const stored = storedEvents(storage).map((e) => e.message);
    expect(stored).toHaveLength(MAX_HELD);
    expect(stored.at(-1)).toBe(`line ${MAX_HELD}`);
    expect(stored[0]).toBe("line 1");
  });

  /// A releases on pagehide, B takes its line and removes A's key, B closes
  /// offline. A comes back from the back-forward cache still remembering the
  /// key B removed — and, taking B's line over in turn, used to remove B's
  /// copy on the strength of that memory. The line was then on no disk.
  it("a page back from the back-forward cache does not trust its memory of a key another page removed", async () => {
    const storage = new MemoryStorage();
    const a = rig({ storage });
    a.state.answers.push("retry", "retry", "retry");
    a.outbox.add("church-a", { ...a.line(1), message: "the line" });
    a.outbox.release(); // pagehide, into the back-forward cache

    const b = rig({ storage, church: null }); // takes it, cannot send
    expect(b.outbox.pending).toBe(1);
    b.outbox.release(); // B closes

    // A is restored, offline: it takes B's lines over and fails to send.
    await a.outbox.flush();
    expect(a.outbox.pending).toBe(1);
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["the line"]);
    // And a reload of A still finds it.
    a.outbox.release();
    expect(rig({ storage }).outbox.pending).toBe(1);
  });

  /// Storage full when a queue is taken over: it is in memory, not on disk,
  /// and the source stays. The next pass found nothing new in the source and
  /// used to remove it — the only durable copy — without having saved its own.
  it("does not remove a queue it has read but never managed to save", async () => {
    const storage = new MemoryStorage();
    const closed = rig({ storage, church: null });
    closed.outbox.add("church-a", { ...closed.line(1), message: "x" });
    closed.outbox.release();
    storage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    const next = rig({ storage });
    next.state.answers.push("retry", "retry");
    await next.outbox.flush();
    await next.outbox.flush();
    // The network is down and the disk is full; this page may yet crash.
    expect(storedEvents(storage).map((e) => e.message)).toEqual(["x"]);
  });

  /// A page that stays open is the only thing that can send a closed tab's
  /// lines, and nothing wakes it for them: it has to book its own return.
  it("comes back by itself for a queue that was too fresh to take", async () => {
    const storage = new MemoryStorage();
    const a = rig({ storage });
    const b = rig({ storage, church: null });
    b.outbox.add("church-a", { ...b.line(1), message: "B's last line" });
    // B's tab is killed here: no pagehide, no release.
    await a.outbox.flush();
    expect(a.state.uploads).toHaveLength(0);
    expect(a.state.timers).toHaveLength(1);
    expect(a.state.timers[0]!.ms).toBe(STALE_MS + 1000);

    a.state.nowMs += a.state.timers[0]!.ms;
    a.state.timers.shift()!.run();
    await new Promise((r) => setTimeout(r, 0));
    expect(a.state.uploads.flatMap((u) => u.batch).map((e) => e.message)).toEqual(["B's last line"]);
    expect(storage.map.size).toBe(0);
    expect(a.state.timers).toHaveLength(0);
  });

  it("a page that opens beside a fresh queue also books its return", () => {
    const storage = new MemoryStorage();
    const b = rig({ storage, church: null });
    b.outbox.add("church-a", b.line(1));
    const a = rig({ storage });
    expect(a.state.timers.map((t) => t.ms)).toEqual([STALE_MS + 1000]);
  });

  it("keeps its own queue fresh while it cannot send, so it is not taken for abandoned", async () => {
    const storage = new MemoryStorage();
    const offline = rig({ storage, church: null });
    offline.outbox.add("church-b", offline.line(1)); // an organization that is not signed in
    offline.state.church = "church-a";
    await offline.outbox.flush();
    expect(offline.state.timers.at(-1)!.ms).toBe(5 * 60_000);
    offline.state.nowMs += STALE_MS - 1;
    await offline.outbox.flush(); // the heartbeat
    const other = rig({ storage });
    other.state.nowMs = offline.state.nowMs + 60_000;
    await other.outbox.flush();
    expect(other.outbox.pending).toBe(0);
    expect(storedEvents(storage)).toHaveLength(1);
  });

  /// With storage full, a queue taken over cannot be copied, so it is left
  /// where it is — and used to be taken again on the next pass, and the next:
  /// the same line uploaded for as long as uploads kept succeeding.
  it("sends a taken-over line once when storage is full, not on every pass", async () => {
    const storage = new MemoryStorage();
    const closed = rig({ storage, church: null });
    closed.outbox.add("church-a", { ...closed.line(1), message: "x" });
    closed.outbox.release();
    storage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    const next = rig({ storage });
    await next.outbox.flush();
    await next.outbox.flush();
    await next.outbox.flush();
    expect(next.state.uploads.flatMap((u) => u.batch).map((e) => e.message)).toEqual(["x"]);
    expect(next.outbox.pending).toBe(0);
  });

  it("keeps each organization's count of lines let go when it takes queues over", async () => {
    const storage = new MemoryStorage();
    const a = rig({ storage, church: null });
    const b = rig({ storage, church: null });
    for (let n = 0; n < MAX_HELD + 3; n++) a.outbox.add("church-a", a.line(n));
    for (let n = 0; n < MAX_HELD + 5; n++) b.outbox.add("church-b", b.line(n));
    a.outbox.release();
    b.outbox.release();

    const next = rig({ storage, church: "church-b" });
    await next.outbox.flush();
    next.state.church = "church-a";
    await next.outbox.flush();
    // Taking both over lets go of MAX_HELD more. Every line is either sent or
    // counted in a note, and each note goes to the organization it is about.
    const count = (m: string) => Number(/event log: (\d+)/.exec(m)![1]);
    const tally = (church: string) => {
      const sent = next.state.uploads.filter((u) => u.churchId === church).flatMap((u) => u.batch);
      const notes = sent.filter((e) => e.message.startsWith("event log:"));
      return { lines: sent.length - notes.length, counted: notes.reduce((n, e) => n + count(e.message), 0) };
    };
    const forA = tally("church-a");
    const forB = tally("church-b");
    expect(forA.lines + forA.counted).toBe(MAX_HELD + 3);
    expect(forB.lines + forB.counted).toBe(MAX_HELD + 5);
    expect(storage.map.size).toBe(0);
  });

  it("counts what it lets go when the queues it takes over are more than it holds", async () => {
    const storage = new MemoryStorage();
    const a = rig({ storage, church: null });
    const b = rig({ storage, church: null });
    for (let n = 0; n < 1500; n++) a.outbox.add("church-a", a.line(n));
    for (let n = 0; n < 1500; n++) b.outbox.add("church-a", b.line(5000 + n));
    a.outbox.release();
    b.outbox.release();

    const next = rig({ storage });
    expect(next.outbox.pending).toBe(MAX_HELD);
    await next.outbox.flush();
    const sent = next.state.uploads.flatMap((u) => u.batch);
    expect(sent[0]!.message).toBe(
      "event log: 1000 earlier lines were not stored — this console was offline for too long",
    );
    expect(sent).toHaveLength(MAX_HELD + 1);
  });

  it("removes a stored queue nobody could ever read", () => {
    const storage = new MemoryStorage();
    storage.setItem(`${OUTBOX_PREFIX}broken`, "{not json");
    storage.setItem("unrelated", "kept");
    expect(rig({ storage }).outbox.pending).toBe(0);
    expect([...storage.map.keys()]).toEqual(["unrelated"]);
  });

  it("leaves another page's queue where it is when it cannot write its own", () => {
    const storage = new MemoryStorage();
    const closed = rig({ storage, church: null });
    closed.outbox.add("church-a", closed.line(1));
    closed.outbox.release();
    const set = storage.setItem.bind(storage);
    storage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    const next = rig({ storage });
    expect(next.outbox.pending).toBe(1); // held in memory, will be sent
    expect(storedEvents(storage)).toHaveLength(1); // and still on disk if this page dies
    storage.setItem = set;
  });

  it("holds lines through a sign-out and sends them when the organization is back", async () => {
    const { outbox, state, line } = rig();
    state.church = null;
    outbox.add("church-a", line(1));
    await outbox.flush();
    expect(state.uploads).toHaveLength(0);
    expect(outbox.pending).toBe(1);
    state.church = "church-a";
    await outbox.flush();
    expect(state.uploads).toHaveLength(1);
  });

  it("never sends one organization's lines to another", async () => {
    const { outbox, state, line } = rig();
    outbox.add("church-a", line(1));
    outbox.add("church-b", line(2));
    state.church = "church-b";
    await outbox.flush();
    expect(state.uploads).toHaveLength(1);
    expect(state.uploads[0]!.churchId).toBe("church-b");
    expect(state.uploads[0]!.batch.map((e) => e.message)).toEqual(["line 2"]);
    expect(outbox.pending).toBe(1);
  });

  it("includes lines written while a batch was away in the next one", async () => {
    const storage = new MemoryStorage();
    let release: (r: UploadResult) => void = () => {};
    const uploads: HeldEvent[][] = [];
    let n = 0;
    const outbox = new EventOutbox({
      storage,
      churchId: () => "church-a",
      upload: (_church, batch) => {
        uploads.push(batch);
        return uploads.length === 1 ? new Promise<UploadResult>((r) => (release = r)) : Promise.resolve("stored");
      },
      newId: () => `id-${n++}`,
      setTimer: () => 0,
      clearTimer: () => {},
    });
    const add = (m: string) => outbox.add("church-a", { atMs: 1, seq: 0, kind: "state", message: m, sessionId: null });
    add("first");
    const flushing = outbox.flush();
    add("second");
    release("stored");
    await flushing;
    expect(uploads.map((b) => b.map((e) => e.message))).toEqual([["first"], ["second"]]);
    expect(outbox.pending).toBe(0);
  });

  it("keeps the newest lines when full, and says how many it let go", async () => {
    const { outbox, state, line } = rig();
    state.church = null; // offline from the account for the whole stretch
    for (let n = 0; n < MAX_HELD + 7; n++) outbox.add("church-a", line(n));
    expect(outbox.pending).toBe(MAX_HELD);
    state.church = "church-a";
    await outbox.flush();
    const sent = state.uploads.flatMap((u) => u.batch);
    expect(sent[0]!.message).toBe("event log: 7 earlier lines were not stored — this console was offline for too long");
    expect(sent[0]!.kind).toBe("error");
    expect(sent[1]!.message).toBe("line 7");
    expect(sent).toHaveLength(MAX_HELD + 1);
  });

  it("carries on in memory when storage refuses the write", async () => {
    const storage = new MemoryStorage();
    storage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    const { outbox, state, line } = rig({ storage });
    expect(() => outbox.add("church-a", line(1))).not.toThrow();
    await outbox.flush();
    expect(state.uploads).toHaveLength(1);
  });

  it("ignores a stored queue it cannot read", () => {
    const storage = new MemoryStorage();
    storage.setItem(`${OUTBOX_PREFIX}x`, "{not json");
    expect(rig({ storage }).outbox.pending).toBe(0);
    storage.setItem(`${OUTBOX_PREFIX}y`, JSON.stringify({ held: [{ id: 1 }, null, "x"] }));
    expect(rig({ storage }).outbox.pending).toBe(0);
  });
});

describe("scrub", () => {
  it("leaves an ordinary log line alone", () => {
    for (const line of [
      "Korean: Gemini socket closed (1011 Internal error) — reconnecting in 2000 ms (attempt 1)",
      "listeners: room HK7M3P open",
      "audio test: ✓ Beep sent to Dante Virtual Soundcard, channel 3 (router).",
      "session started: Korean, English — own key, console 1.7",
    ]) {
      expect(scrub(line)).toBe(line);
    }
  });

  it("removes anything shaped like a key or a token", () => {
    const key = "AIzaSyA1234567890abcdefghijklmnopqrstuvw";
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123_-xyz";
    const dirty = [
      `failed: wss://example.googleapis.com/ws?key=${key}`,
      `failed: wss://example/ws?access_token=auth_tokens/abc123def456&alt=json`,
      `Authorization: Bearer ${jwt}`,
      `the key ${key} was refused`,
      `token ${jwt} expired`,
      "sb_secret_abcdefghijklmnop was sent",
    ].map(scrub);
    for (const line of dirty) {
      expect(line).not.toContain(key);
      expect(line).not.toContain(jwt);
      expect(line).not.toContain("abc123def456");
      expect(line).not.toContain("abcdefghijklmnop");
      expect(line).toContain("[removed]");
    }
    expect(dirty[1]).toContain("&alt=json");
  });

  it("cuts a line to the server's length", () => {
    const cut = scrub("x".repeat(MAX_MESSAGE + 50));
    expect(cut).toHaveLength(MAX_MESSAGE);
    expect(cut.endsWith("…")).toBe(true);
  });
});
