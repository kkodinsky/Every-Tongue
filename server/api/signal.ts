/// WebRTC signalling rendezvous for listener streaming: a listener's phone and
/// the console's laptop swap one SDP each through here, then talk directly.
///
/// Only SDP passes through. Once the peer connection is up the audio goes
/// straight across the venue's network and never reaches this function, and
/// this stays a few hundred bytes per join rather than a media path. The one
/// exception is a deployment with a TURN relay configured (the `ice` action,
/// below): there, a phone that cannot reach the laptop directly — isolated
/// guest wifi, cellular — gets its audio relayed through Cloudflare, billed to
/// the deployment owner. Direct paths are still preferred whenever they exist.
///
/// UNAUTHENTICATED ON THE PHONE SIDE, deliberately. It is reached by a
/// congregant's phone that will never hold a credential, so for what a phone
/// does here (offer, pull-answer, feeds) the room code is the only gate: six
/// characters from a 27-symbol alphabet (~387 million combinations), and rooms
/// expire in minutes. The exposure if guessed is joining a service already
/// being broadcast to the room.
///
/// An offer may name a ROLE, which is how the console's paired remote surface
/// reaches it (web/src/channel/remoteControl.ts). The role is carried opaquely
/// and grants nothing: it tells the console which kind of peer is knocking so
/// it does not hand a control surface an audio feed, and a remote still has to
/// prove it holds the console's pairing key — over the data channel, never
/// through here. A remote runs on a room of its own, so a role that arrives on
/// a listener room is simply a peer the console will not recognise.
///
/// The CONSOLE side is gated differently, since 2026-09-03. On a fixed-code room
/// the code is not a secret at all — it is printed on a sign by the door — and
/// until then it was also all that authorized the console's actions. Anyone who
/// had read the sign could drain the room's offers so nobody joined, answer a
/// phone with their own SDP and put their own audio in a congregant's ears, or
/// publish a language menu of their choosing. So a console now CLAIMS its room
/// with a random secret it minted itself, and pull-offers, answer and
/// publish-feeds must present that secret for as long as the claim stands. The
/// secret never reaches a phone.
///
/// The claim is CARRIED BY THE POLL. `claim-room` exists so a console learns
/// "somebody else has this code" before it opens, in words an operator can act
/// on; but the thing that actually holds the room is every pull-offers, which
/// renews the claim if it is this console's and takes it if nobody holds it. So
/// a room is unclaimed for at most one poll tick, and a console whose claim
/// lapsed during a long outage takes its code back on its first poll home
/// instead of leaving it open. `release-room` lets a console that STOPS give the
/// code up at once, rather than making the next console wait out the TTL.
///
/// The trade-off this accepts, on purpose: anyone who has read the printed code
/// can claim it FIRST, before the church's console goes live (or in any gap
/// longer than the TTL while it is offline), and hold it. The church's console
/// is told so, loudly: its event log names the code, says another console holds
/// it, and states the fix (Settings, a different code, reprint the sign).
///
/// CORRECTED 2026-11-11: this comment used to say the squatter gets "not the
/// room — no phone hears them". That is wrong. Whoever holds the claim IS the
/// console as far as this server can tell: they can publish a language menu
/// and answer phones that scan the sign in that window with their own audio.
/// What the claim buys is that it cannot happen SILENTLY while the church's
/// console is running, and that the church's console says so when it is locked
/// out.
///
/// CLOSED 2026-11-11, for a code an organization has BOUND. A permanent code
/// set in Settings is recorded against the organization
/// (supabase/migrations/20261111110000_room_code_binding.sql), and before
/// anyone TAKES a free room this function asks whose the code is, with the
/// console's own sign-in token (`codeStatus`). A code bound to another
/// organization is refused with `room_bound`; a code nobody has bound — every
/// random per-session code — is taken exactly as before.
///
/// Binding goes through here too (`bind-room`), and only here: the database
/// function is the service role's. That is what lets this function refuse to
/// bind a code ANOTHER CONSOLE IS USING, or took within the last 13 hours — so
/// nobody can bind the random code on a church's screen and wait for its
/// wifi to drop. A held room is never displaced by a binding, and neither is
/// one whose console went away for a while and comes home.
///
/// The check FAILS OPEN when Supabase cannot answer (see codeStatus), like the
/// plan check beside it, unless SIGNAL_FAIL_CLOSED is `true`. Then a NEW room
/// is refused (503 `binding_unconfirmed`) when the check cannot answer. A room
/// already held is not dropped for that outage. Unset, the behavior below is
/// unchanged. A room taken while the check is open is asked about again two
/// minutes later, and every two minutes until Supabase does answer — so an
/// outage, or one somebody induced, buys a stranger a bound code for two
/// minutes after Supabase is back, not for as long as they keep polling: the
/// re-check drops the claim, whether they present their own sign-in (the code
/// is another organization's) or none. A deployment with no Supabase has no organizations to bind
/// to and asks nothing.
///
/// Still open, on purpose: a printed code that is NOT bound yet can be bound
/// by whoever asks first while nobody is using it, and then stays theirs
/// until it is moved by hand (DEPLOY.md); and on an unclaimed room anyone can
/// still publish a language menu, though not pull offers, so not answer a
/// phone.
///
/// Console actions always need A secret. Until 2026-10-01 an unclaimed room
/// also accepted them with none, so console tabs that predated claims kept
/// working; that allowance was removed on 2026-11-08, after its date. What it
/// closes is narrow: a request with no secret at all is no longer the console.
/// It does NOT stop someone who has read the printed code from claiming a free
/// room first with a secret of their own — that is the stated denial trade-off
/// above, unchanged.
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
/// Offers a room may hold unpulled; older ones are trimmed away. A console
/// takes 25 a second and a room seats 40 phones, so a real queue never comes
/// near this; without it the list was the one key anyone could grow without
/// limit — 64 KB a push, to any room code, claimed or not (found in review,
/// 2026-11-11).
const MAX_QUEUED_OFFERS = 100;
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
///
/// UNLESS the phone says it still is. A phone that was told to wait by a 429
/// extends its own deadline by the Retry-After (up to two minutes of patience),
/// so its offer can be older than this with a real congregant still holding
/// the phone. Every pull-answer that finds no answer yet leaves a "still
/// waiting" mark (`waitKey`), and a stale offer whose phone has such a mark is
/// kept. The mark lasts these same 45 seconds past the phone's last poll — or
/// past the end of a wait it was told to keep, when the poll was a 429 — so an
/// un-throttled phone that gave up is forgotten on the same clock as before,
/// and the ghost-answer bug above does not come back through this door.
const OFFER_MAX_AGE_S = 45;
const OFFER_MAX_AGE_MS = OFFER_MAX_AGE_S * 1000;

