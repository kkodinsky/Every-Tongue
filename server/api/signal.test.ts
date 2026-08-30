import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./signal";

const ROOM = "ABCDEF";
const PEER = "0123456789abcdef";

/// Stands in for Upstash's REST endpoint, which takes a command array and
/// answers `{result}`. Records commands so tests can assert on TTLs and on the
/// read-and-clear behaviour that keeps two consoles from double-answering.
function fakeRedis(results: unknown[] = []) {
  const commands: unknown[][] = [];
  const queue = [...results];
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    commands.push(JSON.parse(String(init?.body)) as unknown[]);
    const result = queue.length > 0 ? queue.shift() : "OK";
    return new Response(JSON.stringify({ result }), { status: 200 });
  });
  return { commands, fetcher };
}

const request = (body: unknown, address?: string) =>
  new Request("https://example.com/api/signal", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(address ? { "x-forwarded-for": address } : {}),
    },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.com";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  delete process.env.KV_REST_API_URL;
  delete process.env.KV_REST_API_TOKEN;
});

describe("POST /api/signal", () => {
  it("stores an offer and refreshes the room's expiry", async () => {
    const { commands, fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "offer", room: ROOM, peer: PEER, sdp: "v=0" }));

    expect(res.status).toBe(200);
    expect(commands[0]).toEqual(["RPUSH", `sig:${ROOM}:offers`, JSON.stringify({ peer: PEER, sdp: "v=0" })]);
    expect(commands[1]?.[0]).toBe("EXPIRE");
    // An abandoned room has to disappear on its own; there is no sweeper.
    expect(commands[1]?.[2]).toBeGreaterThan(0);
  });

  it("reads and clears offers in one command so two consoles cannot both claim them", async () => {
    const { commands, fetcher } = fakeRedis([[JSON.stringify({ peer: PEER, sdp: "v=0" })]]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "pull-offers", room: ROOM }));

    expect(await res.json()).toEqual({ offers: [{ peer: PEER, sdp: "v=0" }] });
    expect(commands[0]?.[0]).toBe("LPOP");
    expect(commands).toHaveLength(1);
  });

  it("tolerates a single non-array reply from the store", async () => {
    const { fetcher } = fakeRedis([JSON.stringify({ peer: PEER, sdp: "v=0" })]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM }));
    expect(await res.json()).toEqual({ offers: [{ peer: PEER, sdp: "v=0" }] });
  });

  it("reports an empty room rather than failing", async () => {
    const { fetcher } = fakeRedis([null]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM }));
    expect(await res.json()).toEqual({ offers: [] });
  });

  it("skips corrupt entries instead of rejecting the whole poll", async () => {
    const { fetcher } = fakeRedis([["not json", JSON.stringify({ peer: PEER, sdp: "v=0" })]]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM }));
    expect(await res.json()).toEqual({ offers: [{ peer: PEER, sdp: "v=0" }] });
  });

  it("stores an answer with an expiry", async () => {
    const { commands, fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    await POST(request({ action: "answer", room: ROOM, peer: PEER, sdp: "v=0" }));
    expect(commands[0]?.slice(0, 3)).toEqual(["SET", `sig:${ROOM}:ans:${PEER}`, "v=0"]);
    expect(commands[0]?.[3]).toBe("EX");
  });

  it("returns null while the console has not answered", async () => {
    const { commands, fetcher } = fakeRedis([null]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-answer", room: ROOM, peer: PEER }));
    expect(await res.json()).toEqual({ sdp: null });
    // Nothing to delete, so no second round trip.
    expect(commands).toHaveLength(1);
  });

  it("consumes the answer on read so a reconnect cannot replay a dead session", async () => {
    const { commands, fetcher } = fakeRedis(["v=0", 1]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-answer", room: ROOM, peer: PEER }));
    expect(await res.json()).toEqual({ sdp: "v=0" });
    expect(commands[1]).toEqual(["DEL", `sig:${ROOM}:ans:${PEER}`]);
  });

  // The room code is the only gate on this endpoint, so its shape is enforced
  // server-side and not merely in the client.
  it("rejects room codes outside the spoken-safe alphabet", async () => {
    const { fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    for (const room of ["ABC", "ABCDEFG", "ABCDE0", "ABCDEI", "abcdef", "../../x"]) {
      const res = await POST(request({ action: "pull-offers", room }));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_room" });
    }
    expect(fetcher.mock.calls).toHaveLength(0);
  });

  it("rejects malformed peer ids", async () => {
    const { fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "offer", room: ROOM, peer: "nope!", sdp: "v=0" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_peer" });
  });

  it("rejects an empty or oversized SDP so the store cannot be used as free storage", async () => {
    const { fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    const empty = await POST(request({ action: "offer", room: ROOM, peer: PEER, sdp: "" }));
    expect(await empty.json()).toEqual({ error: "bad_sdp" });
    const huge = await POST(
      request({ action: "offer", room: ROOM, peer: PEER, sdp: "x".repeat(64 * 1024 + 1) }),
    );
    expect(await huge.json()).toEqual({ error: "bad_sdp" });
    expect(fetcher.mock.calls).toHaveLength(0);
  });

  it("rejects an unknown action and a non-JSON body", async () => {
    const { fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    expect((await POST(request({ action: "drop", room: ROOM }))).status).toBe(400);
    const raw = new Request("https://example.com/api/signal", { method: "POST", body: "{" });
    expect((await POST(raw)).status).toBe(400);
  });

  // Vercel's Marketplace integration injects one naming scheme or the other
  // depending on how the store was created; picking only one would fail
  // provisioning with a misleading "not_configured".
  it("accepts the KV_* aliases the Vercel integration may inject instead", async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.KV_REST_API_URL = "https://kv.example.com";
    process.env.KV_REST_API_TOKEN = "kv-token";
    const { fetcher } = fakeRedis([null]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "pull-offers", room: ROOM }));

    expect(res.status).toBe(200);
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://kv.example.com");
  });

  // The one failure an operator can act on: it must stay distinguishable from
  // an upstream blip so the console can tell them to provision the store.
  it("returns 501 not_configured when no store is provisioned", async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    const { fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM }));
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "not_configured" });
    expect(fetcher.mock.calls).toHaveLength(0);
  });

  it("reports a store failure as 502 rather than pretending the room is empty", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 500 })),
    );
    const res = await POST(request({ action: "pull-offers", room: ROOM }));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "store_error" });
  });

  // The phone builds its language picker from this, so a room that says
  // nothing and a room that says something malformed must be distinguishable
  // from a room genuinely broadcasting two languages.
  it("publishes the room's languages with an expiry", async () => {
    const { commands, fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    const feeds = [
      { code: "ru", name: "Russian" },
      { code: "et", name: "Estonian" },
    ];
    const res = await POST(request({ action: "publish-feeds", room: ROOM, feeds }));
    expect(res.status).toBe(200);
    expect(commands[0]?.slice(0, 3)).toEqual(["SET", `sig:${ROOM}:feeds`, JSON.stringify(feeds)]);
    // Expires with the room: a stale list would offer a language nobody speaks.
    expect(commands[0]?.[3]).toBe("EX");
    expect(commands[0]?.[4]).toBeGreaterThan(0);
  });

  it("hands the published languages back to a listener", async () => {
    const feeds = [{ code: "et", name: "Estonian" }];
    const { fetcher } = fakeRedis([JSON.stringify(feeds)]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "feeds", room: ROOM }));
    expect(await res.json()).toEqual({ feeds });
  });

  // The flag is the phone's whole basis for saying "starting your language"
  // rather than "connecting", so it has to survive the round trip intact.
  it("carries the on-request flag through the store", async () => {
    const feeds = [
      { code: "et", name: "Estonian" },
      { code: "ko", name: "Korean", onDemand: true },
    ];
    const { fetcher } = fakeRedis([JSON.stringify(feeds)]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "feeds", room: ROOM }));
    expect(await res.json()).toEqual({ feeds });
  });

  it("reports no languages for a room nobody has published to", async () => {
    const { fetcher } = fakeRedis([null]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "feeds", room: ROOM }));
    // null, not [] — the phone falls back to offering every language it knows,
    // which it must not do for a console that really is serving one.
    expect(await res.json()).toEqual({ feeds: null });
  });

  it("does not hand back a corrupt list as if it were real", async () => {
    const { fetcher } = fakeRedis(["{not json"]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "feeds", room: ROOM }));
    expect(await res.json()).toEqual({ feeds: null });
  });

  it("re-validates on the way out, so the store cannot feed the phone junk", async () => {
    const { fetcher } = fakeRedis([JSON.stringify([{ code: "ru", name: "x".repeat(200) }])]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "feeds", room: ROOM }));
    expect(await res.json()).toEqual({ feeds: null });
  });

  it("refuses a malformed or oversized language list", async () => {
    const { fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    const bad: unknown[] = [
      [],
      "ru",
      [{ code: "ru" }],
      [{ code: "ru", name: "" }],
      [{ code: "not a tag!", name: "Russian" }],
      [{ code: "ru", name: "x".repeat(49) }],
      // One past MAX_FEEDS, which bounds the whole menu (running feeds plus the
      // ones the console would start on request) rather than what is live.
      Array.from({ length: 25 }, () => ({ code: "ru", name: "Russian" })),
      // A flag that is neither absent nor a boolean. The phone renders this
      // list, and the only thing standing behind it is knowledge of a room code.
      [{ code: "ru", name: "Russian", onDemand: "yes" }],
    ];
    for (const feeds of bad) {
      const res = await POST(request({ action: "publish-feeds", room: ROOM, feeds }));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_feeds" });
    }
    expect(fetcher.mock.calls).toHaveLength(0);
  });

  it("treats an error field in a 200 reply as a store failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "WRONGTYPE" }), { status: 200 })),
    );
    const res = await POST(request({ action: "pull-offers", room: ROOM }));
    expect(res.status).toBe(502);
  });
});

