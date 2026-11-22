import { describe, expect, it } from "vitest";
import {
  BATCH_SIZE,
  EventOutbox,
  MAX_HELD,
  MAX_MESSAGE,
  OUTBOX_PREFIX,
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
    expect(storage.map.size).toBe(2);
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

    const next = rig({ storage });
    expect(next.outbox.pending).toBe(1);
    // In its own key before the other was removed: one queue, not zero.
    expect(storage.map.size).toBe(1);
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

    a.state.nowMs += 2 * 60_000 + 1;
    await a.outbox.flush();
    expect(a.state.uploads.flatMap((u) => u.batch).map((e) => e.message)).toEqual(["A's line", "B's last line"]);
    expect(storage.map.size).toBe(0);
  });

  it("taking over a tab that turns out to be alive loses nothing: both send, under one id", async () => {
    const storage = new MemoryStorage();
    const live = rig({ storage, church: null });
    live.outbox.add("church-a", { ...live.line(1), message: "mine" });
    const opened = rig({ storage }); // adopts the live tab's queue
    await opened.outbox.flush();
    live.state.church = "church-a";
    live.outbox.add("church-a", { ...live.line(2), message: "mine too" });
    await live.outbox.flush();
    const sent = [...opened.state.uploads, ...live.state.uploads].flatMap((u) => u.batch);
    expect(sent.map((e) => e.message).sort()).toEqual(["mine", "mine", "mine too"]);
    expect(new Set(sent.filter((e) => e.message === "mine").map((e) => e.id)).size).toBe(1);
    expect(storage.map.size).toBe(0);
  });

  it("counts what it lets go when the queues it takes over are more than it holds", async () => {
    const storage = new MemoryStorage();
    const a = rig({ storage, church: null });
    const b = rig({ storage, church: null });
    for (let n = 0; n < 1500; n++) a.outbox.add("church-a", a.line(n));
    for (let n = 0; n < 1500; n++) b.outbox.add("church-a", b.line(5000 + n));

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
