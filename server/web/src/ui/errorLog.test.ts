import { describe, expect, it } from "vitest";
import { ErrorLog } from "./errorLog";

describe("ErrorLog", () => {
  it("records entries newest-last", () => {
    const log = new ErrorLog();
    log.record(1000, "state", "connecting");
    log.record(2000, "error", "boom");
    expect(log.entries.map((e) => e.message)).toEqual(["connecting", "boom"]);
    expect(log.entries.map((e) => e.kind)).toEqual(["state", "error"]);
    expect(log.entries[0]?.atMs).toBe(1000);
  });

  it("caps at 50, evicting the oldest", () => {
    const log = new ErrorLog();
    for (let i = 0; i < 55; i++) log.record(i, "state", `m${i}`);
    expect(log.entries).toHaveLength(50);
    expect(log.entries[0]?.message).toBe("m5");
    expect(log.entries[49]?.message).toBe("m54");
  });

  it("assigns monotonic, non-reused seq ids that survive eviction", () => {
    const log = new ErrorLog();
    for (let i = 0; i < 52; i++) log.record(i, "state", `m${i}`);
    const seqs = log.entries.map((e) => e.seq);
    expect(seqs[0]).toBe(2); // first two evicted, ids not reused
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it("clears", () => {
    const log = new ErrorLog();
    log.record(1, "error", "x");
    log.clear();
    expect(log.entries).toEqual([]);
  });

  it("returns a copy so callers can't mutate internal state", () => {
    const log = new ErrorLog();
    log.record(1, "error", "x");
    log.entries.push({ seq: 99, atMs: 2, kind: "error", message: "sneaky" });
    expect(log.entries).toHaveLength(1);
  });
});
