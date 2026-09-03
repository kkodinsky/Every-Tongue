/// WebRTC signalling rendezvous for listener streaming: a listener's phone and
/// the console's laptop swap one SDP each through here, then talk directly.
///
/// Only SDP passes through. Once the peer connection is up the audio goes
/// straight across the church's LAN and never reaches this function — which is
/// the whole reason listener streaming costs nothing to run, and why this stays
/// a few hundred bytes per join rather than a media path.
///
/// UNAUTHENTICATED ON THE PHONE SIDE, deliberately. It is reached by a
/// congregant's phone that will never hold a credential, so for what a phone
/// does here (offer, pull-answer, feeds) the room code is the only gate: six
/// characters from a 27-symbol alphabet (~387 million combinations), and rooms
/// expire in minutes. The exposure if guessed is joining a service already
/// being broadcast to the room.
///
/// The CONSOLE side is gated differently, since 2026-09-03. On a fixed-code room
/// the code is not a secret at all — it is printed on a sign by the door — and
/// until then it was also all that authorized the console's actions. Anyone who
/// had read the sign could drain the room's offers so nobody joined, answer a
/// phone with their own SDP and put their own audio in a congregant's ears, or
/// publish a language menu of their choosing. So a console now CLAIMS its room
/// with a random secret it minted itself (`claim-room`), and pull-offers, answer
/// and publish-feeds must present that secret for as long as the claim stands.
/// The secret never reaches a phone. A room nobody has claimed still accepts
/// those actions without one, so a console tab opened before this deploy keeps
/// working — the protection arrives with the next console restart, which is
/// every Sunday.
///
/// The rate limit below is in code rather than a Vercel Firewall rule because
/// it has to be reasoned about alongside the polling rates it governs — and
/// because a public repository is a better home for a number this consequential
/// than a dashboard nobody reads.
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
/// How long an offer may sit unanswered before pull-offers discards it.
///
/// A phone polls for its answer for 25 seconds (listen.ts ANSWER_TIMEOUT_MS)
/// and then stops looking for one. Offers, though, sit in the room's list for
/// the room's whole TTL — so a console that opened its room a minute after a
/// phone gave up used to pull that phone's offer, spend one of its listener
/// slots on a peer that would never connect, and, for a language it had to
/// start, open a billed Gemini session for nobody. Forty-five seconds is the
/// phone's window plus slack for a slow poll on either side; past it nobody is
/// waiting for the answer.
const OFFER_MAX_AGE_MS = 45_000;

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

/// Requests one address may make per window, on each side (see below).
///
/// Deliberately generous, because AN ENTIRE CONGREGATION IS ONE ADDRESS. Fifty
/// phones on the church wifi share a public IP, and so does the console. A
/// limit tuned for one visitor would silence listener audio for a whole church
/// mid-service, which is precisely the failure this product exists to prevent.
///
/// What a real church produces in an ordinary minute: a phone waiting on a
/// printed QR polls `feeds` every 5s (12/min each — fifty waiting phones is 600
/// on their own), each join costs an offer plus a handful of answer polls at
/// 1.5s, and the console pulls offers once a second. A busy Sunday plausibly
/// reaches a thousand. This leaves better than twice that.
///
/// The minute that is NOT ordinary is a correlated reconnect: the console
/// restarts, or the access point reboots, and thirty phones rebuild at once.
/// Every rebuild is an offer plus up to ~17 answer polls, and every rung of a
/// phone's ladder repeats it, so a bad two minutes can spend this whole bucket.
/// The phones survive that — a 429 tells them to wait, and they do (listen.ts
/// treats it as "not yet", never as a failed attempt) — but it must not be able
/// to lock out the console, whose pull-offers is the only way any of those
/// phones ever gets an answer. So the console's actions count in a bucket of
/// their own: the phones can exhaust theirs, and the console keeps answering
/// the ones that get through.
///
/// It costs nothing in guessing terms: a room lives 180 seconds, so even
/// spending a room's entire lifetime at this rate buys ~7,200 attempts against
/// 387 million codes — a 0.002% chance. The keyspace defends the rooms; this
/// defends the bill.
const RATE_LIMIT_MAX = 2400;
const RATE_LIMIT_WINDOW_S = 60;

