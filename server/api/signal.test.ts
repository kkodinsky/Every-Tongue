import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./signal";

const ROOM = "ABCDEF";
const PEER = "0123456789abcdef";
/// A console's room secret: 16 bytes as hex, the shape signaling.ts mints.
const HOST = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const OTHER_HOST = "ffffffffffffffffffffffffffffffff";
const HOST_KEY = `sig:${ROOM}:host`;
/// The claim as the store holds it: the secret, and when it was last checked
/// against a plan (signal.ts, claimValue).
const HELD = `${HOST}.${Math.floor(Date.now() / 1000)}`;

/// Stands in for Upstash's REST endpoint, which takes a command array and
/// answers `{result}`. Records commands so tests can assert on TTLs and on the
/// read-and-clear behaviour that keeps two consoles from double-answering.
///
/// Results are handed out in order, one per command; an empty queue answers
/// "OK". Every console-side action begins with a look at the room's host key —
/// GETEX (renewing) for pull-offers, GET otherwise — so those tests queue that
/// answer (usually `HOST`: this console holds the room) ahead of the result
/// they are really testing. A request with an
/// address then spends one INCR (and an EXPIRE when the counter is new) before
/// its own commands.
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
  // The offer list was the one key anyone could grow without limit, to any
  // room code. It is trimmed to the newest, never refused: a refusal would
  // let a full queue keep real phones out.
  it("keeps only the newest offers in a room's queue", async () => {
    const { commands, fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "offer", room: ROOM, peer: PEER, sdp: "v=0" }));

    expect(res.status).toBe(200);
    expect(commands[1]).toEqual(["LTRIM", `sig:${ROOM}:offers`, -100, -1]);
  });

  it("stores an offer, stamped with the server's clock, and refreshes the room's expiry", async () => {
    const { commands, fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    const before = Date.now();

    const res = await POST(request({ action: "offer", room: ROOM, peer: PEER, sdp: "v=0" }));

    expect(res.status).toBe(200);
    expect(commands.map((c) => c[0])).toEqual(["RPUSH", "LTRIM", "EXPIRE"]);
    expect(commands[0]?.slice(0, 2)).toEqual(["RPUSH", `sig:${ROOM}:offers`]);
    const stored = JSON.parse(String(commands[0]?.[2])) as Record<string, unknown>;
    expect(stored).toMatchObject({ peer: PEER, sdp: "v=0" });
    // The server's stamp, not the phone's: it decides whether a console later
    // throws this offer away, and a phone's clock is whatever its owner set.
    expect(stored["at"]).toBeGreaterThanOrEqual(before);
    expect(stored["at"]).toBeLessThanOrEqual(Date.now());
    // An abandoned room has to disappear on its own; there is no sweeper.
    expect(commands[2]?.[2]).toBeGreaterThan(0);
  });

  it("carries a peer's role through to the console", async () => {
    // How the console's own paired remote surface reaches it. The role grants
    // nothing here — it tells the console which kind of peer is knocking so it
    // does not hand a control surface an audio feed.
    const { commands, fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(
      request({ action: "offer", room: ROOM, peer: PEER, sdp: "v=0", role: "remote" }),
    );

    expect(res.status).toBe(200);
    const stored = JSON.parse(String(commands[0]?.[2])) as Record<string, unknown>;
    expect(stored["role"]).toBe("remote");
  });

  it("does not store the role a missing field already means", async () => {
    // Two spellings of one state would give the console two ways to read it.
    const { commands, fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);

    await POST(
      request({ action: "offer", room: ROOM, peer: PEER, sdp: "v=0", role: "listener" }),
    );

    const stored = JSON.parse(String(commands[0]?.[2])) as Record<string, unknown>;
    expect(stored).not.toHaveProperty("role");
  });

  it("refuses a role it has no bound for", async () => {
    const { fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(
      request({ action: "offer", room: ROOM, peer: PEER, sdp: "v=0", role: "admin" }),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_role" });
  });

  it("hands the role back on pull-offers", async () => {
    const { fetcher } = fakeRedis([HELD, [storedOffer({ role: "remote" })]]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));

    expect(await res.json()).toEqual({
      offers: [{ peer: PEER, sdp: "v=0", role: "remote" }],
    });
  });

  it("re-checks the role on the way out rather than trusting the store", async () => {
    // Same rule the feed list follows: the console switches on this, and what
    // stands behind a stored value is knowledge of a room code.
    const { fetcher } = fakeRedis([HELD, [storedOffer({ role: "wheelbarrow" })]]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));

    expect(await res.json()).toEqual({ offers: [{ peer: PEER, sdp: "v=0" }] });
  });

  it("reads and clears offers in one command so two consoles cannot both claim them", async () => {
    const { commands, fetcher } = fakeRedis([HELD, [storedOffer()]]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));

    expect(await res.json()).toEqual({ offers: [{ peer: PEER, sdp: "v=0" }] });
    // One look at who holds the room, then a single read-and-clear.
    expect(commands.map((c) => c[0])).toEqual(["GETEX", "LPOP"]);
  });

  it("tolerates a single non-array reply from the store", async () => {
    const { fetcher } = fakeRedis([HELD, storedOffer()]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));
    expect(await res.json()).toEqual({ offers: [{ peer: PEER, sdp: "v=0" }] });
  });

  it("reports an empty room rather than failing", async () => {
    const { fetcher } = fakeRedis([HELD, null]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));
    expect(await res.json()).toEqual({ offers: [] });
  });

  it("skips corrupt entries instead of rejecting the whole poll", async () => {
    const { fetcher } = fakeRedis([HELD, ["not json", storedOffer()]]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));
    expect(await res.json()).toEqual({ offers: [{ peer: PEER, sdp: "v=0" }] });
  });

  // An offer outlives the phone that made it: the phone stops polling for its
  // answer after 25 seconds, the offer sits in the room for 180. A console that
  // opened its room late used to answer every one of those ghosts — a listener
  // slot each, and a billed feed for any on-request language among them.
  it("drops offers older than the phone's answer window", async () => {
    const stale = storedOffer({ peer: "aaaaaaaa", at: Date.now() - 46_000 });
    const fresh = storedOffer({ peer: "bbbbbbbb", at: Date.now() - 20_000 });
    // GET host, LPOP, then one EXISTS for the stale offer's wait mark: 0.
    const { commands, fetcher } = fakeRedis([HELD, [stale, fresh], 0]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));
    expect(await res.json()).toEqual({ offers: [{ peer: "bbbbbbbb", sdp: "v=0" }] });
    // Only the stale one was asked about; a fresh offer pays nothing for this.
    expect(commands.map((c) => c[0])).toEqual(["GETEX", "LPOP", "EXISTS"]);
    expect(commands[2]?.[1]).toBe(`sig:${ROOM}:wait:aaaaaaaa`);
  });

  // A phone told to wait by a 429 extends its own deadline by the Retry-After,
  // so its offer can be past the allowance with a congregant still holding the
  // phone. Its answer polls leave a mark; the mark keeps the offer.
  it("keeps a stale offer whose phone says it is still waiting", async () => {
    const stale = storedOffer({ peer: "aaaaaaaa", at: Date.now() - 90_000 });
    const { fetcher } = fakeRedis([HELD, [stale], 1]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));
    expect(await res.json()).toEqual({ offers: [{ peer: "aaaaaaaa", sdp: "v=0" }] });
  });

  // Pushed by the deploy before stamping existed: it can only be seconds old,
  // and throwing it away would drop a real listener mid-deploy.
  it("keeps an offer that carries no stamp", async () => {
    const { fetcher } = fakeRedis([HELD, [JSON.stringify({ peer: PEER, sdp: "v=0" })]]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));
    expect(await res.json()).toEqual({ offers: [{ peer: PEER, sdp: "v=0" }] });
  });

  it("stores an answer with an expiry", async () => {
    const { commands, fetcher } = fakeRedis([HELD]);
    vi.stubGlobal("fetch", fetcher);
    await POST(request({ action: "answer", room: ROOM, peer: PEER, sdp: "v=0", host: HOST }));
    expect(commands[1]?.slice(0, 3)).toEqual(["SET", `sig:${ROOM}:ans:${PEER}`, "v=0"]);
    expect(commands[1]?.[3]).toBe("EX");
  });

  it("returns null while the console has not answered, and marks the phone as waiting", async () => {
    const { commands, fetcher } = fakeRedis([null]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-answer", room: ROOM, peer: PEER }));
    expect(await res.json()).toEqual({ sdp: null });
    // Nothing to delete; instead the mark that lets pull-offers keep this
    // phone's offer past its age allowance, expiring on that same allowance.
    expect(commands).toHaveLength(2);
    expect(commands[1]?.slice(0, 4)).toEqual(["SET", `sig:${ROOM}:wait:${PEER}`, "1", "EX"]);
    expect(commands[1]?.[4]).toBe(45);
  });

  it("consumes the answer on read so a reconnect cannot replay a dead session", async () => {
    const { commands, fetcher } = fakeRedis(["v=0", 1]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-answer", room: ROOM, peer: PEER }));
    expect(await res.json()).toEqual({ sdp: "v=0" });
    expect(commands[1]).toEqual(["DEL", `sig:${ROOM}:ans:${PEER}`]);
    // No wait mark on the answered path: the phone is about to stop asking.
    expect(commands).toHaveLength(2);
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

  // The console's answer is held to the same shape as the phone's offer, and
  // refused before the room's claim is even looked at.
  it("rejects a malformed answer without touching the store", async () => {
    const { fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "answer", room: ROOM, peer: "nope!", sdp: "v=0" }));
    expect(await res.json()).toEqual({ error: "bad_peer" });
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
    const { fetcher } = fakeRedis([HELD, null]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));

    expect(res.status).toBe(200);
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://kv.example.com");
  });

  // The one failure an operator can act on: it must stay distinguishable from
  // an upstream blip so the console can tell them to provision the store.
  it("returns 501 not_configured when no store is provisioned", async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    const { fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "not_configured" });
    expect(fetcher.mock.calls).toHaveLength(0);
  });

  it("reports a store failure as 502 rather than pretending the room is empty", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 500 })),
    );
    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "store_error" });
  });

  // The phone builds its language picker from this, so a room that says
  // nothing and a room that says something malformed must be distinguishable
  // from a room genuinely broadcasting two languages.
  it("publishes the room's languages with an expiry", async () => {
    const { commands, fetcher } = fakeRedis([HELD]);
    vi.stubGlobal("fetch", fetcher);
    const feeds = [
      { code: "ru", name: "Russian" },
      { code: "et", name: "Estonian" },
    ];
    const res = await POST(request({ action: "publish-feeds", room: ROOM, feeds, host: HOST }));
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
      const res = await POST(request({ action: "publish-feeds", room: ROOM, feeds, host: HOST }));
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
    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));
    expect(res.status).toBe(502);
  });
});

