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
/// already being broadcast to the room.
///
/// The rate limit below is in code rather than a Vercel Firewall rule, unlike
/// /api/client-secret, because it has to be reasoned about alongside the
/// polling rates it governs — and because a public repository is a better home
/// for a number this consequential than a dashboard nobody reads.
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

/// A console publishes the languages a phone may join in, so the phone offers
/// exactly those rather than a fixed list that promises what nobody is speaking.
///
/// This used to be 8, when the list meant "languages live right now" and
/// SLOT_COUNT was 2. Since 2026-08-30 it is the whole MENU: the running feeds
/// plus every language the console would START on request (each entry flagged
/// `onDemand`), which is bounded by the set the listener page can both speak and
/// write itself in — 21 today. 24 leaves room for a few more translated pages
/// without a server change, and is still nowhere near enough for anyone to use a
/// room key as free storage: 24 entries of a 8-char code and a 48-char name is
/// under 2 KB, expiring in three minutes.
///
/// Raising this does NOT raise what a console will actually run. The number of
/// simultaneous sessions is the operator's own ceiling in Settings, applied on
/// the console where the API key lives; this only bounds what may be written
/// into a room.
const MAX_FEEDS = 24;
/// A display name is a language written out ("Estonian"), not a sentence.
const MAX_FEED_NAME = 48;

/// Requests one address may make per window.
///
/// Deliberately generous, because AN ENTIRE CONGREGATION IS ONE ADDRESS. Fifty
/// phones on the church wifi share a public IP, and so does the console. A
/// limit tuned for one visitor would silence listener audio for a whole church
/// mid-service, which is precisely the failure this product exists to prevent.
///
/// What a real church can produce in a minute: a phone waiting on a printed QR
/// polls `feeds` every 5s (12/min each — fifty waiting phones is 600 on their
/// own), each join costs an offer plus a handful of answer polls at 700ms, and
/// the console pulls offers once a second. A busy Sunday plausibly reaches a
/// thousand. This leaves better than twice that.
///
/// It costs nothing in guessing terms: a room lives 180 seconds, so even
/// spending a room's entire lifetime at this rate buys ~7,200 attempts against
/// 387 million codes — a 0.002% chance. The keyspace defends the rooms; this
/// defends the bill.
const RATE_LIMIT_MAX = 2400;
const RATE_LIMIT_WINDOW_S = 60;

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

/// Vercel puts the caller in x-forwarded-for; the left-most entry is the
/// client, the rest are proxies.
function clientAddress(request: Request): string | null {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]?.trim() || null;
  return request.headers.get("x-real-ip");
}

/// Fixed-window counter, one key per address per minute, expiring on its own.
///
/// FAILS OPEN. If the store cannot be reached, the request is allowed: this
/// limit protects a bill, and no bill is worth a congregation losing the
/// sermon because a counter was unavailable.
async function overRateLimit(request: Request): Promise<boolean> {
  const address = clientAddress(request);
  if (address === null) return false;
  const window = Math.floor(Date.now() / (RATE_LIMIT_WINDOW_S * 1000));
  const key = `sig:rl:${address}:${window}`;
  try {
    const count = await redis(["INCR", key]);
    // Only the request that created the key needs to set its lifetime. Twice
    // the window so a counter cannot outlive its usefulness or vanish early.
    if (count === 1) await redis(["EXPIRE", key, RATE_LIMIT_WINDOW_S * 2]);
    return typeof count === "number" && count > RATE_LIMIT_MAX;
  } catch {
    return false;
  }
}

const offersKey = (room: string) => `sig:${room}:offers`;
const answerKey = (room: string, peer: string) => `sig:${room}:ans:${peer}`;
const feedsKey = (room: string) => `sig:${room}:feeds`;

/// Validates the console's published feed list. Returns null when the payload
/// is not a well-formed list, so a malformed publish is refused outright rather
/// than leaving the phone a half-list to choose from.
function parseFeeds(value: unknown): { code: string; name: string; onDemand?: boolean }[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FEEDS) return null;
  const feeds: { code: string; name: string; onDemand?: boolean }[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return null;
    const { code, name, onDemand } = entry as Record<string, unknown>;
    if (typeof code !== "string" || !LANG_PATTERN.test(code)) return null;
    if (typeof name !== "string" || name.length === 0 || name.length > MAX_FEED_NAME) return null;
    // Anything but a boolean is a malformed publish and refused with the rest.
    // Only `true` survives: a `false` would be a second spelling of the default
    // for the phone to interpret, and this list is re-validated on the way out
    // precisely so the phone never has to.
    if (onDemand !== undefined && typeof onDemand !== "boolean") return null;
    feeds.push(onDemand === true ? { code, name, onDemand: true } : { code, name });
  }
  return feeds;
}

function bad(error: string, status = 400): Response {
  return Response.json({ error }, { status });
}

export async function POST(request: Request): Promise<Response> {
  if (await overRateLimit(request)) {
    return Response.json(
      { error: "rate_limited" },
      { status: 429, headers: { "Retry-After": String(RATE_LIMIT_WINDOW_S) } },
    );
  }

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
