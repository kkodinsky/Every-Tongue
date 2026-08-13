/// WebRTC signalling rendezvous for listener streaming: a listener's phone and
/// the console's laptop swap one SDP each through here, then talk directly.
///
/// Only SDP passes through. Once the peer connection is up the audio goes
/// straight across the church's LAN and never reaches this function — which is
/// the whole reason listener streaming costs nothing to run, and why this stays
/// a few hundred bytes per join rather than a media path.
///
/// DELIBERATELY UNAUTHENTICATED. The other endpoints under api/ mint paid API
/// credentials and demand a bearer token; this one is reached by a congregant's
/// phone that will never hold one. A room code is the only gate, so the code is
/// six characters from a 27-symbol alphabet (~387 million combinations) and
/// rooms expire in minutes. The exposure if guessed is joining a service
/// already being broadcast to the room — put a Vercel Firewall rate limit on
/// this path, as /api/client-secret has, before it sees real traffic.
///
/// Inlined helpers, no imports: every file under api/ builds as its own
/// function, and a shared module without a handler breaks the bundle.

/// Rooms outlive a join attempt but not a service — long enough for a phone
/// that fumbles the code, short enough that stale SDP never reaches anyone.
const ROOM_TTL_SECONDS = 180;
/// One console can answer a burst of listeners; beyond this a poll is dropping
/// work anyway and the extra offers are almost certainly stale retries.
const MAX_OFFERS_PER_PULL = 25;
/// An SDP with a full candidate set runs a few KB. This is generous enough for
/// any real one and small enough that the store cannot be used as free storage.
const MAX_SDP_BYTES = 64 * 1024;

/// A console publishes the languages it is actually broadcasting so the phone
/// can offer exactly those. Bounded well above SLOT_COUNT: headroom for more
/// feeds without a server change, low enough that this cannot become storage.
const MAX_FEEDS = 8;
/// A display name is a language written out ("Estonian"), not a sentence.
const MAX_FEED_NAME = 48;

const ROOM_PATTERN = /^[ABCDEFGHJKLMNPQRTWXY3456789]{6}$/;
const PEER_PATTERN = /^[0-9a-f]{8,64}$/;
/// BCP-47-ish language tag the listener wants. Kept opaque here — the console
/// decides whether it has a feed for it; this only bounds what can be stored.
const LANG_PATTERN = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{2,8})?$/;

/// The Vercel Marketplace integration injects Upstash credentials under either
/// UPSTASH_* or the older KV_* aliases depending on how the store was created.
/// Accepting both means provisioning cannot fail with a misleading
/// "not_configured" just because the names differ.
function redisCredentials(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  return url && token ? { url, token } : null;
}

async function redis(command: unknown[]): Promise<unknown> {
  const credentials = redisCredentials();
  if (!credentials) throw new Error("not_configured");
  const { url, token } = credentials;
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
  });
  if (!response.ok) throw new Error("store_error");
  const body = (await response.json()) as { result?: unknown; error?: unknown };
  if (body.error) throw new Error("store_error");
  return body.result;
}

const offersKey = (room: string) => `sig:${room}:offers`;
const answerKey = (room: string, peer: string) => `sig:${room}:ans:${peer}`;
const feedsKey = (room: string) => `sig:${room}:feeds`;

/// Validates the console's published feed list. Returns null when the payload
/// is not a well-formed list, so a malformed publish is refused outright rather
/// than leaving the phone a half-list to choose from.
function parseFeeds(value: unknown): { code: string; name: string }[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FEEDS) return null;
  const feeds: { code: string; name: string }[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return null;
    const { code, name } = entry as Record<string, unknown>;
    if (typeof code !== "string" || !LANG_PATTERN.test(code)) return null;
    if (typeof name !== "string" || name.length === 0 || name.length > MAX_FEED_NAME) return null;
    feeds.push({ code, name });
  }
  return feeds;
}

function bad(error: string, status = 400): Response {
  return Response.json({ error }, { status });
}