/// A console publishes the languages a phone may join in, so the phone offers
/// exactly those rather than a fixed list that promises what nobody is speaking.
///
/// This used to be 8, when the list meant "languages live right now" and
/// SLOT_COUNT was 2. Since 2026-08-30 it is the whole MENU: the running feeds
/// plus every language the console would START on request (each entry flagged
/// `onDemand`), which is bounded by the set the listener page can both speak and
/// write itself in — 76 since 2026-12-13 (it was 21, with a cap of 24). 96
/// leaves room for Chinese (Traditional), Portuguese (Portugal) and a few more
/// without a server change, and is still nowhere near enough for anyone to use a
/// room key as free storage: 96 entries of an 8-char code and a 48-char name is
/// under 6 KB, expiring in three minutes.
///
/// The bandwidth this costs is the menu read, not the write. A phone waiting on
/// a printed QR polls `feeds` every 5s; fifty of them reading a ~4 KB menu is
/// about 2.4 MB a minute before anyone joins, against the ~0.7 MB the 21-entry
/// menu cost. Nothing here rate-limits by bytes, so this is a cost and not a
/// failure.
///
/// Raising this does NOT raise what a console will actually run. The number of
/// simultaneous sessions is the operator's own ceiling in Settings, applied on
/// the console where the API key lives; this only bounds what may be written
/// into a room.
const MAX_FEEDS = 96;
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
/// The console's bucket is keyed on VERIFIED identity, not on the action name.
/// A request only counts there once its secret has been checked against the
/// claim it holds — so a reconnect storm cannot lock the console out, and a
/// deliberate same-address attacker cannot spend the console's bucket either,
/// because without the secret their "pull-offers" is counted with the phones.
///
/// It costs nothing in guessing terms: a room lives 180 seconds, so even
/// spending a room's entire lifetime at this rate buys ~7,200 attempts against
/// 387 million codes — a 0.002% chance. The keyspace defends the rooms; this
/// defends the bill.
const RATE_LIMIT_MAX = 2400;
/// SIGNAL_RATE_LIMIT_MAX overrides the ceiling above. Only a positive integer
/// counts; anything else keeps RATE_LIMIT_MAX, so a typo cannot shrink the
/// bucket a whole congregation shares.
const RATE_LIMIT_WINDOW_S = 60;

/// `false` (any case, surrounding space ignored) turns a kill switch off.
/// Unset, blank, and every other value leave today's behavior.
function envIsFalse(name: string): boolean {
  return process.env[name]?.trim().toLowerCase() === "false";
}

/// `true` (any case) opts into a stricter check. Unset stays off.
function envIsTrue(name: string): boolean {
  return process.env[name]?.trim().toLowerCase() === "true";
}

/// Whether this deployment sells plans (DEPLOY.md, "Billing is off by
/// default"). Only `true` turns it on. One variable for both sides: the
/// console reads VITE_BILLING_ENABLED at build time and this reads it at run
/// time (Vercel gives both the same env), so they cannot disagree. Off, a phone room
/// needs a sign-in (when there are accounts at all) and no plan.
function billingEnabled(): boolean {
  return process.env.VITE_BILLING_ENABLED?.trim().toLowerCase() === "true";
}

/// A positive integer from the environment, or `fallback`.
function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

const ROOM_PATTERN = /^[ABCDEFGHJKLMNPQRTWXY3456789]{6}$/;
const PEER_PATTERN = /^[0-9a-f]{8,64}$/;
/// The console's room secret: at least 16 random bytes, as hex or base64url.
/// Unlike a room code it is never read aloud or printed, so it can be long.
///
/// PAIRED with `isValidHostSecret` in web/src/lib/signaling.ts, which the
/// console checks its stored secret against before presenting it. Kept inlined
/// here because api/ files cannot import (see the header); change both together.
const HOST_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;
/// BCP-47-ish language tag the listener wants. Kept opaque here — the console
/// decides whether it has a feed for it; this only bounds what can be stored.
const LANG_PATTERN = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{2,8})?$/;

/// What kind of peer an offer comes from. Absent means a listener's phone,
/// which is every offer this server saw before 2026-09-08 and still the
/// overwhelming majority — so the field is optional and its absence is never a
/// fault. An enum rather than a free string because it is echoed back to the
/// console, and a console that switches on it must not be handed a value the
/// server invented no bound for.
const PEER_ROLES = new Set(["listener", "remote"]);

/// The actions that act AS the console on a room, and so are checked against
/// its claim before anything else — including before they are counted, since
/// which rate bucket they belong to depends on whether the check passed.
///
/// Not `claim-room` or `release-room`: the first is by nature made before there
/// is a claim to check against, and the second is one request per stop. Both
/// count with the phones.
const VERIFIED_HOST_ACTIONS = new Set(["pull-offers", "answer", "publish-feeds", "ice"]);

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
/// is trying to answer it (see RATE_LIMIT_MAX). "host" here means the caller
/// has already PROVED it is the console — the secret it presented matched the
/// room's claim — so a same-address client without the secret cannot spend the
/// console's bucket by naming a console action.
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
    const limit = envPositiveInt("SIGNAL_RATE_LIMIT_MAX", RATE_LIMIT_MAX);
    if (typeof count !== "number" || count <= limit) return null;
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
/// The secret of the console that last TOOK the room, kept for half a day
/// after the claim itself has lapsed. Read only by `bind-room`: a code some
/// other console was using this recently is not free to be bound.
const lastHostKey = (room: string) => `sig:${room}:was`;
/// Set by a phone's pull-answer while it is still waiting; read by pull-offers
/// before it throws a stale offer away (see OFFER_MAX_AGE_S).
const waitKey = (room: string, peer: string) => `sig:${room}:wait:${peer}`;

/// The outcome of checking a console-side request against the room's claim.
///
/// `allowed` is whether the action may go ahead. `verified` is the stronger
/// statement that the presented secret IS the room's claim — the only basis on
/// which a request is counted in the console's rate bucket. An unclaimed room
/// allows an action without verifying anyone.
interface HostCheck {
  allowed: boolean;
  verified: boolean;
  /// Why an unclaimed room was not taken (or a held one not kept): the caller
  /// has no plan, is not signed in at all, or the code is bound to another
  /// organization. Absent for every other outcome.
  refused?: "no_plan" | "not_signed_in" | "room_bound" | "unconfirmed" | "signalling_disabled";
}

