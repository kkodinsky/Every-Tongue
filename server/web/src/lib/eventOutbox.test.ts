import { describe, expect, it } from "vitest";
import {
  BATCH_SIZE,
  EventOutbox,
  MAX_HELD,
  MAX_MESSAGE,
  OUTBOX_KEY,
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
}

function rig(options: { storage?: MemoryStorage; church?: string | null } = {}) {
  const storage = options.storage ?? new MemoryStorage();
  const state = {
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
    newId: () => `id-${state.ids++}`,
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
    expect(JSON.parse(storage.getItem(OUTBOX_KEY)!).held).toHaveLength(1);
    expect(state.timers).toHaveLength(1);
    expect(state.timers[0]!.ms).toBe(10_000);

    state.timers.shift()!.run();
    await Promise.resolve();
    await outbox.flush();
    expect(state.uploads).toHaveLength(1);
    expect(state.uploads[0]!.batch[0]).toMatchObject({ churchId: "church-a", sessionId: "s1", seq: 1, message: "line 1" });
    expect(outbox.pending).toBe(0);
    expect(storage.getItem(OUTBOX_KEY)).toBeNull();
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
    expect(storage.getItem(OUTBOX_KEY)).toBeNull();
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
    expect(storage.getItem(OUTBOX_KEY)).toBeNull();
  });

  /// THE ONE THAT MATTERS. Every console tab on a laptop shares one storage
  /// key and holds its own copy in memory; each used to write its copy over
  /// the key. Tab B's write erased A's unsent line, A's next successful send
  /// removed the key with B's unsent line in it, and a reload of B found
  /// nothing.
  it("two tabs on one storage do not erase each other's unsent lines", async () => {
    const storage = new MemoryStorage();
    const a = rig({ storage });
    const b = rig({ storage });
    a.state.church = null; // neither can send yet
    b.state.church = null;
    b.state.ids = 100; // a different page mints different ids
    a.outbox.add("church-a", { ...a.line(1), message: "from A" });
    b.outbox.add("church-a", { ...b.line(2), message: "from B" });
    const stored = () => (JSON.parse(storage.getItem(OUTBOX_KEY) ?? '{"held":[]}').held as HeldEvent[]).map((e) => e.message);
    expect(stored()).toEqual(["from A", "from B"]);

    // A sends its line. B's must still be in storage.
    a.state.church = "church-a";
    await a.outbox.flush();
    expect(a.state.uploads.flatMap((u) => u.batch).map((e) => e.message)).toEqual(["from A"]);
    expect(stored()).toEqual(["from B"]);

    // B is reloaded before it ever sent: the new page finds B's line.
    const reloaded = rig({ storage });
    reloaded.state.ids = 200;
    expect(reloaded.outbox.pending).toBe(1);
    await reloaded.outbox.flush();
    expect(reloaded.state.uploads[0]!.batch[0]!.message).toBe("from B");
    expect(storage.getItem(OUTBOX_KEY)).toBeNull();
  });

  it("a second tab does not bring back a line the first has already sent", async () => {
    const storage = new MemoryStorage();
    const a = rig({ storage });
    a.outbox.add("church-a", a.line(1));
    await a.outbox.flush();
    const b = rig({ storage });
    b.state.ids = 100;
    b.outbox.add("church-a", b.line(2));
    await b.outbox.flush();
    expect(b.state.uploads.flatMap((u) => u.batch).map((e) => e.message)).toEqual(["line 2"]);
    expect(storage.getItem(OUTBOX_KEY)).toBeNull();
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
    storage.setItem(OUTBOX_KEY, "{not json");
    expect(rig({ storage }).outbox.pending).toBe(0);
    storage.setItem(OUTBOX_KEY, JSON.stringify({ held: [{ id: 1 }, null, "x"] }));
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