/// On a fixed-code room the code is on a sign by the door, so it cannot be what
/// authorizes the console. These pin the claim that does: first console in
/// holds the room, the same console may come back, nobody else may act as it —
/// and a room nobody has claimed keeps working for consoles that predate this.
describe("room claims", () => {
  it("claims an unheld room with a secret that expires with the room", async () => {
    const { commands, fetcher } = fakeRedis([null, "OK"]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "claim-room", room: ROOM, host: HOST }));

    expect(res.status).toBe(200);
    // NX: first come, first held. EX: a console that vanishes lets go of its
    // code within minutes rather than holding it until somebody clears Redis.
    expect(commands[0]).toEqual(["GETEX", HOST_KEY, "EX", expect.any(Number)]);
    expect(commands[1]).toEqual(["SET", HOST_KEY, expect.stringMatching(new RegExp(`^${HOST}\\.\\d+$`)), "NX", "EX", expect.any(Number)]);
    expect(commands).toHaveLength(2);
  });

  // A console that crashed and came back — or a second tab on the same booth
  // laptop — presents the secret it saved, and must not be told its own room
  // is taken.
  it("lets the holder re-claim its own room, renewing the claim", async () => {
    const { commands, fetcher } = fakeRedis([HELD]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "claim-room", room: ROOM, host: HOST }));

    expect(res.status).toBe(200);
    // Read and renewed in one command.
    expect(commands[0]).toEqual(["GETEX", HOST_KEY, "EX", expect.any(Number)]);
    expect(commands).toHaveLength(1);
  });

  it("refuses a room another console holds, with the status the operator can act on", async () => {
    const { fetcher } = fakeRedis([OTHER_HOST]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "claim-room", room: ROOM, host: HOST }));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "room_taken" });
  });

  // The claim expired in the microseconds between the failed SET and the GET.
  // Telling a console "taken" about a room nobody holds would send an operator
  // to change a printed code for nothing.
  it("tries once more when the previous claim lapsed under it", async () => {
    // GET (free), SET NX (lost a race), GET (lapsed already), SET NX (ours).
    const { fetcher } = fakeRedis([null, null, null, "OK"]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "claim-room", room: ROOM, host: HOST }));
    expect(res.status).toBe(200);
  });

  it("rejects a secret too short to be one, on every action that carries one", async () => {
    const { fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    for (const host of ["", "short", "has spaces in it and is long enough", 42]) {
      for (const action of ["claim-room", "release-room", "pull-offers"]) {
        const res = await POST(request({ action, room: ROOM, host }));
        expect(res.status, `${action} ${String(host)}`).toBe(400);
        expect(await res.json()).toEqual({ error: "bad_host" });
      }
    }
    // Absent is not malformed on the two that need one: it is still refused,
    // but for the missing secret, and still before the store is touched.
    for (const action of ["claim-room", "release-room"]) {
      const res = await POST(request({ action, room: ROOM }));
      expect(await res.json()).toEqual({ error: "bad_host" });
    }
    expect(fetcher.mock.calls).toHaveLength(0);
  });

  // The three things an impostor with the door-sign code could do: empty the
  // room so nobody joins, put their own audio in a congregant's ears, or hand
  // the phones a menu of their choosing.
  it("refuses console actions that present the wrong secret for a held room", async () => {
    const actions: [Record<string, unknown>, string][] = [
      // A poll that presents a secret renews-or-claims in one command; every
      // other look at the claim is a plain GET.
      [{ action: "pull-offers", room: ROOM, host: OTHER_HOST }, "GETEX"],
      [{ action: "answer", room: ROOM, peer: PEER, sdp: "v=0", host: OTHER_HOST }, "GET"],
    ];
    for (const [body, look] of actions) {
      const { commands, fetcher } = fakeRedis([HELD]);
      vi.stubGlobal("fetch", fetcher);
      const res = await POST(request(body));
      expect(res.status, body["action"] as string).toBe(403);
      expect(await res.json()).toEqual({ error: "not_host" });
      // Looked, and touched nothing else.
      expect(commands.map((c) => c[0])).toEqual([look]);
      expect(commands[0]?.[1]).toBe(HOST_KEY);
    }
  });

  it("serves the holder, renewing its claim in the same command that reads it", async () => {
    const { commands, fetcher } = fakeRedis([HELD, [storedOffer()]]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));

    expect(await res.json()).toEqual({ offers: [{ peer: PEER, sdp: "v=0" }] });
    // GETEX reads and pushes the expiry out in one trip — two commands per
    // poll in the steady state where GET + EXPIRE + LPOP was three. The claim
    // lives exactly as long as the console keeps polling.
    expect(commands.map((c) => c[0])).toEqual(["GETEX", "LPOP"]);
    expect(commands[0]).toEqual(["GETEX", HOST_KEY, "EX", expect.any(Number)]);
    expect(commands[0]?.[3]).toBeGreaterThan(0);
  });

  // The claim is carried by the poll, not by claim-room alone: a console whose
  // claim-room was lost to a store blip, or whose claim lapsed during an outage
  // longer than the TTL, takes the room on its first poll rather than running
  // an open room until somebody else asks for it.
  it("takes an unclaimed room on the first poll that presents a secret", async () => {
    const { commands, fetcher } = fakeRedis([null, "OK", [storedOffer()]]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));

    expect(res.status).toBe(200);
    expect(commands.map((c) => c[0])).toEqual(["GETEX", "SET", "LPOP"]);
    // The same NX-with-expiry claim-room would have made.
    expect(commands[1]).toEqual(["SET", HOST_KEY, expect.stringMatching(new RegExp(`^${HOST}\\.\\d+$`)), "NX", "EX", expect.any(Number)]);
  });

  // Two consoles polling an empty room in the same instant: the SET NX decides,
  // and the loser is told so rather than both serving the room.
  it("refuses the poll that lost the race to claim", async () => {
    const { fetcher } = fakeRedis([null, null, OTHER_HOST]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "not_host" });
  });

  it("lets the holder answer and publish", async () => {
    const answer = fakeRedis([HELD]);
    vi.stubGlobal("fetch", answer.fetcher);
    const answered = await POST(
      request({ action: "answer", room: ROOM, peer: PEER, sdp: "v=0", host: HOST }),
    );
    expect(answered.status).toBe(200);
    expect(answer.commands[1]?.[0]).toBe("SET");

    const publish = fakeRedis([HELD]);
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

  // The allowance for consoles from before claims expired on 2026-10-01.
  // Without a secret nobody is the console, whether or not the room is held,
  // and the store is not even asked.
  it("refuses console actions that send no secret, without touching the store", async () => {
    for (const body of [
      { action: "pull-offers", room: ROOM },
      { action: "answer", room: ROOM, peer: PEER, sdp: "v=0" },
      { action: "publish-feeds", room: ROOM, feeds: [{ code: "ru", name: "Russian" }] },
    ]) {
      const { commands, fetcher } = fakeRedis();
      vi.stubGlobal("fetch", fetcher);
      const res = await POST(request(body));
      expect(res.status, body.action).toBe(403);
      expect(await res.json()).toEqual({ error: "not_host" });
      expect(commands).toHaveLength(0);
    }
  });

  // The office laptop rehearsed on the permanent code and stopped; the booth
  // laptop, a different browser with a different secret, goes live minutes
  // later and must not be told the church's own code is somebody else's.
  it("releases the claim when the holder stops", async () => {
    const { commands, fetcher } = fakeRedis([HELD, 1]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "release-room", room: ROOM, host: HOST }));
    expect(await res.json()).toEqual({ ok: true, released: true });
    expect(commands).toEqual([
      ["GET", HOST_KEY],
      ["DEL", HOST_KEY],
    ]);
  });

  it("does not release a claim that is not the caller's", async () => {
    for (const held of [OTHER_HOST, null]) {
      const { commands, fetcher } = fakeRedis([held]);
      vi.stubGlobal("fetch", fetcher);
      const res = await POST(request({ action: "release-room", room: ROOM, host: HOST }));
      // ok, not an error: a console that lost its claim while stopping has
      // nothing to release, and is stopping regardless.
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, released: false });
      expect(commands.map((c) => c[0])).toEqual(["GET"]);
    }
  });

  // The phone side never learns the secret and never needs it.
  it("never asks a phone for a secret", async () => {
    const { commands, fetcher } = fakeRedis([null]);
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-answer", room: ROOM, peer: PEER }));
    expect(res.status).toBe(200);
    // No look at the host key ahead of the answer lookup.
    expect(commands.some((c) => c[1] === HOST_KEY)).toBe(false);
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
  it("counts the verified console's actions in a bucket the phones cannot empty", async () => {
    for (const body of [
      { action: "pull-offers", room: ROOM, host: HOST },
      { action: "answer", room: ROOM, peer: PEER, sdp: "v=0", host: HOST },
      { action: "publish-feeds", room: ROOM, feeds: [{ code: "ru", name: "Russian" }], host: HOST },
    ]) {
      // The room is held by HOST, so the secret verifies; then the count.
      const { commands, fetcher } = fakeRedis([HELD, 1]);
      vi.stubGlobal("fetch", fetcher);
      await POST(request(body, "203.0.113.7"));
      expect(commands[1]?.[0], body.action).toBe("INCR");
      expect(String(commands[1]?.[1]), body.action).toContain("sig:rl:host:203.0.113.7:");
    }
    for (const body of [
      offer,
      { action: "pull-answer", room: ROOM, peer: PEER },
      { action: "feeds", room: ROOM },
      // Made before there is a claim to check against, and one per stop:
      // neither proves anything, so neither counts as the console.
      { action: "claim-room", room: ROOM, host: HOST },
      { action: "release-room", room: ROOM, host: HOST },
    ]) {
      const { commands, fetcher } = fakeRedis([1]);
      vi.stubGlobal("fetch", fetcher);
      await POST(request(body, "203.0.113.7"));
      expect(commands[0]?.[0], body.action).toBe("INCR");
      expect(String(commands[0]?.[1]), body.action).not.toContain(":host:");
    }
  });

  // The bucket follows the proof, not the action name: before this, any client
  // on the church's address could spend the console's bucket by posting
  // "pull-offers" without a secret. Now it spends its own.
  it("counts an unauthenticated console action with the phones", async () => {
    // No secret at all: counted with the phones, then refused.
    const bare = fakeRedis([1]);
    vi.stubGlobal("fetch", bare.fetcher);
    expect((await POST(request({ action: "pull-offers", room: ROOM }, "203.0.113.7"))).status).toBe(403);
    expect(bare.commands[0]?.[0]).toBe("INCR");
    expect(String(bare.commands[0]?.[1])).toContain("sig:rl:203.0.113.7:");
    expect(String(bare.commands[0]?.[1])).not.toContain(":host:");

    // The wrong secret for a held room: counted with the phones, then refused.
    const wrong = fakeRedis([HELD, 1, 1]);
    vi.stubGlobal("fetch", wrong.fetcher);
    const res = await POST(request({ action: "pull-offers", room: ROOM, host: OTHER_HOST }, "203.0.113.7"));
    expect(res.status).toBe(403);
    expect(String(wrong.commands[1]?.[1])).not.toContain(":host:");
  });

  it("keeps serving the console while the phones are over their limit", async () => {
    // The phones' counter is far past the ceiling; the console's is fresh.
    const phones = fakeRedis([9999]);
    vi.stubGlobal("fetch", phones.fetcher);
    expect((await POST(request(offer, "203.0.113.7"))).status).toBe(429);

    const console_ = fakeRedis([HELD, 1, 1, null]);
    vi.stubGlobal("fetch", console_.fetcher);
    expect(
      (await POST(request({ action: "pull-offers", room: ROOM, host: HOST }, "203.0.113.7"))).status,
    ).toBe(200);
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

  // A throttled phone polls nothing until its Retry-After is up, so the mark
  // its last poll left could lapse under a long wait — and the console, back
  // from the restart that caused the storm, would drop the offer of a phone
  // doing exactly as it was told. The refusal marks the phone for the wait.
  it("marks a throttled phone as waiting for the whole of its Retry-After", async () => {
    const { commands, fetcher } = fakeRedis([9999, "OK"]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "pull-answer", room: ROOM, peer: PEER }, "203.0.113.7"));

    expect(res.status).toBe(429);
    const retryAfter = Number(res.headers.get("Retry-After"));
    expect(commands[1]?.slice(0, 4)).toEqual(["SET", `sig:${ROOM}:wait:${PEER}`, "1", "EX"]);
    expect(commands[1]?.[4]).toBe(retryAfter + 45);
    // Only the phone's answer poll earns this; a throttled offer does not.
    const other = fakeRedis([9999]);
    vi.stubGlobal("fetch", other.fetcher);
    await POST(request(offer, "203.0.113.7"));
    expect(other.commands).toHaveLength(1);
  });

  it("still answers 429 when the waiting mark cannot be written", async () => {
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      const command = JSON.parse(String(init?.body)) as unknown[];
      if (command[0] === "INCR") return new Response(JSON.stringify({ result: 9999 }), { status: 200 });
      return new Response("nope", { status: 500 });
    });
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(request({ action: "pull-answer", room: ROOM, peer: PEER }, "203.0.113.7"));
    // A 502 here would read to the phone as a failed join, not a busy minute.
    expect(res.status).toBe(429);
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

/// Relay credentials. Three outside services answer here, so the fetcher
/// routes by URL: Supabase (who is signed in), Cloudflare's TURN API, and the
/// store for everything else.
describe("POST /api/signal — relay", () => {
  const CF = [
    { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] },
    {
      urls: [
        "turn:turn.cloudflare.com:3478?transport=udp",
        "turn:turn.cloudflare.com:53?transport=udp",
        "turns:turn.cloudflare.com:443?transport=tcp",
      ],
      username: "user",
      credential: "pass",
    },
  ];
  const FILTERED = [
    { urls: ["stun:stun.cloudflare.com:3478"] },
    {
      urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"],
      username: "user",
      credential: "pass",
    },
  ];
  const TOKEN = "header.payload.signature-of-a-real-session";
  const ask = (extra: Record<string, unknown> = {}) =>
    request({ action: "ice", room: ROOM, host: HOST, auth: TOKEN, ...extra });

  function routed(
    store: unknown[],
    opts: { turn?: () => Response; user?: () => Response } = {},
  ) {
    const commands: unknown[][] = [];
    const turnCalls: { url: string; init?: RequestInit }[] = [];
    const userCalls: { url: string; init?: RequestInit }[] = [];
    const queue = [...store];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("rtc.live.cloudflare.com")) {
        turnCalls.push({ url, init });
        return (opts.turn ?? ok)();
      }
      if (url.includes("supabase.example.com")) {
        userCalls.push({ url, init });
        return (opts.user ?? (() => memberships(true)))();
      }
      commands.push(JSON.parse(String(init?.body)) as unknown[]);
      return new Response(JSON.stringify({ result: queue.length > 0 ? queue.shift() : "OK" }));
    });
    vi.stubGlobal("fetch", fetcher);
    return { commands, turnCalls, userCalls };
  }

  const ok = () => new Response(JSON.stringify({ iceServers: CF }), { status: 201 });
  /// What PostgREST answers for the caller's own memberships under RLS.
  const memberships = (relayEnabled: boolean) =>
    new Response(JSON.stringify([{ user_id: "user-1", churches: { relay_enabled: relayEnabled } }]));

  beforeEach(() => {
    process.env.CLOUDFLARE_TURN_KEY_ID = "key-id";
    process.env.CLOUDFLARE_TURN_API_TOKEN = "key-token";
    process.env.VITE_SUPABASE_URL = "https://supabase.example.com";
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY = "publishable";
  });
  afterEach(() => {
    delete process.env.CLOUDFLARE_TURN_KEY_ID;
    delete process.env.CLOUDFLARE_TURN_API_TOKEN;
    delete process.env.VITE_SUPABASE_URL;
    delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  });

  it("mints a fresh set for the signed-in holder, cached for the room, without port 53", async () => {
    // GET host (held by us), GET cache (none), INCR account (1), EXPIRE,
    // INCR deployment (1), EXPIRE, SET cache.
    const { commands, turnCalls, userCalls } = routed([HELD, null, 1, 1, 1, 1, "OK"]);
    const res = await POST(ask());
    expect(await res.json()).toEqual({ iceServers: FILTERED });
    expect(commands.map((c) => c[0])).toEqual(["GET", "GET", "INCR", "EXPIRE", "INCR", "EXPIRE", "SET"]);
    expect(commands[6]?.slice(0, 2)).toEqual(["SET", `sig:${ROOM}:ice`]);
    expect(commands[6]?.[4]).toBeLessThan(6 * 3600);
    expect(new Headers(userCalls[0]?.init?.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(userCalls[0]?.url).toContain("/rest/v1/memberships");
    expect(turnCalls[0]?.url).toBe(
      "https://rtc.live.cloudflare.com/v1/turn/keys/key-id/credentials/generate-ice-servers",
    );
    expect(JSON.parse(String(turnCalls[0]?.init?.body))).toEqual({ ttl: 6 * 3600 });
  });

  // Every PAID plan carries the relay; the free trial does not (it bills the
  // owner, and accounts are free). relay_enabled is the hand-set override.
  it("mints for a paying organization without the override, and never for a trial", async () => {
    const paying = routed([HELD, null, 1, 1, 1, 1, "OK"], {
      user: () =>
        new Response(JSON.stringify([{ user_id: "user-1", churches: { relay_enabled: false, paid_access: true } }])),
    });
    expect(await (await POST(ask())).json()).toEqual({ iceServers: FILTERED });
    expect(paying.turnCalls).toHaveLength(1);
    const trial = routed([HELD], {
      user: () =>
        new Response(
          JSON.stringify([{ user_id: "user-1", churches: { relay_enabled: false, paid_access: false, room_access: true } }]),
        ),
    });
    expect(await (await POST(ask())).json()).toEqual({ iceServers: null });
    expect(trial.turnCalls).toHaveLength(0);
  });

  it("reuses the room's cached set rather than minting again", async () => {
    const { turnCalls } = routed([HELD, JSON.stringify(FILTERED)]);
    expect(await (await POST(ask())).json()).toEqual({ iceServers: FILTERED });
    expect(turnCalls).toHaveLength(0);
  });

  // The hole this closes: claiming a free code with a self-minted secret
  // used to be enough. Now the account is checked by Supabase itself.
  it("gives nothing to a holder that is not signed in", async () => {
    for (const auth of [undefined, "short", TOKEN]) {
      const { turnCalls } = routed([HELD], {
        user: () => new Response("{}", { status: 401 }),
      });
      const res = await POST(ask({ auth }));
      expect(await res.json()).toEqual({ iceServers: null });
      expect(turnCalls).toHaveLength(0);
    }
  });

  // Accounts are free and instant, so being signed in proves nothing about who
  // pays. Only an organization the owner switched the relay on for gets it.
  it("gives nothing to a signed-in account whose organization has no relay", async () => {
    for (const user of [
      () => memberships(false),
      () => new Response("[]"),
      () => new Response(JSON.stringify([{ user_id: "user-1", churches: null }])),
    ]) {
      const { commands, turnCalls } = routed([HELD], { user });
      expect(await (await POST(ask())).json()).toEqual({ iceServers: null });
      expect(turnCalls).toHaveLength(0);
      // Turned away before touching the caps, so free accounts cannot drain them.
      expect(commands.map((c) => c[0])).toEqual(["GET"]);
    }
  });

  it("gives nothing to anyone but the room's holder, and nothing to a phone", async () => {
    // Someone else's secret: refused outright.
    const { turnCalls, userCalls } = routed([OTHER_HOST]);
    expect((await POST(ask())).status).toBe(403);
    // No secret (a phone): refused before the store is asked.
    expect((await POST(request({ action: "ice", room: ROOM }))).status).toBe(403);
    // A secret on a room nobody holds: allowed as a console, but not verified.
    routed([null]);
    expect(await (await POST(ask())).json()).toEqual({ iceServers: null });
    expect(turnCalls).toHaveLength(0);
    expect(userCalls).toHaveLength(0);
  });

  it("stops minting for an account past its daily cap", async () => {
    const { turnCalls } = routed([HELD, null, 21]);
    expect(await (await POST(ask())).json()).toEqual({ iceServers: null });
    expect(turnCalls).toHaveLength(0);
  });

  // Accounts are free to make, so the per-account cap alone does not bound a
  // scripted signup loop. The deployment-wide one does.
  it("stops minting for everyone past the deployment's daily cap", async () => {
    const { turnCalls } = routed([HELD, null, 1, 1, 201]);
    expect(await (await POST(ask())).json()).toEqual({ iceServers: null });
    expect(turnCalls).toHaveLength(0);
  });

  it("offers nothing, and asks nobody outside, when no relay is configured", async () => {
    delete process.env.CLOUDFLARE_TURN_KEY_ID;
    const { turnCalls, userCalls } = routed([HELD]);
    expect(await (await POST(ask())).json()).toEqual({ iceServers: null });
    expect(turnCalls).toHaveLength(0);
    expect(userCalls).toHaveLength(0);
  });

  it("falls back to direct connections when the relay service fails", async () => {
    routed([HELD, null, 1, 1, 1, 1], { turn: () => new Response("nope", { status: 500 }) });
    const res = await POST(ask());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ iceServers: null });
  });

  it("puts a deadline on both outside calls", async () => {
    const { turnCalls, userCalls } = routed([HELD, null, 1, 1, 1, 1, "OK"]);
    await POST(ask());
    expect(userCalls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(turnCalls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });
});