const ROOM_PATTERN = /^[ABCDEFGHJKLMNPQRTWXY3456789]{6}$/;
const PEER_PATTERN = /^[0-9a-f]{8,64}$/;
/// The console's room secret: at least 16 random bytes, as hex or base64url.
/// Unlike a room code it is never read aloud or printed, so it can be long.
const HOST_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;
/// BCP-47-ish language tag the listener wants. Kept opaque here — the console
/// decides whether it has a feed for it; this only bounds what can be stored.
const LANG_PATTERN = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{2,8})?$/;

/// The actions only a console takes. They share the console's rate bucket, and
/// (claim-room aside) they must present the room's secret once one is held.
const HOST_ACTIONS = new Set(["claim-room", "pull-offers", "answer", "publish-feeds"]);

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

/// Fixed-window counter, one key per address per side per minute, expiring on
/// its own. Returns how many seconds to wait when the caller is over the
/// ceiling, or null when it may proceed.
///
/// Two sides, two keys: the console's actions are counted apart from the
/// phones', so a congregation's reconnect storm can never 429 the console that
/// is trying to answer it (see RATE_LIMIT_MAX).
///
/// FAILS OPEN. If the store cannot be reached, the request is allowed: this
/// limit protects a bill, and no bill is worth a congregation losing the
/// sermon because a counter was unavailable.
async function rateLimitWait(request: Request, side: "phone" | "host"): Promise<number | null> {
  const address = clientAddress(request);
  if (address === null) return null;
  const windowMs = RATE_LIMIT_WINDOW_S * 1000;
  const now = Date.now();
  const window = Math.floor(now / windowMs);
  const key = side === "host" ? `sig:rl:host:${address}:${window}` : `sig:rl:${address}:${window}`;
  try {
    const count = await redis(["INCR", key]);
    // Only the request that created the key needs to set its lifetime. Twice
    // the window so a counter cannot outlive its usefulness or vanish early.
    if (count === 1) await redis(["EXPIRE", key, RATE_LIMIT_WINDOW_S * 2]);
    if (typeof count !== "number" || count <= RATE_LIMIT_MAX) return null;
    // The honest figure: the window is fixed, so the wait is however much of
    // it is left, not a flat minute. A phone told to come back in 60 seconds
    // when the counter resets in 4 sits silent for nothing.
    return Math.max(1, Math.ceil(((window + 1) * windowMs - now) / 1000));
  } catch {
    return null;
  }
}

const offersKey = (room: string) => `sig:${room}:offers`;
const answerKey = (room: string, peer: string) => `sig:${room}:ans:${peer}`;
const feedsKey = (room: string) => `sig:${room}:feeds`;
const hostKey = (room: string) => `sig:${room}:host`;

/// The secret currently holding this room, or null when no console has claimed
/// it (a console from before claims existed, or a room that is not open).
async function heldHost(room: string): Promise<string | null> {
  const held = await redis(["GET", hostKey(room)]);
  return typeof held === "string" ? held : null;
}

/// Whether a console-side action may go ahead.
///
/// An UNCLAIMED room says yes to anyone: refusing would take down the room of
/// every church whose console tab predates claims, and the whole point of the
/// listener path is that it never becomes the thing that silences a service. A
/// CLAIMED room says yes only to the secret that claimed it.
function hostAllowed(held: string | null, host: unknown): boolean {
  return held === null || (typeof host === "string" && sameSecret(held, host));
}

