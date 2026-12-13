/// <reference types="vite/client" />
// vite/client: the console menu test below imports web code that reads import.meta.env.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { POST } from "./signal";
import { GEMINI_TARGETS } from "../web/src/lib/geminiLive";
import { listenerMenu } from "../web/src/lib/onDemand";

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
    // Within the limit in characters, three times over it in bytes.
    const wide = await POST(
      request({ action: "offer", room: ROOM, peer: PEER, sdp: "€".repeat(64 * 1024) }),
    );
    expect(await wide.json()).toEqual({ error: "bad_sdp" });
    // Within it in bytes too, six times over it once escaped into JSON.
    const escaped = await POST(
      request({ action: "offer", room: ROOM, peer: PEER, sdp: "\u0001".repeat(64 * 1024) }),
    );
    expect(await escaped.json()).toEqual({ error: "bad_sdp" });
    expect(fetcher.mock.calls).toHaveLength(0);
  });

  it("accepts an SDP of exactly the limit in bytes", async () => {
    const { fetcher } = fakeRedis();
    vi.stubGlobal("fetch", fetcher);
    const res = await POST(
      request({ action: "offer", room: ROOM, peer: PEER, sdp: "x".repeat(64 * 1024) }),
    );
    expect(res.status).toBe(200);
    // A real SDP's line endings are escaped in the store and still fit.
    const lines = await POST(
      request({ action: "offer", room: ROOM, peer: PEER, sdp: "a=candidate:1 1 udp 2 192.0.2.1 9 typ host\r\n".repeat(200) }),
    );
    expect(lines.status).toBe(200);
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
      Array.from({ length: 97 }, () => ({ code: "ru", name: "Russian" })),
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

  // The console publishes every language a phone may request. If that menu
  // ever outgrew MAX_FEEDS the whole publish would be refused, and every phone
  // would read "this event hasn't started yet" mid-service.
  it("accepts the console's full on-request menu", async () => {
    const { fetcher } = fakeRedis([HELD]);
    vi.stubGlobal("fetch", fetcher);
    const feeds = listenerMenu({ live: [{ code: "et", name: "Estonian" }], speakable: GEMINI_TARGETS, headroom: 1 });
    expect(feeds.length).toBe(GEMINI_TARGETS.length);
    const res = await POST(request({ action: "publish-feeds", room: ROOM, feeds, host: HOST }));
    expect(res.status).toBe(200);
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
    // And a longer-lived note of which console took it (see bind-room).
    // Written only if no OTHER console's note is there: grabbing a room
    // while its console is away must not make the grabber "its console".
    expect(commands[2]).toEqual(["EVAL", expect.stringMatching(/was == false or was == ARGV\[1\]/), 1, `sig:${ROOM}:was`, HOST, 13 * 3600]);
    expect(commands).toHaveLength(3);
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
    const { commands, fetcher } = fakeRedis([null, "OK", "OK", [storedOffer()]]);
    vi.stubGlobal("fetch", fetcher);

    const res = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));

    expect(res.status).toBe(200);
    expect(commands.map((c) => c[0])).toEqual(["GETEX", "SET", "EVAL", "LPOP"]);
    expect(((await res.json()) as { offers: unknown[] }).offers).toHaveLength(1);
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

  it("honors SIGNAL_RATE_LIMIT_MAX and ignores a value that is not a positive integer", async () => {
    process.env.SIGNAL_RATE_LIMIT_MAX = "2";
    try {
      const over = fakeRedis([3]);
      vi.stubGlobal("fetch", over.fetcher);
      expect((await POST(request(offer, "203.0.113.7"))).status).toBe(429);
    } finally {
      delete process.env.SIGNAL_RATE_LIMIT_MAX;
    }

    // 2400 is the default ceiling, so a count of 2400 is still allowed. A
    // garbage override must not shrink that.
    process.env.SIGNAL_RATE_LIMIT_MAX = "nope";
    try {
      const underDefault = fakeRedis([2400]);
      vi.stubGlobal("fetch", underDefault.fetcher);
      expect((await POST(request(offer, "203.0.113.7"))).status).toBe(200);
    } finally {
      delete process.env.SIGNAL_RATE_LIMIT_MAX;
    }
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

  it("mints a fresh set for a signed-in holder, cached for the room, without port 53", async () => {
    // GET host (held by us), GET cache (none), INCR account (1), EXPIRE,
    // INCR paid tier (1), EXPIRE, SET cache.
    const { commands, turnCalls, userCalls } = routed([HELD, null, 1, 1, 1, 1, "OK"]);
    const res = await POST(ask());
    expect(await res.json()).toEqual({ iceServers: FILTERED });
    expect(commands.map((c) => c[0])).toEqual([
      "GET",
      "GET",
      "INCR",
      "EXPIRE",
      "INCR",
      "EXPIRE",
      "SET",
    ]);
    expect(commands[2]).toEqual(["INCR", expect.stringMatching(/^sig:icecap:user-1:/)]);
    expect(commands[4]).toEqual(["INCR", expect.stringMatching(/^sig:icecap:paid:/)]);
    expect(commands[6]?.slice(0, 2)).toEqual(["SET", `sig:${ROOM}:ice`]);
    expect(commands[6]?.[4]).toBeLessThan(6 * 3600);
    expect(new Headers(userCalls[0]?.init?.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(userCalls[0]?.url).toContain("/rest/v1/memberships");
    expect(turnCalls[0]?.url).toBe(
      "https://rtc.live.cloudflare.com/v1/turn/keys/key-id/credentials/generate-ice-servers",
    );
    expect(JSON.parse(String(turnCalls[0]?.init?.body))).toEqual({ ttl: 6 * 3600 });
  });

  it("mints for a trial organization under a separate trial cap, and never for an expired account", async () => {
    process.env.VITE_BILLING_ENABLED = "true";
    onTestFinished(() => {
      delete process.env.VITE_BILLING_ENABLED;
    });
    const trial = routed([HELD, null, 1, 1, 1, 1, "OK"], {
      user: () =>
        new Response(
          JSON.stringify([{ user_id: "user-2", churches: { relay_enabled: false, paid_access: false, room_access: true } }]),
        ),
    });
    expect(await (await POST(ask())).json()).toEqual({ iceServers: FILTERED });
    expect(trial.turnCalls).toHaveLength(1);
    expect(trial.commands[2]).toEqual(["INCR", expect.stringMatching(/^sig:icecap:user-2:/)]);
    expect(trial.commands[4]).toEqual(["INCR", expect.stringMatching(/^sig:icecap:trial:/)]);

    const expired = routed([HELD], {
      user: () =>
        new Response(
          JSON.stringify([{ user_id: "user-3", churches: { relay_enabled: false, paid_access: false, room_access: false } }]),
        ),
    });
    expect(await (await POST(ask())).json()).toEqual({ iceServers: null });
    expect(expired.turnCalls).toHaveLength(0);
  });

  it("with billing off (the default), mints for any member, in the trial bucket", async () => {
    delete process.env.VITE_BILLING_ENABLED;
    const member = routed([HELD, null, 1, 1, 1, 1, "OK"], {
      user: () =>
        new Response(
          JSON.stringify([{ user_id: "user-4", churches: { relay_enabled: false, paid_access: false, room_access: false } }]),
        ),
    });
    expect(await (await POST(ask())).json()).toEqual({ iceServers: FILTERED });
    expect(member.turnCalls).toHaveLength(1);
    expect(member.commands[2]).toEqual(["INCR", expect.stringMatching(/^sig:icecap:user-4:/)]);
    expect(member.commands[4]).toEqual(["INCR", expect.stringMatching(/^sig:icecap:trial:/)]);

    // Still nobody without a membership.
    const nobody = routed([HELD, null], { user: () => new Response("[]") });
    expect(await (await POST(ask())).json()).toEqual({ iceServers: null });
    expect(nobody.turnCalls).toHaveLength(0);
  });

  it("fails closed when signed out or Supabase is unreachable on a configured deployment", async () => {
    for (const auth of [undefined, "short", TOKEN]) {
      const { turnCalls } = routed([HELD], {
        user: () => new Response("{}", { status: 503 }),
      });
      const res = await POST(ask({ auth }));
      expect(await res.json()).toEqual({ iceServers: null });
      expect(turnCalls).toHaveLength(0);
    }
  });

  it("allows self-hosted deployments without Supabase to mint without sign-in", async () => {
    delete process.env.VITE_SUPABASE_URL;
    delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
    const { turnCalls, userCalls } = routed([HELD, null, 1, 1, 1, 1, "OK"]);
    expect(await (await POST(ask({ auth: undefined }))).json()).toEqual({ iceServers: FILTERED });
    expect(userCalls).toHaveLength(0);
    expect(turnCalls).toHaveLength(1);
  });

  it("reuses the room's cached set rather than minting again", async () => {
    const { turnCalls } = routed([HELD, JSON.stringify(FILTERED)]);
    expect(await (await POST(ask())).json()).toEqual({ iceServers: FILTERED });
    expect(turnCalls).toHaveLength(0);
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

  it("stops minting for an account at its daily cap and rolls back the overshoot", async () => {
    const { commands, turnCalls } = routed([HELD, null, 21, 19]);
    expect(await (await POST(ask())).json()).toEqual({ iceServers: null });
    expect(turnCalls).toHaveLength(0);
    expect(commands.map((c) => c[0])).toEqual(["GET", "GET", "INCR", "DECR"]);
  });

  // Separate tier caps ensure trial traffic can never exhaust the relay for paid orgs.
  it("stops minting past the tier daily cap and rolls back both counters", async () => {
    const { commands, turnCalls } = routed([HELD, null, 1, 1, 1001, 0, 999]);
    expect(await (await POST(ask())).json()).toEqual({ iceServers: null });
    expect(turnCalls).toHaveLength(0);
    expect(commands.map((c) => c[0])).toEqual(["GET", "GET", "INCR", "EXPIRE", "INCR", "DECR", "DECR"]);
  });

  it("offers nothing, and asks nobody outside, when no relay is configured", async () => {
    delete process.env.CLOUDFLARE_TURN_KEY_ID;
    const { turnCalls, userCalls } = routed([HELD]);
    expect(await (await POST(ask())).json()).toEqual({ iceServers: null });
    expect(turnCalls).toHaveLength(0);
    expect(userCalls).toHaveLength(0);
  });

  it("falls back to direct connections when the relay service fails and rolls back daily quota", async () => {
    const { commands } = routed([HELD, null, 1, 1, 1, 1, 0, 0], {
      turn: () => new Response("nope", { status: 500 }),
    });
    const res = await POST(ask());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ iceServers: null });
    // Failed Cloudflare calls roll back both daily counters so outages never lock anyone out.
    expect(commands.map((c) => c[0])).toEqual(["GET", "GET", "INCR", "EXPIRE", "INCR", "EXPIRE", "DECR", "DECR"]);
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
    process.env.VITE_BILLING_ENABLED = "true";
  });
  afterEach(() => {
    delete process.env.VITE_SUPABASE_URL;
    delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
    delete process.env.VITE_BILLING_ENABLED;
  });

  it("opens a free room for an organization with a plan, asking with the caller's token", async () => {
    const { commands, accessCalls } = routed([null, "OK"], rows(true));
    const res = await POST(request({ action: "claim-room", room: ROOM, host: HOST, auth: TOKEN }));
    expect(res.status).toBe(200);
    expect(accessCalls.some((u) => u.includes("room_access"))).toBe(true);
    expect(commands.map((c) => c[0])).toEqual(["GETEX", "SET", "EVAL"]);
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

  it("with billing off (the default), opens a free room for any signed-in member, plan or not", async () => {
    delete process.env.VITE_BILLING_ENABLED;
    const { commands, accessCalls } = routed([null, "OK"], () => new Response(JSON.stringify([{ church_id: "c1" }])));
    const res = await POST(request({ action: "claim-room", room: ROOM, host: HOST, auth: TOKEN }));
    expect(res.status).toBe(200);
    expect(accessCalls.some((u) => u.includes("select=church_id"))).toBe(true);
    expect(accessCalls.some((u) => u.includes("room_access"))).toBe(false);
    expect(commands.map((c) => c[0])).toEqual(["GETEX", "SET", "EVAL"]);

    // A sign-in is still needed where there are accounts, and so is an organization.
    routed([null], () => new Response("[]"));
    expect((await POST(request({ action: "claim-room", room: ROOM, host: HOST }))).status).toBe(401);
    routed([null], () => new Response("[]"));
    const none = await POST(request({ action: "claim-room", room: ROOM, host: HOST, auth: TOKEN }));
    expect(none.status).toBe(402);
    expect(await none.json()).toEqual({ error: "no_plan" });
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
    expect(lapsed.accessCalls.filter((u) => u.includes("room_access"))).toHaveLength(1);

    const renewed = routed([old, "OK", []], rows(true));
    expect((await POST(request({ action: "pull-offers", room: ROOM, host: HOST, auth: TOKEN }))).status).toBe(200);
    expect(renewed.commands[1]).toEqual(["EVAL", expect.stringContaining("GET"), 1, HOST_KEY, expect.any(String), expect.stringMatching(/\.\d+$/)]);
  });

  // A laptop that slept comes back with a stale sign-in; it gets an hour to
  // refresh before the re-check refuses it.
  it("gives a stale sign-in an hour at the re-check, then refuses", async () => {
    // Even stamps: a room vouched for when it was taken (see claimValue).
    const at = (h: number) => `${HOST}.${(Math.floor(Date.now() / 1000) - h * 3600) & ~1}`;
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
    expect(commands.map((c) => c[0])).toEqual(["GETEX", "SET", "EVAL"]);
  });
});

/// A permanent code belongs to the organization that bound it
/// (supabase/migrations/20261111110000_room_code_binding.sql). The server asks
/// `room_code_status` with the caller's own token before anyone TAKES a room.
describe("bound room codes", () => {
  /// A token shaped like a real one, naming user MEMBER.
  const MEMBER = "11111111-2222-3333-4444-555555555555";
  const TOKEN = `header.${Buffer.from(JSON.stringify({ sub: MEMBER })).toString("base64url")}.signature`;
  const CHURCH = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const OTHER = "o".repeat(32);
  const WAS_KEY = `sig:${ROOM}:was`;
  type Call = { url: string; body: Record<string, unknown>; headers: Record<string, string> };
  /// Supabase answers the plan question with `plan`, the ownership question
  /// with `status` and the service-role bind with `bind` (each a Response
  /// factory or the bare answer). Everything else is Redis, from `store`.
  function routed(
    store: unknown[],
    status: string | (() => Response),
    options: { plan?: boolean; bind?: string | (() => Response) } = {},
  ) {
    const commands: unknown[][] = [];
    const statusCalls: Call[] = [];
    const bindCalls: Call[] = [];
    const queue = [...store];
    const call = (url: string, init?: RequestInit): Call => ({
      url,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      headers: init?.headers as Record<string, string>,
    });
    const answer = (a: string | (() => Response)) => (typeof a === "string" ? new Response(JSON.stringify(a)) : a());
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/rpc/room_code_status")) {
          statusCalls.push(call(url, init));
          return answer(status);
        }
        if (url.includes("/rpc/bind_room_code")) {
          bindCalls.push(call(url, init));
          return answer(options.bind ?? "bound");
        }
        if (url.includes("supabase.example.com")) {
          return new Response(JSON.stringify([{ churches: { room_access: options.plan ?? true } }]));
        }
        commands.push(JSON.parse(String(init?.body)) as unknown[]);
        return new Response(JSON.stringify({ result: queue.length > 0 ? queue.shift() : "OK" }));
      }),
    );
    return { commands, statusCalls, bindCalls };
  }
  const claim = (extra: Record<string, unknown> = {}) =>
    POST(request({ action: "claim-room", room: ROOM, host: HOST, auth: TOKEN, ...extra }));
  const poll = (extra: Record<string, unknown> = {}) =>
    POST(request({ action: "pull-offers", room: ROOM, host: HOST, auth: TOKEN, ...extra }));
  const bind = (extra: Record<string, unknown> = {}) =>
    POST(request({ action: "bind-room", room: ROOM, host: HOST, auth: TOKEN, church: CHURCH, ...extra }));
  const stamp = () => Math.floor(Date.now() / 1000);
  const stampOf = (claimValue: unknown) => Number(String(claimValue).split(".")[1]);
  /// A claim checked just now is good for twelve hours; one made without an
  /// answer is back-dated so it comes due in two minutes.
  const dueIn = (claimValue: unknown) => stampOf(claimValue) + 12 * 3600 - stamp();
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
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.VITE_SUPABASE_URL = "https://supabase.example.com";
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY = "publishable";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_service";
    process.env.VITE_BILLING_ENABLED = "true";
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    delete process.env.VITE_SUPABASE_URL;
    delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.VITE_BILLING_ENABLED;
    warn.mockRestore();
  });

  describe("taking a room", () => {
    // The finding: a stranger who read the sign opens the room while the
    // church's console is offline.
    it("refuses a free room whose code is bound to another organization", async () => {
      const { commands, statusCalls } = routed([null], "taken");
      const res = await claim();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "room_bound" });
      // Nothing was written: the room is still free for its owner.
      expect(commands.map((c) => c[0])).toEqual(["GETEX"]);
      // Asked about THIS code, as THIS caller.
      expect(statusCalls[0]?.body).toEqual({ room_code: ROOM });
      expect(statusCalls[0]?.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
      expect(statusCalls[0]?.headers["apikey"]).toBe("publishable");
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
    it("opens a code that is the caller's own, or nobody's, for the full twelve hours", async () => {
      for (const status of ["yours", "free"]) {
        const viaClaim = routed([null, "OK"], status);
        expect((await claim()).status).toBe(200);
        expect(viaClaim.commands[1]).toEqual(["SET", HOST_KEY, expect.any(String), "NX", "EX", 180]);
        expect(dueIn(viaClaim.commands[1]?.[2])).toBeGreaterThan(12 * 3600 - 5);
        const viaPoll = routed([null, "OK", "OK", []], status);
        expect((await poll()).status).toBe(200);
        expect(dueIn(viaPoll.commands[1]?.[2])).toBeGreaterThan(12 * 3600 - 5);
      }
      expect(warn).not.toHaveBeenCalled();
    });

    // Checked before the plan: an account whose trial has run out must hear
    // "not yours", and at a re-check must lose the claim (a plan that ended
    // keeps its room; somebody else's code does not).
    it("refuses another organization's code as such even to an account with no plan", async () => {
      const taking = routed([null], "taken", { plan: false });
      const res = await claim();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "room_bound" });
      expect(taking.commands.map((c) => c[0])).toEqual(["GETEX"]);

      const held = `${HOST}.${(stamp() - 12 * 3600 - 5) | 1}`;
      const recheck = routed([held, 1], "taken", { plan: false });
      expect((await poll()).status).toBe(409);
      expect(recheck.commands[1]).toEqual(["EVAL", expect.stringContaining("'DEL'"), 1, HOST_KEY, held]);
    });

    it("still needs a plan for a code that is the caller's own", async () => {
      const { commands } = routed([null], "yours", { plan: false });
      expect((await claim()).status).toBe(402);
      expect(commands.map((c) => c[0])).toEqual(["GETEX"]);
    });

    // A held room is its holder's, whoever asks and whoever the code is
    // bound to: this is what keeps a church's second laptop — or a stranger
    // who has somehow bound the code — from evicting the console in use.
    it("never takes a held room from another console, whoever the code is bound to", async () => {
      for (const status of ["yours", "free", "taken"]) {
        for (const held of [`${OTHER}.${stamp()}`, OTHER]) {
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

    it("does not ask a holder about its code inside the twelve hours", async () => {
      const { statusCalls } = routed([`${HOST}.${stamp() - 3600}`, []], "taken");
      expect((await poll()).status).toBe(200);
      expect(statusCalls).toHaveLength(0);
    });

    it("does not give the benefit of the doubt to a sign-in Supabase rejects", async () => {
      const { commands } = routed([null], () => new Response("{}", { status: 401 }));
      expect((await claim()).status).toBe(401);
      expect(commands.map((c) => c[0])).toEqual(["GETEX"]);
    });

    it("asks nothing on a deployment with no accounts, and has nothing to ask later", async () => {
      delete process.env.VITE_SUPABASE_URL;
      const { commands, statusCalls } = routed([null, "OK"], "taken");
      expect((await POST(request({ action: "claim-room", room: ROOM, host: HOST }))).status).toBe(200);
      expect(statusCalls).toHaveLength(0);
      expect(dueIn(commands[1]?.[2])).toBeGreaterThan(12 * 3600 - 5);
    });
  });

  // Our outage — or a database that does not have the function yet, or one
  // whose grants went wrong — must not close a church's room. The room opens,
  // is asked about again in two minutes, and the failure is logged, because
  // nothing on a console's screen tells "checked" from "could not check".
  describe("when nobody can say whose the code is", () => {
    it("opens the room, due again in two minutes, in the unchanged claim format, and logs it", async () => {
      for (const down of noAnswer) {
        warn.mockClear();
        const { commands } = routed([null, "OK"], down);
        expect((await claim()).status).toBe(200);
        expect(String(commands[1]?.[2])).toMatch(new RegExp(`^${HOST}\\.\\d+$`));
        expect(dueIn(commands[1]?.[2])).toBeGreaterThan(110);
        expect(dueIn(commands[1]?.[2])).toBeLessThanOrEqual(121);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("room_code_status"));

        const viaPoll = routed([null, "OK", "OK", []], down);
        expect((await poll()).status).toBe(200);
        expect(dueIn(viaPoll.commands[1]?.[2])).toBeLessThanOrEqual(121);
      }
    });

    /// Taken two minutes ago without an answer: back-dated, and odd.
    const due = () => `${HOST}.${(stamp() - 12 * 3600 - 5) | 1}`;

    // The stranger who got in during an outage: found out within minutes, and
    // the claim is dropped so the organization's own console finds it free
    // rather than "held by another console" for as long as the stranger polls.
    it("gives the room up at the re-check if the code is another organization's", async () => {
      for (const ask of [poll, claim]) {
        const held = due();
        const { commands } = routed([held, 1], "taken");
        const res = await ask();
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: "room_bound" });
        expect(commands[1]).toEqual(["EVAL", expect.stringContaining("'DEL'"), 1, HOST_KEY, held]);
        expect(commands).toHaveLength(2);
      }
    });

    it("settles for twelve hours once the code is confirmed the caller's own or nobody's", async () => {
      for (const status of ["yours", "free"]) {
        const held = due();
        const { commands } = routed([held, "OK", "OK", []], status);
        expect((await poll()).status).toBe(200);
        expect(commands[1]).toEqual(["EVAL", expect.stringContaining("KEEPTTL"), 1, HOST_KEY, held, expect.any(String)]);
        expect(dueIn(commands[1]?.[5])).toBeGreaterThan(12 * 3600 - 5);
        // And the note of who holds it is kept fresh.
        expect(commands[2]).toEqual(["EVAL", expect.stringContaining("was == ARGV[1]"), 1, WAS_KEY, HOST, 13 * 3600]);
      }
    });

    it("stays open and is asked again two minutes later while there is still no answer", async () => {
      for (const down of noAnswer) {
        const held = due();
        const { commands } = routed([held, "OK", []], down);
        expect((await poll()).status).toBe(200);
        expect(commands[1]?.[4]).toBe(held);
        expect(dueIn(commands[1]?.[5])).toBeLessThanOrEqual(121);
        expect(dueIn(commands[1]?.[5])).toBeGreaterThan(110);
        expect(commands.map((c) => c[0])).toEqual(["GETEX", "EVAL", "LPOP"]);
      }
    });

    // SIGNAL_FAIL_CLOSED refuses a NEW room during an outage, never one a
    // console already holds: at its re-check the room stays, asked again soon.
    it("keeps a held room through an outage at its re-check when SIGNAL_FAIL_CLOSED is true", async () => {
      process.env.SIGNAL_FAIL_CLOSED = "true";
      try {
        for (const down of noAnswer) {
          const held = due();
          const { commands } = routed([held, "OK", []], down);
          const res = await poll();
          expect(res.status).toBe(200);
          expect(commands[1]).toEqual(["EVAL", expect.stringContaining("KEEPTTL"), 1, HOST_KEY, held, expect.any(String)]);
          expect(dueIn(commands[1]?.[5])).toBeLessThanOrEqual(121);
          expect(dueIn(commands[1]?.[5])).toBeGreaterThan(110);
          expect(commands.map((c) => c[0])).toEqual(["GETEX", "EVAL", "LPOP"]);
        }
      } finally {
        delete process.env.SIGNAL_FAIL_CLOSED;
      }
    });

    // Whoever got in while Supabase was down must not be able to keep the
    // room by dropping their token: no grace for a room nobody vouched for,
    // and the claim is dropped, because every poll renews a claim before it is
    // checked — a refused console that kept polling would otherwise keep the
    // code's own organization out for good.
    it("gives the room up at once on a missing or rejected sign-in", async () => {
      const unauthorized = () => new Response("{}", { status: 401 });
      for (const [status, extra] of [
        [unauthorized, {}],
        ["yours", { auth: undefined }],
        ["yours", { auth: "garbage" }],
      ] as const) {
        for (const ask of [poll, claim]) {
          // Two minutes after it was taken: only just due.
          const held = `${HOST}.${(stamp() - 12 * 3600 - 5) | 1}`;
          const { commands } = routed([held, 1], status);
          const res = await ask(extra);
          expect(res.status).toBe(401);
          expect(commands[1]).toEqual(["EVAL", expect.stringContaining("'DEL'"), 1, HOST_KEY, held]);
          expect(commands).toHaveLength(2);
        }
      }
    });

    it("writes an odd stamp for a room nobody vouched for and an even one otherwise", async () => {
      const unknown = routed([null, "OK"], noAnswer[0]!);
      await claim();
      expect(stampOf(unknown.commands[1]?.[2]) % 2).toBe(1);
      const settled = routed([null, "OK"], "free");
      await claim();
      expect(stampOf(settled.commands[1]?.[2]) % 2).toBe(0);
      // And the re-check keeps it that way in both directions.
      const stillUnknown = routed([`${HOST}.${(stamp() - 12 * 3600 - 5) | 1}`, "OK", []], noAnswer[0]!);
      await poll();
      expect(stampOf(stillUnknown.commands[1]?.[5]) % 2).toBe(1);
      const nowSettled = routed([`${HOST}.${(stamp() - 12 * 3600 - 5) | 1}`, "OK", "OK", []], "yours");
      await poll();
      expect(stampOf(nowSettled.commands[1]?.[5]) % 2).toBe(0);
    });
  });

  // A room that has simply been open twelve hours — vouched for when it was
  // taken — keeps the hour's grace for a laptop that slept, and is dropped
  // only after it.
  describe("a vouched-for room at its twelve-hour re-check", () => {
    const unauthorized = () => new Response("{}", { status: 401 });
    const even = (ago: number) => `${HOST}.${(stamp() - ago) & ~1}`;

    it("tolerates a rejected sign-in for an hour, without touching the claim", async () => {
      const { commands } = routed([even(12 * 3600 + 1800), []], unauthorized);
      expect((await poll()).status).toBe(200);
      expect(commands.map((c) => c[0])).toEqual(["GETEX", "LPOP"]);
    });

    it("refuses after the hour and drops the claim, so it is not held by a console the server refuses", async () => {
      const held = even(13 * 3600 + 60);
      const { commands } = routed([held, 1], unauthorized);
      expect((await poll()).status).toBe(401);
      expect(commands[1]).toEqual(["EVAL", expect.stringContaining("'DEL'"), 1, HOST_KEY, held]);
    });

    // Billing never ends an event in the middle: the room stays this
    // console's, and the phones already on it stay too.
    it("keeps the claim when the plan has ended", async () => {
      const { commands } = routed([even(12 * 3600 + 60)], "yours", { plan: false });
      expect((await poll()).status).toBe(402);
      expect(commands.map((c) => c[0])).toEqual(["GETEX"]);
    });
  });

  // Binding goes through the server so that it can refuse what the database
  // cannot see: a code some other console is using.
  describe("bind-room", () => {
    it("binds a free code nobody is using, as the service role, for the member the token names", async () => {
      const held = `${HOST}.${stamp()}`;
      const { commands, bindCalls, statusCalls } = routed([held, null, held], "free");
      const res = await bind({ inUse: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ bound: true });
      expect(commands).toEqual([
        ["GET", HOST_KEY],
        ["GET", WAS_KEY],
        ["GET", HOST_KEY],
      ]);
      expect(statusCalls[0]?.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
      expect(bindCalls[0]?.body).toEqual({ room_code: ROOM, church: CHURCH, member: MEMBER, in_use: true });
      // The secret key goes in `apikey` alone, never as the caller's token.
      expect(bindCalls[0]?.headers["apikey"]).toBe("sb_secret_service");
      expect(bindCalls[0]?.headers["Authorization"]).toBeUndefined();
    });

    it("sends a legacy service key as a bearer token too", async () => {
      process.env.SUPABASE_SERVICE_ROLE_KEY = "eyJlegacy.service.key";
      const { bindCalls } = routed([null, null], "free");
      await bind();
      expect(bindCalls[0]?.headers["Authorization"]).toBe("Bearer eyJlegacy.service.key");
      expect(bindCalls[0]?.body["in_use"]).toBe(false);
    });

    it("binds for the console that holds the room, or last held it", async () => {
      const holding = routed([`${HOST}.${stamp()}`, HOST], "free");
      expect(await (await bind()).json()).toEqual({ bound: true });
      expect(holding.bindCalls).toHaveLength(1);
    });

    // THE attack the first two versions left open: bind the random code on a
    // church's screen, wait for its uplink to drop for three minutes, and be
    // the only one allowed to take the room when it comes back.
    it("refuses to bind a code another console is using right now", async () => {
      const { bindCalls, commands } = routed([`${OTHER}.${stamp()}`], "free");
      const res = await bind();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "room_taken" });
      expect(bindCalls).toHaveLength(0);
      expect(commands).toEqual([["GET", HOST_KEY]]);
    });

    it("refuses to bind a code another console used in the last half day, though its claim has lapsed", async () => {
      const { bindCalls } = routed([null, OTHER], "free");
      const res = await bind();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "room_taken" });
      expect(bindCalls).toHaveLength(0);
    });

    it("refuses a code that is another organization's, without touching the store", async () => {
      const { bindCalls, commands } = routed([], "taken");
      const res = await bind();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "room_bound" });
      expect(bindCalls).toHaveLength(0);
      expect(commands).toHaveLength(0);
    });

    // Already this organization's: the office laptop used it this morning and
    // the booth laptop opens it now. Nothing new is being bound, so who used
    // the room last does not matter.
    it("refreshes a code that is already the caller's without asking who used the room", async () => {
      const { bindCalls, commands } = routed([`${OTHER}.${stamp()}`, OTHER], "yours");
      expect(await (await bind()).json()).toEqual({ bound: true });
      expect(commands).toHaveLength(0);
      expect(bindCalls).toHaveLength(1);
    });

    // "In use" protects a code from being pruned, so it is only believed from
    // the console that actually holds the room.
    it("records a code as in use only for the console holding its room", async () => {
      for (const [held, expected] of [
        [`${HOST}.${stamp()}`, true],
        [`${OTHER}.${stamp()}`, false],
        [null, false],
      ] as const) {
        const { bindCalls } = routed([held], "yours");
        await bind({ inUse: true });
        expect(bindCalls[0]?.body["in_use"]).toBe(expected);
      }
    });

    it("reports a code the database says is another organization's", async () => {
      routed([null, null], "free", { bind: "taken" });
      const res = await bind();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "room_bound" });
    });

    // Not an error: the code opens as it always has. It is nobody's yet.
    it("reports a disputed code as not bound, and says why", async () => {
      routed([null, null], "free", { bind: "disputed" });
      const res = await bind();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ bound: false, disputed: true });
    });

    // The whole point of the note of who used a room: a console that grabs
    // the room while its usual console is away (uplink down past the TTL, or
    // Stop pressed) must not thereby be allowed to bind the code.
    it("does not let a console that grabbed the room become the one that was using it", async () => {
      // The grab itself: the note is written only if absent or already ours.
      const grab = routed([null, "OK", null], "free");
      expect((await claim()).status).toBe(200);
      expect(grab.commands[2]).toEqual([
        "EVAL",
        expect.stringMatching(/was == false or was == ARGV\[1\]/),
        1,
        WAS_KEY,
        HOST,
        13 * 3600,
      ]);
      // So the note still names the church's console, and the bind is refused
      // even though the grabber holds the room.
      const { bindCalls } = routed([`${HOST}.${stamp()}`, OTHER], "free");
      const res = await bind();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "room_taken" });
      expect(bindCalls).toHaveLength(0);
    });

    // codeStatus says "free" without asking when there are no accounts; the
    // member id would then come from a token nobody verified.
    it("binds nothing unless accounts, the publishable key and the service key are all configured", async () => {
      for (const missing of ["VITE_SUPABASE_URL", "VITE_SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SERVICE_ROLE_KEY"]) {
        const kept = process.env[missing];
        delete process.env[missing];
        const { bindCalls, statusCalls, commands } = routed([null, null], "free");
        expect(await (await bind()).json()).toEqual({ bound: false });
        expect(bindCalls).toHaveLength(0);
        expect(statusCalls).toHaveLength(0);
        expect(commands).toHaveLength(0);
        process.env[missing] = kept;
      }
    });

    it("needs a real sign-in", async () => {
      const rejected = routed([], () => new Response("{}", { status: 401 }));
      expect((await bind()).status).toBe(401);
      expect(rejected.bindCalls).toHaveLength(0);
      const none = routed([], "free");
      expect((await bind({ auth: undefined })).status).toBe(401);
      expect(none.statusCalls).toHaveLength(0);
      expect(none.bindCalls).toHaveLength(0);
    });

    // The member id is read out of the token, which is only safe because
    // Supabase has just accepted that token. So nothing is bound in the name
    // of a token Supabase did not answer for.
    it("binds nothing when the ownership question got no answer", async () => {
      for (const down of noAnswer) {
        const { bindCalls, commands } = routed([null, null], down);
        const res = await bind();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ bound: false });
        expect(bindCalls).toHaveLength(0);
        expect(commands).toHaveLength(0);
      }
    });

    it("binds nothing for a token that names no user", async () => {
      const anon = `header.${Buffer.from(JSON.stringify({ role: "anon" })).toString("base64url")}.signature`;
      const { bindCalls } = routed([null, null], "free");
      expect(await (await bind({ auth: anon })).json()).toEqual({ bound: false });
      expect(bindCalls).toHaveLength(0);
    });

    it("says it could not, rather than failing, when the bind itself gets no answer", async () => {
      for (const down of noAnswer) {
        routed([null, null], "free", { bind: down });
        const res = await bind();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ bound: false });
      }
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("bind_room_code"));
    });

    it("refuses a malformed organization or a missing secret before asking anything", async () => {
      const { statusCalls, commands } = routed([], "free");
      expect((await bind({ church: "not-a-uuid" })).status).toBe(400);
      expect((await bind({ church: undefined })).status).toBe(400);
      expect((await bind({ host: undefined })).status).toBe(400);
      expect(statusCalls).toHaveLength(0);
      expect(commands).toHaveLength(0);
    });

    it("refuses a new room when SIGNAL_FAIL_CLOSED is true and the check cannot answer", async () => {
      process.env.SIGNAL_FAIL_CLOSED = "true";
      try {
        const { commands } = routed([null], () => new Response("down", { status: 503 }));
        const res = await claim();
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ error: "binding_unconfirmed" });
        expect(commands.map((c) => c[0])).toEqual(["GETEX"]);

        const viaPoll = routed([null], () => new Response("down", { status: 503 }));
        expect((await poll()).status).toBe(503);
        expect(viaPoll.commands.map((c) => c[0])).toEqual(["GETEX"]);

        // Already held, and not yet due for a re-check: the outage does not close it.
        const open = routed([`${HOST}.${stamp()}`], () => new Response("down", { status: 503 }));
        expect((await claim()).status).toBe(200);
        expect(open.commands.map((c) => c[0])).toEqual(["GETEX"]);
      } finally {
        delete process.env.SIGNAL_FAIL_CLOSED;
      }
    });

    it("still opens when there is no Supabase to ask, even if SIGNAL_FAIL_CLOSED is set", async () => {
      process.env.SIGNAL_FAIL_CLOSED = "true";
      delete process.env.VITE_SUPABASE_URL;
      try {
        const { commands, statusCalls } = routed([null, "OK"], "taken");
        expect((await POST(request({ action: "claim-room", room: ROOM, host: HOST }))).status).toBe(200);
        expect(statusCalls).toHaveLength(0);
        expect(commands.map((c) => c[0])).toEqual(["GETEX", "SET", "EVAL"]);
      } finally {
        process.env.VITE_SUPABASE_URL = "https://supabase.example.com";
        delete process.env.SIGNAL_FAIL_CLOSED;
      }
    });

    it("is counted with the phones, like every unverified request", async () => {
      const { commands } = routed([1, "OK", null, null], "free");
      const res = await POST(
        request({ action: "bind-room", room: ROOM, host: HOST, auth: TOKEN, church: CHURCH }, "203.0.113.9"),
      );
      expect(res.status).toBe(200);
      expect(String(commands[0]?.[1])).toMatch(/^sig:rl:203\.0\.113\.9:/);
    });
  });
});