/// Checks `host` against the room's claim, and — when `renew` is set, which is
/// pull-offers — keeps the claim alive or takes the room if it is free.
///
/// A request with NO secret is refused outright. An UNCLAIMED room says yes to
/// any well-formed secret (and, when renewing, takes it). A CLAIMED room says
/// yes only to the secret that claimed it.
///
/// The renewing path is one command in the steady state: GETEX reads the
/// claim and pushes its expiry out in the same trip, where the earlier GET +
/// EXPIRE was two. On a room nobody holds GETEX returns null and sets nothing,
/// and the request's own secret is then written with SET NX — so the console
/// takes an empty room on its first poll, and a claim that lapsed during a
/// long outage is re-taken by the console coming home rather than left open
/// for whoever asks next. If that SET loses a race with another console, one
/// GET settles whose the room is.
async function checkHost(
  room: string,
  host: string | undefined,
  renew: boolean,
  auth: unknown,
): Promise<HostCheck> {
  // No secret, no console. The allowance for consoles that predated claims
  // expired on 2026-10-01 (see the header); every console now claims on start.
  if (host === undefined) return { allowed: false, verified: false };
  let held: unknown;
  if (renew) {
    held = await redis(["GETEX", hostKey(room), "EX", ROOM_TTL_SECONDS]);
    if (held == null) {
      // TAKING a room is what a plan pays for (see roomAccess), and a bound
      // code is only its organization's to take (see codeStatus).
      // SIGNAL_ENABLED=false refuses a room that does not already exist. A
      // service that already holds its code keeps polling.
      if (envIsFalse("SIGNAL_ENABLED")) {
        return { allowed: false, verified: false, refused: "signalling_disabled" };
      }
      const taking = await mayTake(room, auth);
      if (taking.refused) return { allowed: false, verified: false, refused: taking.refused };
      const set = await redis(["SET", hostKey(room), claimValue(host, !taking.confirmed), "NX", "EX", ROOM_TTL_SECONDS]);
      if (set === "OK") {
        await rememberHost(room, host);
        return { allowed: true, verified: true };
      }
      held = await redis(["GET", hostKey(room)]);
    } else if (typeof held === "string" && sameSecret(claimOf(held).secret, host)) {
      return recheckHeld(room, host, held, auth);
    }
  } else {
    held = await redis(["GET", hostKey(room)]);
  }
  // Still nobody's (the race above lost AND the winner lapsed in the same
  // microseconds): treated as the unclaimed room it is. The next poll claims.
  if (typeof held !== "string") return { allowed: true, verified: false };
  const match = sameSecret(claimOf(held).secret, host);
  return { allowed: match, verified: match };
}

/// A claim is stored as "<secret>.<unix seconds it was last checked against a
/// plan>". The secret's alphabet (HOST_PATTERN) has no dot, so the split is
/// unambiguous; a claim written before the stamp existed has none.
///
/// `askSoon` back-dates the stamp so the re-check (recheckHeld) comes due in
/// two minutes rather than twelve hours: for a room taken while nobody could
/// say whose its code is. The format is unchanged, so a claim means the same
/// thing to the code before this and after it.
///
/// Such a stamp is also made ODD, and every other stamp EVEN: one second of
/// precision spent so that the re-check can tell a room nobody has vouched
/// for from one that has simply been open twelve hours (see `unvouched`)
/// without a second field the older code would misread.
function claimValue(host: string, askSoon = false): string {
  const now = Math.floor(Date.now() / 1000);
  const stamp = askSoon ? (now - RECHECK_SECONDS + UNCONFIRMED_RECHECK_SECONDS) | 1 : now & ~1;
  return `${host}.${stamp}`;
}

/// Whether this claim was written without an answer to whose the code is.
/// (A claim written by the code before this one has an odd stamp half the
/// time; the cost of reading it as unvouched is one sign-in grace it does not
/// get, twelve hours on, and only if its sign-in is stale at that moment.)
function unvouched(checkedAt: number): boolean {
  return checkedAt % 2 === 1;
}

/// Notes which console took the room, for `bind-room` (see lastHostKey).
///
/// Never over ANOTHER console's note. A console that grabs a room while its
/// usual console is away (the old race, still possible on an unbound code)
/// must not thereby become "the console that was using it" and so be allowed
/// to bind the code: the note stays the first console's until it expires.
const REMEMBER_SCRIPT =
  "local was = redis.call('GET', KEYS[1]) if was == false or was == ARGV[1] then return redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2]) end return nil";

async function rememberHost(room: string, host: string): Promise<void> {
  await redis(["EVAL", REMEMBER_SCRIPT, 1, lastHostKey(room), host, RECHECK_SECONDS + RECHECK_SIGNIN_GRACE_SECONDS]);
}
function claimOf(value: string): { secret: string; checkedAt: number | null } {
  const dot = value.lastIndexOf(".");
  if (dot < 0) return { secret: value, checkedAt: null };
  const at = Number(value.slice(dot + 1));
  return { secret: value.slice(0, dot), checkedAt: Number.isFinite(at) ? at : null };
}

/// How long a room may stay open on one check of its plan. Longer than any
/// event, so billing never interrupts one; short enough that a console left
/// polling (or a script) cannot hold a room for weeks after its trial or plan
/// has ended.
const RECHECK_SECONDS = 12 * 3600;
/// A stale sign-in at the moment of the re-check (a laptop that slept) is
/// given this long to refresh before the room is refused.
const RECHECK_SIGNIN_GRACE_SECONDS = 3600;
/// How soon a room is asked about again when it was taken, or kept, without
/// an answer to whose its code is.
const UNCONFIRMED_RECHECK_SECONDS = 120;

/// The holder of `room` keeping it, called only right after GETEX renewed the
/// claim (so it cannot lapse mid-check; the restamp's XX never creates one).
/// Usually nothing to do: the claim was
/// checked against a plan under RECHECK_SECONDS ago. Past that, the plan is
/// asked again — "yes" (or Supabase unreachable) restamps the claim; no plan
/// refuses; a sign-in that will not verify is tolerated for an hour, then
/// refused.
/// Restamps a held claim — only while it is still exactly the claim this
/// request read. A plain SET (even XX) could land after the console was
/// stopped and another took the room, and hand the room back to the stale one.
const RESTAMP_SCRIPT =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL') end return nil";

async function restamp(room: string, held: string, host: string, askSoon = false): Promise<void> {
  await redis(["EVAL", RESTAMP_SCRIPT, 1, hostKey(room), held, claimValue(host, askSoon)]);
}

/// Gives a claim up — only while it is still the one this request read.
const DROP_SCRIPT = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

