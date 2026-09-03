import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./signal";

const ROOM = "ABCDEF";
const PEER = "0123456789abcdef";
/// A console's room secret: 16 bytes as hex, the shape signaling.ts mints.
const HOST = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const OTHER_HOST = "ffffffffffffffffffffffffffffffff";

/// Stands in for Upstash's REST endpoint, which takes a command array and
/// answers `{result}`. Records commands so tests can assert on TTLs and on the
/// read-and-clear behaviour that keeps two consoles from double-answering.
///
/// Results are handed out in order, one per command. Every console-side action
/// now begins with a GET of the room's host key, so those tests queue a `null`
/// (nobody has claimed the room) ahead of the result they are really testing.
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

/// The offer payload as the store holds it: what the phone sent plus the
/// server's own timestamp.
const storedOffer = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ peer: PEER, sdp: "v=0", at: Date.now(), ...fields });

beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.com";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  delete process.env.KV_REST_API_URL;
  delete process.env.KV_REST_API_TOKEN;
});

describe("POST /api/signal", () => {
  it("stores an offer, stamped with the server's clock, and refreshes the room's expiry", async () => {
    const { commands, fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    const before = Date.now();

    const res = await POST(request({ action: "offer", room: ROOM, peer: PEER, sdp: "v=0" }));

    expect(res.status).toBe(200);
    expect(commands[0]?.slice(0, 2)).toEqual(["RPUSH", `sig:${ROOM}:offers`]);
    const stored = JSON.parse(String(commands[0]?.[2])) as Record<string, unknown>;
    expect(stored).toMatchObject({ peer: PEER, sdp: "v=0" });
    // The server's stamp, not the phone's: it decides whether a console later
    // throws this offer away, and a phone's clock is whatever its owner set.
    expect(stored["at"]).toBeGreaterThanOrEqual(before);
    expect(stored["at"]).toBeLessThanOrEqual(Date.now());
    expect(commands[1]?.[0]).toBe("EXPIRE");
    // An abandoned room has to disappear on its own; there is no sweeper.
    expect(commands[1]?.[2]).toBeGreaterThan(0);
  });

  it("reads and clears offers in one command so two consoles cannot both claim them", async () => {
    const { commands, fetcher } = fakeRedis([null, [storedOffer()]]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "pull-offers", room: ROOM }));

    expect(await res.json()).toEqual({ offers: [{ peer: PEER, sdp: "v=0" }] });
    // One look at who holds the room, then a single read-and-clear.
    expect(commands.map((c) => c[0])).toEqual(["GET", "LPOP"]);
  });

  it("tolerates a single non-array reply from the store", async () => {
    const { fetcher } = fakeRedis([null, storedOffer()]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM }));
    expect(await res.json()).toEqual({ offers: [{ peer: PEER, sdp: "v=0" }] });
  });

  it("reports an empty room rather than failing", async () => {
    const { fetcher } = fakeRedis([null, null]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM }));
    expect(await res.json()).toEqual({ offers: [] });
  });

  it("skips corrupt entries instead of rejecting the whole poll", async () => {
    const { fetcher } = fakeRedis([null, ["not json", storedOffer()]]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM }));
    expect(await res.json()).toEqual({ offers: [{ peer: PEER, sdp: "v=0" }] });
  });

  // An offer outlives the phone that made it: the phone stops polling for its
  // answer after 25 seconds, the offer sits in the room for 180. A console that
  // opened its room late used to answer every one of those ghosts — a listener
  // slot each, and a billed feed for any on-request language among them.
  it("drops offers older than the phone's answer window", async () => {
    const stale = storedOffer({ peer: "aaaaaaaa", at: Date.now() - 46_000 });
    const fresh = storedOffer({ peer: "bbbbbbbb", at: Date.now() - 20_000 });
    const { fetcher } = fakeRedis([null, [stale, fresh]]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM }));
    expect(await res.json()).toEqual({ offers: [{ peer: "bbbbbbbb", sdp: "v=0" }] });
  });

  // Pushed by the deploy before stamping existed: it can only be seconds old,
  // and throwing it away would drop a real listener mid-deploy.
  it("keeps an offer that carries no stamp", async () => {
    const { fetcher } = fakeRedis([null, [JSON.stringify({ peer: PEER, sdp: "v=0" })]]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM }));
    expect(await res.json()).toEqual({ offers: [{ peer: PEER, sdp: "v=0" }] });
  });

  it("stores an answer with an expiry", async () => {
    const { commands, fetcher } = fakeRedis([null]);
    vi.stubGlobal("fetch", fetcher);
    await POST(request({ action: "answer", room: ROOM, peer: PEER, sdp: "v=0" }));
    expect(commands[1]?.slice(0, 3)).toEqual(["SET", `sig:${ROOM}:ans:${PEER}`, "v=0"]);
    expect(commands[1]?.[3]).toBe("EX");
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
    const { fetcher } = fakeRedis([null, null]);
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
    const { commands, fetcher } = fakeRedis([null]);
    vi.stubGlobal("fetch", fetcher);
    const feeds = [
      { code: "ru", name: "Russian" },
      { code: "et", name: "Estonian" },
    ];
    const res = await POST(request({ action: "publish-feeds", room: ROOM, feeds }));
    expect(res.status).toBe(200);
    expect(commands[1]?.slice(0, 3)).toEqual(["SET", `sig:${ROOM}:feeds`, JSON.stringify(feeds)]);
    // Expires with the room: a stale list would offer a language nobody speaks.
    expect(commands[1]?.[3]).toBe("EX");
    expect(commands[1]?.[4]).toBeGreaterThan(0);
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

/// On a fixed-code room the code is on a sign by the door, so it cannot be what
/// authorizes the console. These pin the claim that does: first console in
/// holds the room, the same console may come back, nobody else may act as it —
/// and a room nobody has claimed keeps working for consoles that predate this.
describe("room claims", () => {
  it("claims an unheld room with a secret that expires with the room", async () => {
    const { commands, fetcher } = fakeRedis(["OK"]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "claim-room", room: ROOM, host: HOST }));

    expect(res.status).toBe(200);
    // NX: first come, first held. EX: a console that vanishes lets go of its
    // code within minutes rather than holding it until somebody clears Redis.
    expect(commands[0]).toEqual(["SET", `sig:${ROOM}:host`, HOST, "NX", "EX", expect.any(Number)]);
    expect(commands).toHaveLength(1);
  });

  // A console that crashed and came back — or a second tab on the same booth
  // laptop — presents the secret it saved, and must not be told its own room
  // is taken.
  it("lets the holder re-claim its own room, renewing the claim", async () => {
    const { commands, fetcher } = fakeRedis([null, HOST, 1]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "claim-room", room: ROOM, host: HOST }));

    expect(res.status).toBe(200);
    expect(commands[1]).toEqual(["GET", `sig:${ROOM}:host`]);
    expect(commands[2]?.slice(0, 2)).toEqual(["EXPIRE", `sig:${ROOM}:host`]);
  });

  it("refuses a room another console holds, with the status the operator can act on", async () => {
    const { fetcher } = fakeRedis([null, OTHER_HOST]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "claim-room", room: ROOM, host: HOST }));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "room_taken" });
  });

  // The claim expired in the microseconds between the failed SET and the GET.
  // Telling a console "taken" about a room nobody holds would send an operator
  // to change a printed code for nothing.
  it("tries once more when the previous claim lapsed under it", async () => {
    const { fetcher } = fakeRedis([null, null, "OK"]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "claim-room", room: ROOM, host: HOST }));
    expect(res.status).toBe(200);
  });

  it("rejects a secret too short to be one", async () => {
    const { fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    for (const host of ["", "short", "has spaces in it and is long enough", 42]) {
      const res = await POST(request({ action: "claim-room", room: ROOM, host }));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_host" });
    }
    expect(fetcher.mock.calls).toHaveLength(0);
  });

  // The three things an impostor with the door-sign code could do: empty the
  // room so nobody joins, put their own audio in a congregant's ears, or hand
  // the phones a menu of their choosing.
  it("refuses console actions that present the wrong secret for a held room", async () => {
    const actions: Record<string, unknown>[] = [
      { action: "pull-offers", room: ROOM, host: OTHER_HOST },
      { action: "pull-offers", room: ROOM },
      { action: "answer", room: ROOM, peer: PEER, sdp: "v=0", host: OTHER_HOST },
      { action: "answer", room: ROOM, peer: PEER, sdp: "v=0" },
      { action: "publish-feeds", room: ROOM, feeds: [{ code: "ru", name: "Russian" }] },
    ];
    for (const body of actions) {
      const { commands, fetcher } = fakeRedis([HOST]);
      vi.stubGlobal("fetch", fetcher);
      const res = await POST(request(body));
      expect(res.status, body["action"] as string).toBe(403);
      expect(await res.json()).toEqual({ error: "not_host" });
      // Looked, and touched nothing else.
      expect(commands.map((c) => c[0])).toEqual(["GET"]);
    }
  });

  it("serves the holder, and keeps its claim alive on every poll", async () => {
    const { commands, fetcher } = fakeRedis([HOST, 1, [storedOffer()]]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));

    expect(await res.json()).toEqual({ offers: [{ peer: PEER, sdp: "v=0" }] });
    // The claim lives exactly as long as the console keeps polling.
    expect(commands.map((c) => c[0])).toEqual(["GET", "EXPIRE", "LPOP"]);
    expect(commands[1]?.[1]).toBe(`sig:${ROOM}:host`);
  });

  it("lets the holder answer and publish", async () => {
    const answer = fakeRedis([HOST]);
    vi.stubGlobal("fetch", answer.fetcher);
    const answered = await POST(
      request({ action: "answer", room: ROOM, peer: PEER, sdp: "v=0", host: HOST }),
    );
    expect(answered.status).toBe(200);
    expect(answer.commands[1]?.[0]).toBe("SET");

    const publish = fakeRedis([HOST]);
    vi.stubGlobal("fetch", publish.fetcher);
    const published = await POST(
      request({
        action: "publish-feeds",
        room: ROOM,
        feeds: [{ code: "ru", name: "Russian" }],
        host: HOST,
      }),
    );
    expect(published.status).toBe(200);
    expect(publish.commands[1]?.[0]).toBe("SET");
  });

  // A console tab from before claims existed sends no secret. Refusing it would
  // take that church's room down in the middle of a deploy; the protection
  // arrives with its next restart instead.
  it("allows console actions on a room nobody has claimed, secret or not", async () => {
    for (const host of [undefined, HOST]) {
      const { commands, fetcher } = fakeRedis([null, [storedOffer()]]);
      vi.stubGlobal("fetch", fetcher);
      const res = await POST(
        request({ action: "pull-offers", room: ROOM, ...(host ? { host } : {}) }),
      );
      expect(res.status).toBe(200);
      // Nothing to refresh: EXPIRE on a key nobody holds would be a wasted trip.
      expect(commands.map((c) => c[0])).toEqual(["GET", "LPOP"]);
    }
  });

  // The phone side never learns the secret and never needs it.
  it("never asks a phone for a secret", async () => {
    const { fetcher } = fakeRedis([null]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-answer", room: ROOM, peer: PEER }));
    expect(res.status).toBe(200);
    // No GET of the host key ahead of the answer lookup.
    expect(fetcher.mock.calls).toHaveLength(1);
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

  // The console and its congregation share an address. Thirty phones rebuilding
  // at once after an access-point reboot can spend the phones' whole bucket;
  // the one thing that must survive that is the console's pull-offers, because
  // it is the only way any of those phones gets an answer.
  it("counts the console's actions in a bucket the phones cannot empty", async () => {
    for (const body of [
      { action: "pull-offers", room: ROOM },
      { action: "answer", room: ROOM, peer: PEER, sdp: "v=0" },
      { action: "publish-feeds", room: ROOM, feeds: [{ code: "ru", name: "Russian" }] },
      { action: "claim-room", room: ROOM, host: HOST },
    ]) {
      const { commands, fetcher } = fakeRedis([1]);
      vi.stubGlobal("fetch", fetcher);
      await POST(request(body, "203.0.113.7"));
      expect(commands[0]?.[0], body.action).toBe("INCR");
      expect(String(commands[0]?.[1]), body.action).toContain("sig:rl:host:203.0.113.7:");
    }
    for (const body of [
      offer,
      { action: "pull-answer", room: ROOM, peer: PEER },
      { action: "feeds", room: ROOM },
    ]) {
      const { commands, fetcher } = fakeRedis([1]);
      vi.stubGlobal("fetch", fetcher);
      await POST(request(body, "203.0.113.7"));
      expect(String(commands[0]?.[1]), body.action).not.toContain(":host:");
    }
  });

  it("keeps serving the console while the phones are over their limit", async () => {
    // The phones' counter is far past the ceiling; the console's is fresh.
    const phones = fakeRedis([9999]);
    vi.stubGlobal("fetch", phones.fetcher);
    expect((await POST(request(offer, "203.0.113.7"))).status).toBe(429);

    const console_ = fakeRedis([1, null, null]);
    vi.stubGlobal("fetch", console_.fetcher);
    expect((await POST(request({ action: "pull-offers", room: ROOM }, "203.0.113.7"))).status).toBe(200);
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
    // What is left of the fixed window, never a flat minute: a phone told to
    // wait 60 seconds when the counter resets in 4 sits silent for nothing.
    const retryAfter = Number(res.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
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
