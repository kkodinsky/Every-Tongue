import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POST } from "../api/signal";
import { installMemoryStore, MEMORY_STORE_URL, MemoryStore } from "./memoryStore";

describe("MemoryStore", () => {
  let now = 1_000_000;
  const store = () => new MemoryStore(() => now);
  beforeEach(() => {
    now = 1_000_000;
  });

  it("answers strings with Redis's replies, NX and expiry included", () => {
    const s = store();
    expect(s.run(["GET", "k"])).toBeNull();
    expect(s.run(["SET", "k", "a", "NX", "EX", 10])).toBe("OK");
    expect(s.run(["SET", "k", "b", "NX", "EX", 10])).toBeNull();
    expect(s.run(["GET", "k"])).toBe("a");
    now += 10_000;
    expect(s.run(["GET", "k"])).toBeNull();
    expect(s.run(["EXISTS", "k"])).toBe(0);
  });

  it("refreshes a lifetime with GETEX and keeps it with KEEPTTL", () => {
    const s = store();
    s.run(["SET", "k", "a", "EX", 5]);
    now += 4_000;
    expect(s.run(["GETEX", "k", "EX", 5])).toBe("a");
    now += 4_000;
    s.run(["SET", "k", "b", "KEEPTTL"]);
    expect(s.run(["GET", "k"])).toBe("b");
    now += 1_000;
    expect(s.run(["GET", "k"])).toBeNull();
    expect(s.run(["GETEX", "missing", "EX", 5])).toBeNull();
  });

  it("counts with INCR and DECR as numbers, keeping the counter's lifetime", () => {
    const s = store();
    expect(s.run(["INCR", "c"])).toBe(1);
    expect(s.run(["EXPIRE", "c", 2])).toBe(1);
    expect(s.run(["INCR", "c"])).toBe(2);
    expect(s.run(["DECR", "c"])).toBe(1);
    now += 2_000;
    expect(s.run(["INCR", "c"])).toBe(1);
    expect(s.run(["EXPIRE", "missing", 2])).toBe(0);
  });

  it("queues with RPUSH, LTRIM and a counted LPOP", () => {
    const s = store();
    expect(s.run(["RPUSH", "q", "1"])).toBe(1);
    expect(s.run(["RPUSH", "q", "2"])).toBe(2);
    expect(s.run(["RPUSH", "q", "3"])).toBe(3);
    expect(s.run(["LTRIM", "q", -2, -1])).toBe("OK");
    expect(s.run(["LPOP", "q", 10])).toEqual(["2", "3"]);
    expect(s.run(["LPOP", "q", 10])).toBeNull();
    expect(s.run(["EXISTS", "q"])).toBe(0);
  });

  it("runs the three scripts api/signal.ts sends, and refuses any other", () => {
    const s = store();
    const remember =
      "local was = redis.call('GET', KEYS[1]) if was == false or was == ARGV[1] then return redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2]) end return nil";
    const restamp =
      "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL') end return nil";
    const drop = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";
    expect(s.run(["EVAL", remember, 1, "last", "h1", 60])).toBe("OK");
    expect(s.run(["EVAL", remember, 1, "last", "h2", 60])).toBeNull();
    expect(s.run(["EVAL", restamp, 1, "last", "h2", "h3"])).toBeNull();
    expect(s.run(["EVAL", restamp, 1, "last", "h1", "h3"])).toBe("OK");
    expect(s.run(["EVAL", drop, 1, "last", "nope"])).toBe(0);
    expect(s.run(["EVAL", drop, 1, "last", "h3"])).toBe(1);
    expect(() => s.run(["EVAL", "return 1", 1, "k"])).toThrow();
    expect(() => s.run(["FLUSHALL"])).toThrow();
  });

  it("refuses a new key when full, still changing the ones it holds", () => {
    const s = new MemoryStore(() => now, 2);
    s.run(["SET", "a", "1", "EX", 10]);
    s.run(["SET", "b", "1"]);
    expect(() => s.run(["SET", "c", "1"])).toThrow(/full/);
    expect(() => s.run(["INCR", "c"])).toThrow(/full/);
    expect(() => s.run(["RPUSH", "c", "x"])).toThrow(/full/);
    expect(s.run(["SET", "b", "2"])).toBe("OK");
    now += 10_000; // "a" expires, which makes room
    expect(s.run(["SET", "c", "1"])).toBe("OK");
  });

  it("keeps to a byte budget, holding room for claims and counters when offers flood in", () => {
    const s = new MemoryStore(() => now, 1000, 10_000);
    const offer = "o".repeat(1000);
    let stored = 0;
    expect(() => {
      for (let i = 0; i < 100; i++) {
        s.run(["RPUSH", `sig:ROOM${i}:offers`, offer]);
        stored++;
      }
    }).toThrow(/full/);
    // Large writes stop at 80%; small ones still fit.
    expect(stored).toBeLessThanOrEqual(8);
    expect(s.heldBytes).toBeLessThanOrEqual(8_000);
    expect(s.run(["SET", "sig:ROOM:host", "secret.123", "NX", "EX", 180])).toBe("OK");
    expect(s.run(["INCR", "sig:rl:phone:1.2.3.4:1"])).toBe(1);
    // Taking offers off frees their bytes.
    s.run(["LPOP", "sig:ROOM0:offers", 10]);
    s.run(["DEL", "sig:ROOM1:offers"]);
    expect(s.run(["RPUSH", "sig:ROOMx:offers", offer])).toBe(1);
  });

  it("answers as Upstash does: {result} or a 400 with {error}", async () => {
    const s = store();
    expect(await s.respond(["SET", "k", "v"]).json()).toEqual({ result: "OK" });
    const bad = s.respond(["NOPE"]);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toHaveProperty("error");
  });
});