/// Constant-time over equal lengths, so a comparison cannot leak how much of a
/// guess was right. Cheap enough to be the default rather than a decision.
function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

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
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return bad("bad_request");
  }

  const action = body["action"];
  const room = body["room"];
  if (typeof room !== "string" || !ROOM_PATTERN.test(room)) return bad("bad_room");

  // Counted after parsing, because which bucket a request belongs to depends
  // on what it asks for. A request that never parsed costs the store nothing
  // and needs no counting.
  const wait = await rateLimitWait(request, HOST_ACTIONS.has(String(action)) ? "host" : "phone");
  if (wait !== null) {
    return Response.json(
      { error: "rate_limited" },
      { status: 429, headers: { "Retry-After": String(wait) } },
    );
  }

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
        // Stamped HERE, not by the phone: a phone's clock is whatever its owner
        // set, and this stamp decides whether a console throws the offer away.
        await redis([
          "RPUSH",
          offersKey(room),
          JSON.stringify({ peer, sdp, at: Date.now(), ...(lang === undefined ? {} : { lang }) }),
        ]);
        // Refreshed on every push so a busy room stays alive, and an abandoned
        // one disappears on its own without a sweeper.
        await redis(["EXPIRE", offersKey(room), ROOM_TTL_SECONDS]);
        return Response.json({ ok: true });
      }

      case "claim-room": {
        const host = body["host"];
        if (typeof host !== "string" || !HOST_PATTERN.test(host)) return bad("bad_host");
        // NX: the first console to claim a room holds it. Same TTL as the room's
        // other keys and refreshed by every pull-offers, so a console that
        // vanishes releases its code within minutes — and one that comes back
        // sooner re-claims below, because it presents the same secret.
        const set = await redis(["SET", hostKey(room), host, "NX", "EX", ROOM_TTL_SECONDS]);
        if (set === "OK") return Response.json({ ok: true });
        const held = await heldHost(room);
        if (held === null) {
          // Expired between the SET and the GET — a gap of microseconds, but a
          // console told "taken" about a room nobody holds would be told to go
          // change its printed code for no reason. One more try settles it.
          const again = await redis(["SET", hostKey(room), host, "NX", "EX", ROOM_TTL_SECONDS]);
          return again === "OK" ? Response.json({ ok: true }) : bad("room_taken", 409);
        }
        // The same console again — restarted after a crash, or a second tab of
        // the same booth laptop — is not a conflict, and its claim is renewed.
        if (sameSecret(held, host)) {
          await redis(["EXPIRE", hostKey(room), ROOM_TTL_SECONDS]);
          return Response.json({ ok: true });
        }
        // 409, not 403: the room exists and is somebody else's. On a fixed code
        // the operator's fix is a different code, and the console says so.
        return bad("room_taken", 409);
      }

      case "pull-offers": {
        const held = await heldHost(room);
        if (!hostAllowed(held, body["host"])) return bad("not_host", 403);
        // The claim lives exactly as long as the console keeps polling: this
        // runs once a second while the room is open and stops the moment the
        // console does, which is when the code should become claimable again.
        if (held !== null) await redis(["EXPIRE", hostKey(room), ROOM_TTL_SECONDS]);
        // LPOP with a count both reads and clears in one round trip, so two
        // consoles polling the same room cannot hand back the same offer twice.
        const raw = await redis(["LPOP", offersKey(room), MAX_OFFERS_PER_PULL]);
        const entries = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
        const now = Date.now();
        const offers = entries.flatMap((entry) => {
          try {
            const parsed = JSON.parse(String(entry)) as Record<string, unknown>;
            if (typeof parsed["peer"] !== "string" || typeof parsed["sdp"] !== "string") return [];
            // The phone behind this stopped waiting long ago; answering it would
            // cost a listener slot and possibly a billed feed for nobody. An
            // entry with no stamp predates stamping and is kept, since it could
            // only have been pushed in the seconds around a deploy.
            const at = parsed["at"];
            if (typeof at === "number" && now - at > OFFER_MAX_AGE_MS) return [];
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
        // The one action that puts audio in a congregant's ears, so the one
        // where an impostor with the door-sign code would do the most harm.
        if (!hostAllowed(await heldHost(room), body["host"])) return bad("not_host", 403);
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
        if (!hostAllowed(await heldHost(room), body["host"])) return bad("not_host", 403);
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
      // 501: the deployment is missing a store, not failing a request. The
      // console surfaces this as a setup step.
      return Response.json({ error: "not_configured" }, { status: 501 });
    }
    return Response.json({ error: "store_error" }, { status: 502 });
  }
}