/// Opening a phone room is what the plans sell (api/signal.ts, roomAccess):
/// translation on an organization's own key never passes through this server,
/// so the room is where a plan is enforced. Keeping a room already open is
/// never re-checked, so a service in progress cannot be cut off by billing.
describe("plans open rooms", () => {
  const TOKEN = "header.payload.signature-of-a-real-session";
  function routed(store: unknown[], access: () => Response) {
    const commands: unknown[][] = [];
    const accessCalls: string[] = [];
    const queue = [...store];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("supabase.example.com")) {
          accessCalls.push(url);
          return access();
        }
        commands.push(JSON.parse(String(init?.body)) as unknown[]);
        return new Response(JSON.stringify({ result: queue.length > 0 ? queue.shift() : "OK" }));
      }),
    );
    return { commands, accessCalls };
  }
  const rows = (roomAccess: boolean) => () =>
    new Response(JSON.stringify([{ churches: { room_access: roomAccess } }]));

  beforeEach(() => {
    process.env.VITE_SUPABASE_URL = "https://supabase.example.com";
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY = "publishable";
  });
  afterEach(() => {
    delete process.env.VITE_SUPABASE_URL;
    delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  });

  it("opens a free room for an organization with a plan, asking with the caller's token", async () => {
    const { commands, accessCalls } = routed([null, "OK"], rows(true));
    const res = await POST(request({ action: "claim-room", room: ROOM, host: HOST, auth: TOKEN }));
    expect(res.status).toBe(200);
    expect(accessCalls[0]).toContain("room_access");
    expect(commands.map((c) => c[0])).toEqual(["GETEX", "SET"]);
  });

  it("refuses a free room to an organization without one, and to no sign-in at all", async () => {
    const { commands } = routed([null], rows(false));
    const res = await POST(request({ action: "claim-room", room: ROOM, host: HOST, auth: TOKEN }));
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: "no_plan" });
    expect(commands.map((c) => c[0])).toEqual(["GETEX"]);

    routed([null], rows(true));
    const anon = await POST(request({ action: "claim-room", room: ROOM, host: HOST }));
    expect(anon.status).toBe(401);
    expect(await anon.json()).toEqual({ error: "not_signed_in" });

    routed([null], () => new Response("{}", { status: 401 }));
    expect((await POST(request({ action: "claim-room", room: ROOM, host: HOST, auth: TOKEN }))).status).toBe(401);
  });

  // The poll takes a free room too (checkHost), so it is gated the same way —
  // or a console could skip claim-room and simply start polling.
  it("refuses to let the poll take a free room without a plan", async () => {
    // Rate counting happens after the check, so the store sees only GETEX.
    const { commands } = routed([null], rows(false));
    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST, auth: TOKEN }));
    expect(res.status).toBe(402);
    expect(commands.map((c) => c[0])).toEqual(["GETEX"]);
  });

  it("keeps a room already held without asking about the plan again", async () => {
    const { accessCalls } = routed([HELD], rows(false));
    expect((await POST(request({ action: "claim-room", room: ROOM, host: HOST }))).status).toBe(200);
    const poll = routed([HELD], rows(false));
    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));
    expect(res.status).toBe(200);
    expect(accessCalls).toHaveLength(0);
    expect(poll.accessCalls).toHaveLength(0);
  });

  // fetch() throws on a header value it cannot encode, and a throw is the
  // outage branch, which says yes. So a token must look like one first.
  it("refuses a token that could not even be sent, rather than reading it as an outage", async () => {
    for (const auth of ["€".repeat(25), "a.b.c\nInjected: x", "not a jwt at all, but long enough"]) {
      const { accessCalls } = routed([null, "OK"], rows(true));
      const res = await POST(request({ action: "claim-room", room: ROOM, host: HOST, auth }));
      expect(res.status).toBe(401);
      expect(accessCalls).toHaveLength(0);
    }
  });

  // A held room is not held forever on one check: past twelve hours the plan
  // is asked again, so a console left polling cannot outlive a trial.
  it("asks about the plan again once a held room has gone twelve hours unchecked", async () => {
    const old = `${HOST}.${Math.floor(Date.now() / 1000) - 13 * 3600}`;
    const lapsed = routed([old], rows(false));
    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST, auth: TOKEN }));
    expect(res.status).toBe(402);
    expect(lapsed.accessCalls).toHaveLength(1);

    const renewed = routed([old, "OK", []], rows(true));
    expect((await POST(request({ action: "pull-offers", room: ROOM, host: HOST, auth: TOKEN }))).status).toBe(200);
    expect(renewed.commands[1]).toEqual(["EVAL", expect.stringContaining("GET"), 1, HOST_KEY, expect.any(String), expect.stringMatching(/\.\d+$/)]);
  });

  // A laptop that slept comes back with a stale sign-in; it gets an hour to
  // refresh before the re-check refuses it.
  it("gives a stale sign-in an hour at the re-check, then refuses", async () => {
    const at = (h: number) => `${HOST}.${Math.floor(Date.now() / 1000) - h * 3600}`;
    routed([at(12.5)], () => new Response("{}", { status: 401 }));
    expect((await POST(request({ action: "pull-offers", room: ROOM, host: HOST, auth: TOKEN }))).status).toBe(200);
    routed([at(13.5)], () => new Response("{}", { status: 401 }));
    expect((await POST(request({ action: "pull-offers", room: ROOM, host: HOST, auth: TOKEN }))).status).toBe(401);
  });

  it("starts the clock on a claim made before claims were stamped", async () => {
    const { commands, accessCalls } = routed([HOST, "OK", []], rows(false));
    expect((await POST(request({ action: "pull-offers", room: ROOM, host: HOST }))).status).toBe(200);
    expect(commands[1]).toEqual(["EVAL", expect.stringContaining("GET"), 1, HOST_KEY, expect.any(String), expect.stringMatching(new RegExp(`^${HOST}\\.\\d+$`))]);
    expect(accessCalls).toHaveLength(0);
  });

  // Our outage must not be what refuses an event its room.
  it("opens the room when Supabase cannot answer", async () => {
    routed([null, "OK"], () => new Response("down", { status: 503 }));
    expect((await POST(request({ action: "claim-room", room: ROOM, host: HOST, auth: TOKEN }))).status).toBe(200);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("supabase.example.com")) throw new Error("timeout");
        return new Response(JSON.stringify({ result: url.includes("redis") ? null : "OK" }));
      }),
    );
    const { commands } = routed([null, "OK"], () => {
      throw new Error("timeout");
    });
    expect((await POST(request({ action: "claim-room", room: ROOM, host: HOST, auth: TOKEN }))).status).toBe(200);
    expect(commands.map((c) => c[0])).toEqual(["GETEX", "SET"]);
  });
});