export async function POST(request: Request): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return bad("bad_request");
  }

  const action = body["action"];
  const room = body["room"];
  if (typeof room !== "string" || !ROOM_PATTERN.test(room)) return bad("bad_room");

  try {
    switch (action) {
      case "offer": {
        const peer = body["peer"];
        const sdp = body["sdp"];
        if (typeof peer !== "string" || !PEER_PATTERN.test(peer)) return bad("bad_peer");
        if (typeof sdp !== "string" || sdp.length === 0 || sdp.length > MAX_SDP_BYTES) {
          return bad("bad_sdp");
        }
        const lang = body["lang"];
        if (lang !== undefined && (typeof lang !== "string" || !LANG_PATTERN.test(lang))) {
          return bad("bad_lang");
        }
        await redis([
          "RPUSH",
          offersKey(room),
          JSON.stringify(lang === undefined ? { peer, sdp } : { peer, sdp, lang }),
        ]);
        // Refreshed on every push so a busy room stays alive, and an abandoned
        // one disappears on its own without a sweeper.
        await redis(["EXPIRE", offersKey(room), ROOM_TTL_SECONDS]);
        return Response.json({ ok: true });
      }

      case "pull-offers": {
        // LPOP with a count both reads and clears in one round trip, so two
        // consoles polling the same room cannot hand back the same offer twice.
        const raw = await redis(["LPOP", offersKey(room), MAX_OFFERS_PER_PULL]);
        const entries = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
        const offers = entries.flatMap((entry) => {
          try {
            const parsed = JSON.parse(String(entry)) as Record<string, unknown>;
            if (typeof parsed["peer"] !== "string" || typeof parsed["sdp"] !== "string") return [];
            const lang = parsed["lang"];
            return [
              {
                peer: parsed["peer"],
                sdp: parsed["sdp"],
                ...(typeof lang === "string" ? { lang } : {}),
              },
            ];
          } catch {
            return [];
          }
        });
        return Response.json({ offers });
      }

      case "answer": {
        const peer = body["peer"];
        const sdp = body["sdp"];
        if (typeof peer !== "string" || !PEER_PATTERN.test(peer)) return bad("bad_peer");
        if (typeof sdp !== "string" || sdp.length === 0 || sdp.length > MAX_SDP_BYTES) {
          return bad("bad_sdp");
        }
        await redis(["SET", answerKey(room, peer), sdp, "EX", ROOM_TTL_SECONDS]);
        return Response.json({ ok: true });
      }

      case "pull-answer": {
        const peer = body["peer"];
        if (typeof peer !== "string" || !PEER_PATTERN.test(peer)) return bad("bad_peer");
        const sdp = await redis(["GET", answerKey(room, peer)]);
        if (typeof sdp !== "string") return Response.json({ sdp: null });
        // Consumed on read: a listener applies an answer exactly once, and
        // leaving it behind would let a reconnect pick up a dead session.
        await redis(["DEL", answerKey(room, peer)]);
        return Response.json({ sdp });
      }

      case "publish-feeds": {
        const feeds = parseFeeds(body["feeds"]);
        if (!feeds) return bad("bad_feeds");
        // Same TTL as the offer list, refreshed on every publish: the languages
        // are only meaningful while the console that serves them is running, and
        // a stale list would offer a phone a language nobody is speaking.
        await redis(["SET", feedsKey(room), JSON.stringify(feeds), "EX", ROOM_TTL_SECONDS]);
        return Response.json({ ok: true });
      }

      case "feeds": {
        const raw = await redis(["GET", feedsKey(room)]);
        if (typeof raw !== "string") return Response.json({ feeds: null });
        try {
          // Re-validated on the way out, not trusted because it came from the
          // store: a phone renders these names, and the only thing standing
          // behind them is knowledge of a room code.
          return Response.json({ feeds: parseFeeds(JSON.parse(raw)) });
        } catch {
          return Response.json({ feeds: null });
        }
      }

      default:
        return bad("bad_action");
    }
  } catch (e) {
    const reason = e instanceof Error ? e.message : "store_error";
    if (reason === "not_configured") {
      // 501, matching /api/gemini-token: the deployment is missing a store, not
      // failing a request. The console surfaces this as a setup step.
      return Response.json({ error: "not_configured" }, { status: 501 });
    }
    return Response.json({ error: "store_error" }, { status: 502 });
  }
}