async function recheckHeld(room: string, host: string, held: string, auth: unknown): Promise<HostCheck> {
  const { checkedAt } = claimOf(held);
  const now = Math.floor(Date.now() / 1000);
  if (checkedAt === null) {
    // Taken before the stamp existed: start its clock now.
    await restamp(room, held, host);
    return { allowed: true, verified: true };
  }
  const age = now - checkedAt;
  if (age < RECHECK_SECONDS) return { allowed: true, verified: true };
  // The same two questions as taking the room. The second matters for a room
  // taken while Supabase could not say whose the code is (its stamp was
  // back-dated, so this comes two minutes later, not twelve hours).
  const taking = await mayTake(room, auth);
  if (taking.refused === "unconfirmed") {
    // Fail-closed refuses a NEW room. One already held stays through the
    // outage and is asked again soon, the same as the default fail-open path.
    await restamp(room, held, host, true);
    return { allowed: true, verified: true };
  }
  if (!taking.refused) {
    await restamp(room, held, host, !taking.confirmed);
    if (taking.confirmed) await rememberHost(room, host);
    return { allowed: true, verified: true };
  }
  // The hour's grace for a stale sign-in is for a room somebody vouched for:
  // a laptop that slept through its twelfth hour. A room nobody has vouched
  // for gets none — otherwise whoever got in while Supabase was down could
  // drop their token and keep the console's powers for another hour.
  if (
    taking.refused === "not_signed_in" &&
    !unvouched(checkedAt) &&
    age < RECHECK_SECONDS + RECHECK_SIGNIN_GRACE_SECONDS
  ) {
    return { allowed: true, verified: true };
  }
  // Refused for the code or the sign-in: the claim is DROPPED, so the code's
  // own organization finds its room free instead of "held by another
  // console" for as long as this one keeps polling (every poll renews a
  // claim before it is checked). A console whose sign-in had merely gone
  // stale takes the room again on its first poll with a fresh one. Not for
  // `no_plan`: a plan that ended mid-event keeps its room and its phones.
  if (taking.refused !== "no_plan") await redis(["EVAL", DROP_SCRIPT, 1, hostKey(room), held]);
  return { allowed: false, verified: false, refused: taking.refused };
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

/// The peer id and SDP an offer or answer carries, or the 400 that refuses
/// them. Shared by the two actions so a console's answer and a phone's offer
/// are held to exactly the same shape.
function parsePeerSdp(body: Record<string, unknown>): { peer: string; sdp: string } | Response {
  const peer = body["peer"];
  const sdp = body["sdp"];
  if (typeof peer !== "string" || !PEER_PATTERN.test(peer)) return bad("bad_peer");
  // Bytes as stored, not UTF-16 units: an offer goes into the store inside
  // JSON, where a three-byte character is three bytes and a control character
  // is six. So the JSON form is what is measured (less its two quotes). A real
  // SDP is a few KB of ASCII and its line endings double, which leaves it far
  // under the limit. The length check comes first, so nothing is serialised
  // for a string that is already too long.
  if (typeof sdp !== "string" || sdp.length === 0 || sdp.length > MAX_SDP_BYTES) return bad("bad_sdp");
  if (new TextEncoder().encode(JSON.stringify(sdp)).length - 2 > MAX_SDP_BYTES) return bad("bad_sdp");
  return { peer, sdp };
}

function bad(error: string, status = 400): Response {
  return Response.json({ error }, { status });
}

/// Cloudflare TURN, configured by two environment variables. Credentials are
/// handed out to any verified room holder (`check?.verified`) whose account has
/// room access, relay override, or a paid plan (with billing off, the default,
/// any member counts and lands in the trial bucket; free trials included; fails
/// closed on bad tokens or Supabase outages; self-hosted deployments without
/// Supabase use the caller address). Phones never ask: one side of a
/// connection on the relay is enough to reach a phone on isolated wifi or
/// cellular, so only the console needs credentials.
///
/// Bounded four ways: one credential set per room, reused until shortly before
/// it expires; six hours of life; a per-verified-account daily cap (IP rotation
/// cannot bypass it); and separate daily deployment caps for paid/comp vs.
/// trial accounts so free trials can never starve paying churches. Failed
/// Cloudflare calls roll back their increments. Port 53 is filtered out:
/// Cloudflare documents that browsers block it, and without trickle ICE it
/// would cost every join a timeout.
const TURN_TTL_SECONDS = 6 * 3600;
/// Reused for less than the credential lives, so a console handed the cached
/// set still has an hour of margin.
const TURN_CACHE_SECONDS = 5 * 3600;
/// Fresh credential sets per verified account per day. A real console mints one
/// per room per five hours; this only bounds a scripted account.
const TURN_MINTS_PER_ACCOUNT_PER_DAY = 20;
/// Fresh sets per day across paid/comped/self-hosted consoles.
const TURN_MINTS_PER_DAY = 1000;
/// Separate daily ceiling for trial accounts so trial traffic cannot exhaust
/// the relay for paying churches.
const TURN_TRIAL_MINTS_PER_DAY = 200;
/// Outside services get this long. A relay that is slow must cost a console a
/// few seconds once, never an event.
const OUTSIDE_TIMEOUT_MS = 3000;

const iceKey = (room: string) => `sig:${room}:ice`;
const today = () => new Date().toISOString().slice(0, 10);
const mintKey = (account: string) => `sig:icecap:${account}:${today()}`;
const globalMintKey = (tier: "paid" | "trial") => `sig:icecap:${tier}:${today()}`;

function turnConfigured(): boolean {
  return Boolean(process.env.CLOUDFLARE_TURN_KEY_ID && process.env.CLOUDFLARE_TURN_API_TOKEN);
}

/// May the signed-in caller's organization open a phone room? This is what
/// the plans sell (supabase/migrations/20261111100000_billing.sql,
/// `room_access`): a subscription, an Event Pass, or the trial. Translation on
/// an organization's own key never passes through this deployment, so the
/// phone room — the thing a console cannot do alone — is where a plan is
/// enforced.
///
/// "yes" also for a deployment without Supabase (a developer's own, with no
/// accounts to check), and when Supabase cannot be reached or answers 5xx: a
/// console about to open for an event should not be refused because of our
/// outage. Only a well-formed token gets that far (JWT_PATTERN), and a held
/// room is checked again within RECHECK_SECONDS, so an outage buys a room
/// for at most that long.
const JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

async function roomAccess(token: unknown): Promise<"yes" | "no_plan" | "not_signed_in"> {
  const url = process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) return "yes";
  // Shaped like a JWT or it is not a sign-in. Checked BEFORE any request: a
  // value fetch() refuses to put in a header (a newline, a non-Latin-1
  // character) would otherwise throw and land in the outage branch below,
  // which says yes — a room for anyone who sends one (found in review).
  if (typeof token !== "string" || token.length > 4096 || !JWT_PATTERN.test(token)) return "not_signed_in";
  const billing = billingEnabled();
  let res: Response;
  try {
    // Billing off: any organization the sign-in belongs to may open a room,
    // so ask only for the membership (no billing columns needed).
    const select = billing ? "churches(room_access)" : "church_id";
    res = await fetch(`${url}/rest/v1/memberships?select=${select}&limit=20`, {
      headers: { apikey: key, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
    });
  } catch {
    return "yes";
  }
  if (res.status === 401) return "not_signed_in";
  // A refused read (not 401) refuses a NEW room but keeps a held one, with
  // billing on or off: dropping a live room over our own misconfiguration
  // would end an event (found in review). With billing off the console words
  // `no_plan` as "cannot open rooms", not as a plan to buy.
  if (!res.ok) return res.status >= 500 ? "yes" : "no_plan";
  const rows = (await res.json().catch(() => null)) as unknown;
  if (!Array.isArray(rows)) return "yes";
  // Signed in with no organization yet (the console's naming step): nothing
  // to open a room for until it has one.
  if (!billing) return rows.length > 0 ? "yes" : "no_plan";
  return rows.some((r) => (r as { churches?: { room_access?: unknown } | null }).churches?.room_access === true)
    ? "yes"
    : "no_plan";
}

/// Whose is this room code, as far as the signed-in caller is concerned?
/// (`room_code_status`, supabase/migrations/20261111110000_room_code_binding.sql.)
///
///   "free"     nobody has bound it: every random per-session code
///   "yours"    bound to an organization the caller belongs to
///   "taken"    bound to an organization the caller does not belong to
///   "unknown"  nobody could say
///
/// "unknown" is the FAIL-OPEN answer, given exactly where roomAccess gives
/// its own and for the same reason: Supabase unreachable, slow, or answering
/// anything but a result or a rejected sign-in — including a database that
/// does not have the function yet (404) and one that will not let the caller
/// run it (403: a grant gone wrong must not close every room, random codes
/// included). An outage must not close a church's room. The caller is let in
/// and asked again soon (claimValue, recheckHeld), and the failure is logged:
/// nothing on a console's screen distinguishes "checked" from "could not
/// check", so the function log is where a protection that is silently off
/// shows up.
///
/// A caller cannot choose that branch with its token: one that is not shaped
/// like a sign-in never reaches a request, one Supabase rejects is
/// "not_signed_in", and one it accepts gets the real answer.
type CodeStatus = "free" | "yours" | "taken" | "unknown" | "not_signed_in";

async function codeStatus(room: string, token: unknown): Promise<CodeStatus> {
  const url = process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  // No accounts on this deployment: nothing is bound, and there is nothing
  // to ask again later.
  if (!url || !key) return "free";
  if (typeof token !== "string" || token.length > 4096 || !JWT_PATTERN.test(token)) return "not_signed_in";
  let res: Response;
  try {
    res = await fetch(`${url}/rest/v1/rpc/room_code_status`, {
      method: "POST",
      headers: { apikey: key, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ room_code: room }),
      signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
    });
  } catch (e) {
    console.warn(`[signal] room_code_status did not answer: ${e instanceof Error ? e.name : "error"}`);
    return "unknown";
  }
  if (res.status === 401) return "not_signed_in";
  const answer = res.ok ? ((await res.json().catch(() => null)) as unknown) : null;
  if (answer === "free" || answer === "yours" || answer === "taken") return answer;
  console.warn(`[signal] room_code_status gave no usable answer (HTTP ${res.status})`);
  return "unknown";
}