/// A permanent code belongs to the organization that bound it
/// (supabase/migrations/20261111110000_room_code_binding.sql). The server asks
/// `room_code_status` with the caller's own token before anyone TAKES a room.
describe("bound room codes", () => {
  const TOKEN = "header.payload.signature-of-a-real-session";
  const OTHER = "o".repeat(32);
  /// Supabase answers the plan question with `plan` and the ownership
  /// question with `status` (a Response factory, or the bare answer).
  function routed(store: unknown[], status: string | (() => Response), plan = true) {
    const commands: unknown[][] = [];
    const statusCalls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
    const queue = [...store];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/rpc/room_code_status")) {
          statusCalls.push({
            url,
            body: JSON.parse(String(init?.body)) as Record<string, unknown>,
            headers: init?.headers as Record<string, string>,
          });
          return typeof status === "string" ? new Response(JSON.stringify(status)) : status();
        }
        if (url.includes("supabase.example.com")) {
          return new Response(JSON.stringify([{ churches: { room_access: plan } }]));
        }
        commands.push(JSON.parse(String(init?.body)) as unknown[]);
        return new Response(JSON.stringify({ result: queue.length > 0 ? queue.shift() : "OK" }));
      }),
    );
    return { commands, statusCalls };
  }
  const claim = (extra: Record<string, unknown> = {}) =>
    POST(request({ action: "claim-room", room: ROOM, host: HOST, auth: TOKEN, ...extra }));
  const poll = (extra: Record<string, unknown> = {}) =>
    POST(request({ action: "pull-offers", room: ROOM, host: HOST, auth: TOKEN, ...extra }));
  const stamp = () => Math.floor(Date.now() / 1000);
  const CONFIRMED = new RegExp(`^${HOST}\\.\\d+$`);
  const UNCONFIRMED = new RegExp(`^${HOST}\\.\\d+\\.u\\d+\\.\\d+$`);
  /// Every way Supabase can fail to answer the ownership question.
  const noAnswer: (() => Response)[] = [
    () => new Response("down", { status: 503 }),
    () => new Response(JSON.stringify({ code: "PGRST202" }), { status: 404 }),
    () => new Response("{}", { status: 403 }),
    () => new Response("{}", { status: 429 }),
    () => new Response("not json"),
    () => new Response(JSON.stringify("something else")),
    () => {
      throw new Error("timeout");
    },
  ];

  beforeEach(() => {
    process.env.VITE_SUPABASE_URL = "https://supabase.example.com";
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY = "publishable";
  });
  afterEach(() => {
    delete process.env.VITE_SUPABASE_URL;
    delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  });

  // The finding: a stranger who read the sign opens the room while the
  // church's console is offline.
  it("refuses a free room whose code is bound to another organization", async () => {
    const { commands, statusCalls } = routed([null], "taken");
    const res = await claim();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "room_bound" });
    // Nothing was written: the room is still free for its owner.
    expect(commands.map((c) => c[0])).toEqual(["GETEX"]);
    // Asked about THIS code, as THIS caller, as of now.
    expect(statusCalls[0]?.body).toEqual({ room_code: ROOM });
    expect(statusCalls[0]?.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
  });

  // The poll takes a free room too, so skipping claim-room must not be a way in.
  it("refuses to let the poll take a code bound to another organization", async () => {
    const { commands } = routed([null], "taken");
    const res = await poll();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "room_bound" });
    expect(commands.map((c) => c[0])).toEqual(["GETEX"]);
  });

  // Its own code, and every random per-session code (no record, no owner).
  it("opens a code that is the caller's own, or nobody's, as a settled claim", async () => {
    for (const status of ["yours", "free"]) {
      const viaClaim = routed([null, "OK"], status);
      expect((await claim()).status).toBe(200);
      expect(viaClaim.commands[1]).toEqual(["SET", HOST_KEY, expect.stringMatching(CONFIRMED), "NX", "EX", 180]);
      const viaPoll = routed([null, "OK", []], status);
      expect((await poll()).status).toBe(200);
      expect(viaPoll.commands[1]?.[2]).toMatch(CONFIRMED);
    }
  });

  it("still needs a plan for a code that is the caller's own", async () => {
    const { commands } = routed([null], "yours", false);
    expect((await claim()).status).toBe(402);
    expect(commands.map((c) => c[0])).toEqual(["GETEX"]);
  });

  // A binding never displaces an open room. Anyone signed in can bind an
  // unbound code — the random code on a church's screen right now — so
  // "bound to the caller" must not be a way to take a room somebody holds.
  // It is also what keeps a church's second laptop from evicting its first.
  it("never takes a held room from another console, whoever the code is bound to", async () => {
    for (const status of ["yours", "free", "taken"]) {
      for (const held of [`${OTHER}.${stamp()}`, `${OTHER}.${stamp()}.u${stamp()}.${stamp()}`, OTHER]) {
        const viaClaim = routed([held], status);
        const res = await claim();
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: "room_taken" });
        expect(viaClaim.commands.map((c) => c[0])).toEqual(["GETEX"]);
        expect(viaClaim.statusCalls).toHaveLength(0);

        const viaPoll = routed([held], status);
        expect((await poll()).status).toBe(403);
        expect(viaPoll.commands.map((c) => c[0])).toEqual(["GETEX"]);
      }
    }
  });

  // ...and a console that holds its room is not asked whose the code is: a
  // stranger binding a live code changes nothing for the console using it.
  it("does not ask a settled holder about its code again, even at the plan re-check", async () => {
    const fresh = routed([`${HOST}.${stamp()}`, []], "taken");
    expect((await poll()).status).toBe(200);
    expect(fresh.statusCalls).toHaveLength(0);

    const old = routed([`${HOST}.${stamp() - 13 * 3600}`, "OK", []], "taken");
    expect((await poll()).status).toBe(200);
    expect(old.statusCalls).toHaveLength(0);
    expect(old.commands[1]?.[5]).toMatch(CONFIRMED);
  });

  // Our outage — or a database that does not have the function yet, or one
  // whose grants went wrong — must not close a church's room. The room opens,
  // marked as taken without an answer.
  it("opens the room when the ownership question cannot be answered, and marks it unconfirmed", async () => {
    for (const down of noAnswer) {
      const { commands } = routed([null, "OK"], down);
      expect((await claim()).status).toBe(200);
      expect(commands[1]?.[2]).toMatch(UNCONFIRMED);
      const viaPoll = routed([null, "OK", []], down);
      expect((await poll()).status).toBe(200);
      expect(viaPoll.commands[1]?.[2]).toMatch(UNCONFIRMED);
    }
  });

  describe("a room taken without an answer", () => {
    const taken = (agoTaken: number, agoAsked = agoTaken, agoPlan = agoTaken) =>
      `${HOST}.${stamp() - agoPlan}.u${stamp() - agoTaken}.${stamp() - agoAsked}`;

    it("is left alone for two minutes", async () => {
      const { statusCalls } = routed([taken(100), []], "taken");
      expect((await poll()).status).toBe(200);
      expect(statusCalls).toHaveLength(0);
    });

    // The stranger who got in during an outage: found out within minutes, and
    // the claim is dropped so the organization's own console finds it free.
    it("is given up once the code turns out to have been another organization's", async () => {
      const held = taken(130);
      for (const ask of [poll, claim]) {
        const { commands, statusCalls } = routed([held, 1], "taken");
        const res = await ask();
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: "room_bound" });
        expect(commands[1]).toEqual(["EVAL", expect.stringContaining("'DEL'"), 1, HOST_KEY, held]);
        // Asked as of when the room was TAKEN: a code bound since is not grounds.
        expect(statusCalls[0]?.body).toEqual({
          room_code: ROOM,
          taken_at: new Date(Number(/\.u(\d+)\./.exec(held)![1]) * 1000).toISOString(),
        });
      }
    });

    it("settles once the code is confirmed the caller's own or nobody's", async () => {
      for (const status of ["yours", "free"]) {
        const held = taken(130);
        const { commands } = routed([held, "OK", []], status);
        expect((await poll()).status).toBe(200);
        expect(commands[1]).toEqual(["EVAL", expect.stringContaining("KEEPTTL"), 1, HOST_KEY, held, expect.stringMatching(CONFIRMED)]);
      }
    });

    it("stays open and is asked again while there is still no answer", async () => {
      for (const down of noAnswer) {
        const held = taken(130);
        const { commands } = routed([held, "OK", []], down);
        expect((await poll()).status).toBe(200);
        const rewritten = String(commands[1]?.[5]);
        expect(rewritten).toMatch(UNCONFIRMED);
        // Same take time, a new asked time: not asked again for two minutes.
        expect(/\.u(\d+)\./.exec(rewritten)![1]).toBe(/\.u(\d+)\./.exec(held)![1]);
        expect(Number(rewritten.split(".")[3])).toBeGreaterThanOrEqual(stamp() - 2);
      }
    });

    // Presenting a token Supabase rejects must not be a way to never be asked.
    it("tolerates a rejected sign-in for ten minutes, then gives the room up", async () => {
      const unauthorized = () => new Response("{}", { status: 401 });
      const early = routed([taken(300, 130), "OK", []], unauthorized);
      expect((await poll()).status).toBe(200);
      expect(String(early.commands[1]?.[5])).toMatch(UNCONFIRMED);

      const held = taken(700, 130);
      const late = routed([held, 1], unauthorized);
      const res = await poll();
      expect(res.status).toBe(401);
      expect(late.commands[1]).toEqual(["EVAL", expect.stringContaining("'DEL'"), 1, HOST_KEY, held]);

      // No token at all is the same as a rejected one.
      const none = routed([held, 1], "yours");
      expect((await poll({ auth: undefined })).status).toBe(401);
      expect(none.statusCalls).toHaveLength(0);
    });

    it("keeps its mark through the plan re-check", async () => {
      const held = taken(13 * 3600, 60, 13 * 3600);
      const { commands } = routed([held, "OK", []], "taken");
      expect((await poll()).status).toBe(200);
      expect(commands[1]?.[4]).toBe(held);
      expect(String(commands[1]?.[5])).toMatch(UNCONFIRMED);
    });
  });

  it("does not give the benefit of the doubt to a sign-in Supabase rejects when taking a room", async () => {
    const { commands } = routed([null], () => new Response("{}", { status: 401 }));
    expect((await claim()).status).toBe(401);
    expect(commands.map((c) => c[0])).toEqual(["GETEX"]);
  });

  it("asks nothing on a deployment with no accounts, and has nothing to ask later", async () => {
    delete process.env.VITE_SUPABASE_URL;
    const { commands, statusCalls } = routed([null, "OK"], "taken");
    expect((await POST(request({ action: "claim-room", room: ROOM, host: HOST }))).status).toBe(200);
    expect(statusCalls).toHaveLength(0);
    expect(commands[1]?.[2]).toMatch(CONFIRMED);
  });
});