/// An entire congregation shares one address, so this limit is the one number
/// here that can silence a church. These pin the behaviour that keeps it from
/// doing that.
describe("rate limiting", () => {
  const offer = { action: "offer", room: ROOM, peer: PEER, sdp: "v=0" };

  it("counts per address, in a window that expires itself", async () => {
    const { commands, fetcher } = fakeRedis([1]);
    vi.stubGlobal("fetch", fetcher);

    await POST(request(offer, "203.0.113.7"));

    expect(commands[0]?.[0]).toBe("INCR");
    expect(String(commands[0]?.[1])).toContain("sig:rl:203.0.113.7:");
    // Only the request that created the counter sets its lifetime.
    expect(commands[1]?.[0]).toBe("EXPIRE");
  });

  it("takes the client from the left of x-forwarded-for, not a proxy", async () => {
    const { commands, fetcher } = fakeRedis([2]);
    vi.stubGlobal("fetch", fetcher);

    await POST(request(offer, "198.51.100.4, 203.0.113.9"));

    expect(String(commands[0]?.[1])).toContain("198.51.100.4");
    expect(String(commands[0]?.[1])).not.toContain("203.0.113.9");
  });

  it("refuses past the ceiling and says when to come back", async () => {
    const { fetcher } = fakeRedis([9999]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request(offer, "203.0.113.7"));

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(await res.json()).toEqual({ error: "rate_limited" });
  });

  // A whole congregation behind one address must not be throttled on a normal
  // Sunday: waiting phones alone poll the room every five seconds.
  it("lets a busy church through", async () => {
    const { fetcher } = fakeRedis([1100]);
    vi.stubGlobal("fetch", fetcher);

    expect((await POST(request(offer, "203.0.113.7"))).status).toBe(200);
  });

  // The limit protects a bill. No bill is worth a congregation losing the
  // sermon because a counter could not be reached.
  it("fails open when the store is unreachable", async () => {
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      const command = JSON.parse(String(init?.body)) as unknown[];
      if (command[0] === "INCR") return new Response("nope", { status: 500 });
      return new Response(JSON.stringify({ result: "OK" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetcher);

    expect((await POST(request(offer, "203.0.113.7"))).status).toBe(200);
  });

  // Nothing to key on: a missing address must not become a shared bucket that
  // every caller collides in.
  it("does not count a request with no address at all", async () => {
    const { commands, fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);

    await POST(request(offer));

    expect(commands.every((c) => c[0] !== "INCR")).toBe(true);
  });
});