/// The real api/signal.ts, unchanged, on the in-memory store: a phone and a
/// console swap their SDP the way they do on Vercel.
describe("api/signal.ts on the in-memory store", () => {
  const env = { ...process.env };
  let uninstall: () => void;
  beforeEach(() => {
    delete process.env.VITE_SUPABASE_URL;
    delete process.env.SUPABASE_URL;
    uninstall = installMemoryStore(new MemoryStore());
  });
  afterEach(() => {
    uninstall();
    process.env = { ...env };
  });

  const call = async (body: Record<string, unknown>) => {
    const res = await POST(
      new Request("http://localhost/api/signal", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "192.168.1.20" },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("points the store variables at itself and refuses a caller without its token", async () => {
    expect(process.env.UPSTASH_REDIS_REST_URL).toBe(MEMORY_STORE_URL);
    const res = await fetch(MEMORY_STORE_URL, { method: "POST", body: JSON.stringify(["GET", "k"]) });
    expect(res.status).toBe(401);
  });

  it("carries one offer and one answer between a phone and the console", async () => {
    const room = "ABCDEF";
    const host = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
    const peer = "a1b2c3d4e5f60718";
    expect((await call({ action: "claim-room", room, host })).status).toBe(200);
    expect(
      (await call({ action: "publish-feeds", room, host, feeds: [{ code: "en", name: "English" }] })).status,
    ).toBe(200);
    expect((await call({ action: "feeds", room })).body).toMatchObject({ feeds: [{ code: "en", name: "English" }] });

    expect((await call({ action: "offer", room, peer, sdp: "v=0 offer", lang: "en" })).status).toBe(200);
    const pulled = await call({ action: "pull-offers", room, host });
    expect(pulled.body).toEqual({ offers: [{ peer, sdp: "v=0 offer", lang: "en" }] });
    expect((await call({ action: "pull-offers", room, host })).body).toEqual({ offers: [] });

    expect((await call({ action: "pull-answer", room, peer })).body).toEqual({ sdp: null });
    expect((await call({ action: "answer", room, host, peer, sdp: "v=0 answer" })).status).toBe(200);
    expect((await call({ action: "pull-answer", room, peer })).body).toEqual({ sdp: "v=0 answer" });
    expect((await call({ action: "pull-answer", room, peer })).body).toEqual({ sdp: null });

    // A second console cannot take the room, or answer for it.
    const other = "ffffffffffffffffffffffffffffffff";
    expect((await call({ action: "claim-room", room, host: other })).status).toBe(409);
    expect((await call({ action: "answer", room, host: other, peer, sdp: "v=0 x" })).status).toBe(403);
  });
});