/// May the signed-in caller TAKE this room, or keep it at a re-check: a plan
/// (roomAccess), and a code that is not another organization's (codeStatus).
/// Asked together, so a claim waits on Supabase once rather than twice.
/// `confirmed` is whether the second question was actually answered; a room
/// held without an answer is asked about again soon.
async function mayTake(
  room: string,
  auth: unknown,
): Promise<{ refused?: "no_plan" | "not_signed_in" | "room_bound" | "unconfirmed"; confirmed: boolean }> {
  const [access, status] = await Promise.all([roomAccess(auth), codeStatus(room, auth)]);
  // The code first. "Another organization's" must win over "no plan": the
  // re-check keeps a room whose plan ended (billing never ends an event), and
  // a console sitting on somebody else's code must not get that kindness by
  // signing in with an account whose trial has run out.
  if (status === "taken") return { refused: "room_bound", confirmed: false };
  if (access !== "yes") return { refused: access, confirmed: false };
  if (status === "not_signed_in") return { refused: "not_signed_in", confirmed: false };
  // Unknown is fail-open unless the deployment asked to fail closed. No
  // Supabase at all answers "free" above, not "unknown", and is unchanged.
  if (status === "unknown" && envIsTrue("SIGNAL_FAIL_CLOSED")) {
    return { refused: "unconfirmed", confirmed: false };
  }
  return { confirmed: status !== "unknown" };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/// The user a sign-in token names. NOT a verification — only ever called on a
/// token Supabase has just accepted on another request (codeStatus), which is
/// what makes the claim inside it true.
function subjectOf(token: string): string | null {
  try {
    const payload = token.split(".")[1] ?? "";
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { sub?: unknown };
    return typeof json.sub === "string" && UUID_PATTERN.test(json.sub) ? json.sub : null;
  } catch {
    return null;
  }
}

/// Records `room` as `church`'s, as the service role — the only role the
/// database lets bind a code, so that every binding has passed the checks in
/// `bind-room` below. The function itself checks that `member` belongs to
/// `church`. "unknown" for anything that is not an answer.
async function bindCode(
  room: string,
  church: string,
  member: string,
  inUse: boolean,
): Promise<"bound" | "taken" | "disputed" | "unknown"> {
  const url = process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !service) return "unknown";
  try {
    const res = await fetch(`${url}/rest/v1/rpc/bind_room_code`, {
      method: "POST",
      // A new-style secret key (sb_secret_…) is not a JWT and goes in `apikey`
      // alone; a legacy service_role JWT (eyJ…) needs both.
      headers: {
        apikey: service,
        ...(service.startsWith("eyJ") ? { Authorization: `Bearer ${service}` } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ room_code: room, church, member, in_use: inUse }),
      signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
    });
    const answer = res.ok ? ((await res.json().catch(() => null)) as unknown) : null;
    if (answer === "bound") return "bound";
    // "disputed" is a code two organizations had both saved before bindings
    // existed: nobody's to bind until it is settled by hand.
    if (answer === "taken" || answer === "disputed") return answer;
    console.warn(`[signal] bind_room_code gave no usable answer (HTTP ${res.status})`);
    return "unknown";
  } catch (e) {
    console.warn(`[signal] bind_room_code did not answer: ${e instanceof Error ? e.name : "error"}`);
    return "unknown";
  }
}