describe("SIGNAL_ENABLED", () => {
  const offer = { action: "offer", room: ROOM, peer: PEER, sdp: "v=0" };

  afterEach(() => {
    delete process.env.SIGNAL_ENABLED;
  });

  it("refuses to open a room that nobody holds, and keeps one already held", async () => {
    process.env.SIGNAL_ENABLED = "false";

    const fresh = fakeRedis([null]);
    vi.stubGlobal("fetch", fresh.fetcher);
    const claim = await POST(request({ action: "claim-room", room: ROOM, host: HOST }));
    expect(claim.status).toBe(503);
    expect(await claim.json()).toEqual({ error: "signalling_disabled" });
    expect(fresh.commands.map((c) => c[0])).toEqual(["GETEX"]);

    const poll = fakeRedis([null]);
    vi.stubGlobal("fetch", poll.fetcher);
    const polled = await POST(request({ action: "pull-offers", room: ROOM, host: HOST }));
    expect(polled.status).toBe(503);
    expect(await polled.json()).toEqual({ error: "signalling_disabled" });

    const held = fakeRedis([HELD]);
    vi.stubGlobal("fetch", held.fetcher);
    expect((await POST(request({ action: "claim-room", room: ROOM, host: HOST }))).status).toBe(200);

    const listening = fakeRedis([HELD, null]);
    vi.stubGlobal("fetch", listening.fetcher);
    expect((await POST(request({ action: "pull-offers", room: ROOM, host: HOST }))).status).toBe(200);

    // Phones already aimed at a code can still leave an offer. The switch
    // stops new rooms, not a service that is underway.
    const phone = fakeRedis();
    vi.stubGlobal("fetch", phone.fetcher);
    expect((await POST(request(offer))).status).toBe(200);
  });

  it("leaves rooms open when the switch is anything but false", async () => {
    process.env.SIGNAL_ENABLED = "true";
    const { fetcher } = fakeRedis([null, "OK"]);
    vi.stubGlobal("fetch", fetcher);
    expect((await POST(request({ action: "claim-room", room: ROOM, host: HOST }))).status).toBe(200);
  });
});