/// Null on any failure: a relay that cannot be reached leaves the console
/// exactly where it was without one.
async function turnServers(): Promise<unknown[] | null> {
  try {
    const res = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${process.env.CLOUDFLARE_TURN_KEY_ID}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.CLOUDFLARE_TURN_API_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
        signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      console.warn(`[signal] Cloudflare TURN returned HTTP ${res.status}`);
      return null;
    }
    const body = (await res.json()) as { iceServers?: unknown };
    if (!Array.isArray(body.iceServers)) {
      console.warn("[signal] Cloudflare TURN returned no iceServers array");
      return null;
    }
    const servers = body.iceServers.flatMap((server) => {
      const entry = server as { urls?: unknown; username?: unknown; credential?: unknown };
      const urls = (Array.isArray(entry.urls) ? entry.urls : [entry.urls]).filter(
        (u): u is string => typeof u === "string" && !/:53(\?|$)/.test(u),
      );
      if (urls.length === 0) return [];
      return [
        {
          urls,
          ...(typeof entry.username === "string" ? { username: entry.username } : {}),
          ...(typeof entry.credential === "string" ? { credential: entry.credential } : {}),
        },
      ];
    });
    return servers.length > 0 ? servers : null;
  } catch (e) {
    console.warn(`[signal] Cloudflare TURN request failed: ${e instanceof Error ? e.name : "error"}`);
    return null;
  }
}

/// Verifies the caller's Supabase session for relay access and returns their
/// account id and tier (`paid` vs `trial`). Fails CLOSED on missing/malformed
/// tokens or Supabase errors so outages never hand out billed TURN credentials.
/// On self-hosted deployments without Supabase configured, falls back to the
/// caller IP/room in the `paid` bucket.
async function relayAccount(
  token: unknown,
  fallbackCaller: string,
): Promise<{ account: string; tier: "paid" | "trial" } | null> {
  const url = process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) return { account: fallbackCaller, tier: "paid" };
  if (typeof token !== "string" || token.length > 4096 || !JWT_PATTERN.test(token)) return null;
  try {
    const res = await fetch(
      `${url}/rest/v1/memberships?select=user_id,churches(room_access,relay_enabled,paid_access)&limit=20`,
      {
        headers: { apikey: key, Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
      },
    );
    if (!res.ok) return null;
    const rows = (await res.json()) as unknown;
    if (!Array.isArray(rows)) return null;
    let trialAccount: string | null = null;
    for (const row of rows) {
      const r = row as {
        user_id?: unknown;
        churches?: { room_access?: unknown; relay_enabled?: unknown; paid_access?: unknown } | null;
      };
      if (typeof r.user_id !== "string") continue;
      if (r.churches?.relay_enabled === true || r.churches?.paid_access === true) {
        return { account: r.user_id, tier: "paid" };
      }
      // Billing off: every organization may open a room, so every member gets
      // the relay, counted in the smaller of the two daily buckets.
      if ((r.churches?.room_access === true || !billingEnabled()) && trialAccount === null) {
        trialAccount = r.user_id;
      }
    }
    return trialAccount ? { account: trialAccount, tier: "trial" } : null;
  } catch {
    return null;
  }
}

/// The relay for `room`, for any console already verified as its holder.
async function relayFor(
  room: string,
  auth: unknown,
  fallbackCaller: string,
): Promise<unknown[] | null> {
  if (!turnConfigured()) return null;
  const caller = await relayAccount(auth, fallbackCaller);
  if (!caller) return null;
  const cached = await redis(["GET", iceKey(room)]);
  if (typeof cached === "string") {
    try {
      const parsed = JSON.parse(cached) as unknown;
      if (Array.isArray(parsed)) return parsed;
    } catch {
      /* re-mint below */
    }
  }
  const tierKey = globalMintKey(caller.tier);
  const tierLimit = caller.tier === "paid" ? TURN_MINTS_PER_DAY : TURN_TRIAL_MINTS_PER_DAY;
  // Atomically claim a daily slot BEFORE hitting Cloudflare so concurrent
  // requests cannot overshoot the caps, and roll the counters back if
  // Cloudflare fails so an upstream outage never burns anyone's daily quota.
  const mints = await redis(["INCR", mintKey(caller.account)]);
  if (mints === 1) await redis(["EXPIRE", mintKey(caller.account), 86_400]);
  if (typeof mints !== "number" || mints > TURN_MINTS_PER_ACCOUNT_PER_DAY) {
    if (typeof mints === "number") await redis(["DECR", mintKey(caller.account)]);
    return null;
  }
  const all = await redis(["INCR", tierKey]);
  if (all === 1) await redis(["EXPIRE", tierKey, 86_400]);
  if (typeof all !== "number" || all > tierLimit) {
    await redis(["DECR", mintKey(caller.account)]);
    if (typeof all === "number") await redis(["DECR", tierKey]);
    return null;
  }

  const servers = await turnServers();
  if (!servers) {
    await Promise.all([
      redis(["DECR", mintKey(caller.account)]),
      redis(["DECR", tierKey]),
    ]);
    return null;
  }

  await redis(["SET", iceKey(room), JSON.stringify(servers), "EX", TURN_CACHE_SECONDS]);
  return servers;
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

  // A malformed secret is refused before the store is touched, on every action
  // that carries one. An absent secret is refused by checkHost, after it has
  // been counted with the phones.
  const host = body["host"];
  if (host !== undefined && (typeof host !== "string" || !HOST_PATTERN.test(host))) {
    return bad("bad_host");
  }

  try {
    // Console-side actions are checked against the claim BEFORE they are
    // counted, because the check decides which bucket they count in: a
    // verified console in its own, everyone else with the phones. Their
    // payloads are validated first so a malformed request costs the store
    // nothing at all — the same order every other action has always had.
    let check: HostCheck | null = null;
    if (VERIFIED_HOST_ACTIONS.has(String(action))) {
      if (action === "answer") {
        const parsed = parsePeerSdp(body);
        if (parsed instanceof Response) return parsed;
      } else if (action === "publish-feeds" && !parseFeeds(body["feeds"])) {
        return bad("bad_feeds");
      }
      check = await checkHost(room, host, action === "pull-offers", body["auth"]);
    }

    // Counted after parsing, because which bucket a request belongs to depends
    // on what it asks for — and, for the console's actions, on whether it
    // proved who it is. A request that never parsed costs the store nothing
    // and needs no counting.
    const wait = await rateLimitWait(request, check?.verified ? "host" : "phone");
    if (wait !== null) {
      // A phone told to wait polls nothing until the wait is over, so its last
      // "still waiting" mark (pull-answer, below) would lapse under a
      // Retry-After longer than the mark — and the console, coming back from
      // the very restart that caused the storm, would throw away the offer of
      // a phone that is doing exactly what it was told. So the refusal itself
      // marks the phone, for the wait plus the usual allowance. One command
      // per THROTTLED answer poll only; best-effort, because a 502 here would
      // read to the phone as a failed join rather than a busy minute.
      const peer = body["peer"];
      if (action === "pull-answer" && typeof peer === "string" && PEER_PATTERN.test(peer)) {
        try {
          await redis(["SET", waitKey(room, peer), "1", "EX", wait + OFFER_MAX_AGE_S]);
        } catch {
          /* the mark is a courtesy; the 429 is the answer */
        }
      }
      return Response.json(
        { error: "rate_limited" },
        { status: 429, headers: { "Retry-After": String(wait) } },
      );
    }
    if (check?.refused === "not_signed_in") return bad("not_signed_in", 401);
    if (check?.refused === "no_plan") return bad("no_plan", 402);
    // 409 like room_taken, but a different fix: waiting will not help, the
    // code is another organization's.
    if (check?.refused === "room_bound") return bad("room_bound", 409);
    if (check?.refused === "unconfirmed") return bad("binding_unconfirmed", 503);
    if (check?.refused === "signalling_disabled") return bad("signalling_disabled", 503);
    if (check && !check.allowed) return bad("not_host", 403);

    switch (action) {
      case "offer": {
        const parsed = parsePeerSdp(body);
        if (parsed instanceof Response) return parsed;
        const { peer, sdp } = parsed;
        const lang = body["lang"];
        if (lang !== undefined && (typeof lang !== "string" || !LANG_PATTERN.test(lang))) {
          return bad("bad_lang");
        }
        const role = body["role"];
        if (role !== undefined && (typeof role !== "string" || !PEER_ROLES.has(role))) {
          return bad("bad_role");
        }
        // Stamped HERE, not by the phone: a phone's clock is whatever its owner
        // set, and this stamp decides whether a console throws the offer away.
        await redis([
          "RPUSH",
          offersKey(room),
          JSON.stringify({
            peer,
            sdp,
            at: Date.now(),
            ...(lang === undefined ? {} : { lang }),
            // "listener" is not stored: it is the default a missing field
            // already means, and writing both spellings would give the console
            // two ways to read one state.
            ...(role === undefined || role === "listener" ? {} : { role }),
          }),
        ]);
        // Bounded by dropping the OLDEST, never by refusing the newest: a
        // refusal would let anyone with the door code keep the queue full and
        // every real phone out, where a trim only costs offers that have
        // waited longest (and a phone whose offer is lost simply asks again).
        await redis(["LTRIM", offersKey(room), -MAX_QUEUED_OFFERS, -1]);
        // Refreshed on every push so a busy room stays alive, and an abandoned
        // one disappears on its own without a sweeper.
        await redis(["EXPIRE", offersKey(room), ROOM_TTL_SECONDS]);
        return Response.json({ ok: true });
      }

      case "claim-room": {
        if (typeof host !== "string") return bad("bad_host");
        // NX: the first console to claim a room holds it. Same TTL as the room's
        // other keys and refreshed by every pull-offers, so a console that
        // vanishes releases its code within minutes — and one that comes back
        // sooner re-claims below, because it presents the same secret.
        //
        // This is the console's EARLY answer, asked before it opens so that a
        // taken code is reported before anyone is listening. The poll would
        // claim the room anyway (checkHost); what this adds is the 409 in
        // time for the operator to act on it.
        // The same console again — restarted after a crash, or a second tab of
        // the same booth laptop — keeps its room without being asked again
        // what it pays for (see checkHost).
        // GETEX: renewed BEFORE any re-check, so the claim cannot lapse (and
        // be taken by another console) while the plan is being asked about —
        // the restamp's XX then only ever writes over our own claim.
        const current = await redis(["GETEX", hostKey(room), "EX", ROOM_TTL_SECONDS]);
        if (typeof current === "string") {
          if (!sameSecret(claimOf(current).secret, host)) return bad("room_taken", 409);
          const kept = await recheckHeld(room, host, current, body["auth"]);
          if (kept.refused === "not_signed_in") return bad("not_signed_in", 401);
          if (kept.refused === "no_plan") return bad("no_plan", 402);
          if (kept.refused === "room_bound") return bad("room_bound", 409);
          return Response.json({ ok: true });
        }
        // A room nobody holds yet. SIGNAL_ENABLED=false stops new rooms and
        // leaves one this console already holds (the branch above) alone.
        if (envIsFalse("SIGNAL_ENABLED")) return bad("signalling_disabled", 503);
        const taking = await mayTake(room, body["auth"]);
        if (taking.refused === "not_signed_in") return bad("not_signed_in", 401);
        if (taking.refused === "no_plan") return bad("no_plan", 402);
        if (taking.refused === "room_bound") return bad("room_bound", 409);
        if (taking.refused === "unconfirmed") return bad("binding_unconfirmed", 503);
        const claim = claimValue(host, !taking.confirmed);
        const set = await redis(["SET", hostKey(room), claim, "NX", "EX", ROOM_TTL_SECONDS]);
        if (set === "OK") {
          await rememberHost(room, host);
          return Response.json({ ok: true });
        }
        const held = await redis(["GET", hostKey(room)]);
        if (typeof held !== "string") {
          // Expired between the SET and the GET — a gap of microseconds, but a
          // console told "taken" about a room nobody holds would be told to go
          // change its printed code for no reason. One more try settles it.
          const again = await redis(["SET", hostKey(room), claim, "NX", "EX", ROOM_TTL_SECONDS]);
          if (again !== "OK") return bad("room_taken", 409);
          await rememberHost(room, host);
          return Response.json({ ok: true });
        }
        // The same console again — restarted after a crash, or a second tab of
        // the same booth laptop — is not a conflict, and its claim is renewed.
        if (sameSecret(claimOf(held).secret, host)) {
          await redis(["EXPIRE", hostKey(room), ROOM_TTL_SECONDS]);
          return Response.json({ ok: true });
        }
        // 409, not 403: the room exists and is somebody else's. On a fixed code
        // the operator's fix is a different code, and the console says so.
        return bad("room_taken", 409);
      }

      // Records a permanent code as the caller's organization's. Asked by
      // Settings when the code is typed (so a clash is found before a sign is
      // printed) and again each time a session opens the room.
      //
      // `bound: false` is "could not say" — no accounts on this deployment,
      // Supabase not answering — and changes nothing for the console: the
      // code is used as it always was.
      case "bind-room": {
        if (typeof host !== "string") return bad("bad_host");
        const church = body["church"];
        if (typeof church !== "string" || !UUID_PATTERN.test(church)) return bad("bad_church");
        const auth = body["auth"];
        // Nothing to bind to, or no way to: said before anything is asked. In
        // particular codeStatus answers "free" WITHOUT asking on a deployment
        // with no accounts, and nothing may be bound in the name of a token
        // nobody verified.
        const configured =
          (process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL) &&
          (process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.VITE_SUPABASE_PUBLISHABLE_KEY) &&
          process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (!configured) return Response.json({ bound: false });
        // Asked with the caller's own token: this is also what proves the
        // token is a real sign-in before anything is done in its name.
        const status = await codeStatus(room, auth);
        if (status === "not_signed_in") return bad("not_signed_in", 401);
        if (status === "taken") return bad("room_bound", 409);
        if (status === "unknown") return Response.json({ bound: false });
        if (status === "free") {
          // A NEW binding, so the code must not be somebody else's room right
          // now, or have been within the last half day (see lastHostKey).
          // Without this, anyone could bind the random code on a church's
          // screen, wait for its uplink to drop for three minutes, and be the
          // only one allowed to take the room when it came back.
          const held = await redis(["GET", hostKey(room)]);
          if (typeof held === "string" && !sameSecret(claimOf(held).secret, host)) return bad("room_taken", 409);
          const last = await redis(["GET", lastHostKey(room)]);
          if (typeof last === "string" && !sameSecret(last, host)) return bad("room_taken", 409);
        }
        const member = typeof auth === "string" ? subjectOf(auth) : null;
        if (!member) return Response.json({ bound: false });
        // "In use" is only taken from a console that holds the room: it is
        // what keeps a code from being pruned, so it must not be claimable
        // for a code the caller never opened.
        let inUse = false;
        if (body["inUse"] === true) {
          const holder = await redis(["GET", hostKey(room)]);
          inUse = typeof holder === "string" && sameSecret(claimOf(holder).secret, host);
        }
        const answer = await bindCode(room, church, member, inUse);
        if (answer === "taken") return bad("room_bound", 409);
        // Not an error for the console: the code works as it always has. It
        // is just nobody's yet, and the operator should know that.
        if (answer === "disputed") return Response.json({ bound: false, disputed: true });
        return Response.json({ bound: answer === "bound" });
      }

      case "release-room": {
        if (typeof host !== "string") return bad("bad_host");
        // Only the holder may let go, so the check is GET-and-compare rather
        // than a bare DEL. Not atomic: the claim could lapse and be re-taken by
        // another console between the two commands, and this DEL would then
        // take that console's fresh claim. The window is microseconds and the
        // cost is nil — its next poll re-claims (checkHost) — so a Lua script
        // would buy exactness nobody would ever notice.
        //
        // Why this exists: a permanent code rehearsed on the office laptop
        // used to be held for up to three minutes after that console stopped,
        // and the booth laptop — a different browser, a different secret —
        // that went live minutes later was told the church's own code was
        // somebody else's. Stopping now hands the code back at once.
        const held = await redis(["GET", hostKey(room)]);
        const ours = typeof held === "string" && sameSecret(claimOf(held).secret, host);
        if (ours) await redis(["DEL", hostKey(room)]);
        // ok either way: a console that lost its claim while stopping has
        // nothing to release, and is stopping regardless.
        return Response.json({ ok: true, released: ours });
      }

      case "pull-offers": {
        // The claim was checked — and renewed or taken — in checkHost above.
        // LPOP with a count both reads and clears in one round trip, so two
        // consoles polling the same room cannot hand back the same offer twice.
        const raw = await redis(["LPOP", offersKey(room), MAX_OFFERS_PER_PULL]);
        const entries = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
        const now = Date.now();
        const offers: { peer: string; sdp: string; lang?: string; role?: string }[] = [];
        for (const entry of entries) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(String(entry)) as Record<string, unknown>;
          } catch {
            continue;
          }
          const peer = parsed["peer"];
          const sdp = parsed["sdp"];
          if (typeof peer !== "string" || typeof sdp !== "string") continue;
          // The phone behind this stopped waiting long ago; answering it would
          // cost a listener slot and possibly a billed feed for nobody. An
          // entry with no stamp predates stamping and is kept, since it could
          // only have been pushed in the seconds around a deploy.
          //
          // Unless the phone is still asking: a phone waiting out a 429 has a
          // deadline longer than this allowance, and says so with its wait
          // mark. One EXISTS per STALE offer only — the ordinary, fresh offer
          // pays nothing for this.
          const at = parsed["at"];
          if (typeof at === "number" && now - at > OFFER_MAX_AGE_MS) {
            const waiting = await redis(["EXISTS", waitKey(room, peer)]);
            if (waiting !== 1) continue;
          }
          const lang = parsed["lang"];
          // Re-checked on the way out rather than trusted because it came from
          // the store, exactly as the feed list is: the console switches on
          // this, and what stands behind it is knowledge of a room code.
          const role = parsed["role"];
          offers.push({
            peer,
            sdp,
            ...(typeof lang === "string" ? { lang } : {}),
            ...(typeof role === "string" && PEER_ROLES.has(role) ? { role } : {}),
          });
        }
        return Response.json({ offers });
      }

      case "answer": {
        // Validated and checked against the claim above: the one action that
        // puts audio in a congregant's ears, so the one where an impostor with
        // the door-sign code would do the most harm.
        const parsed = parsePeerSdp(body);
        if (parsed instanceof Response) return parsed;
        await redis(["SET", answerKey(room, parsed.peer), parsed.sdp, "EX", ROOM_TTL_SECONDS]);
        return Response.json({ ok: true });
      }

      case "pull-answer": {
        const peer = body["peer"];
        if (typeof peer !== "string" || !PEER_PATTERN.test(peer)) return bad("bad_peer");
        const sdp = await redis(["GET", answerKey(room, peer)]);
        if (typeof sdp !== "string") {
          // Still waiting, and saying so: this mark is what lets pull-offers
          // keep an offer older than OFFER_MAX_AGE_S whose phone is in fact
          // still holding on (a throttled phone extends its own deadline by the
          // Retry-After). One extra command per poll, and only while a phone
          // is waiting — the answered path below pays nothing.
          await redis(["SET", waitKey(room, peer), "1", "EX", OFFER_MAX_AGE_S]);
          return Response.json({ sdp: null });
        }
        // Consumed on read: a listener applies an answer exactly once, and
        // leaving it behind would let a reconnect pick up a dead session.
        await redis(["DEL", answerKey(room, peer)]);
        return Response.json({ sdp });
      }

      case "publish-feeds": {
        // Validated and checked against the claim above.
        const feeds = parseFeeds(body["feeds"]);
        if (!feeds) return bad("bad_feeds");
        // Same TTL as the offer list, refreshed on every publish: the languages
        // are only meaningful while the console that serves them is running, and
        // a stale list would offer a phone a language nobody is speaking.
        await redis(["SET", feedsKey(room), JSON.stringify(feeds), "EX", ROOM_TTL_SECONDS]);
        return Response.json({ ok: true });
      }

      // Relay credentials, for the console that holds this room and is
      // signed in (see relayFor). Null when that is not this request, the
      // deployment has no relay, or the relay is unreachable — the console
      // then connects directly, as it always has.
      case "ice": {
        if (!check?.verified) return Response.json({ iceServers: null });
        const fallbackCaller = clientAddress(request) ?? room;
        return Response.json({ iceServers: await relayFor(room, body["auth"], fallbackCaller) });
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
