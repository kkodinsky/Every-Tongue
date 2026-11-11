/// The rules for feeds a CONGREGANT asks for, rather than ones the operator
/// configured.
///
/// The two configured slots exist because someone at the sound desk decided
/// last Tuesday which languages Sunday would be in. That decision cannot
/// anticipate a Korean family walking in, and on 2026-08-30 it didn't: nobody
/// had configured Korean, so they sat through the service in English. An
/// on-demand feed is the answer — a phone asks for a language, the console
/// opens one more Gemini session for it, and drops it again when the last
/// phone listening to it has gone.
///
/// Every rule here costs real money, because every on-demand feed is another
/// Live API session billed to the church's own key. So the logic is pure and
/// tested rather than woven into the store: how many may run, and when one
/// stops, are exactly the questions a treasurer would ask, and they should be
/// answerable by reading one file.
import type { Language } from "./languages";
import type { RoomFeed } from "./signaling";

/// How long an on-demand feed keeps running after its last listener leaves.
///
/// NOT zero, and the reason is the phone that comes back. WebRTC reports
/// `failed` several seconds after a phone leaves wifi range, walks into the
/// foyer, or has its battery saver close the tab; the listener page then shows
/// the join panel again and the congregant taps Start listening a second time —
/// with a FRESH peer id, so the console cannot tell a returning listener from a
/// new one. Reaping at the instant the count hits zero would therefore charge
/// every one of those returns another full Gemini start (socket, setup, ~3-4 s
/// before the first audio), during a sermon, repeatedly.
///
/// NOT ten minutes either: it is the church's key, and a feed nobody is on is
/// a session nobody is hearing. Ninety seconds covers a walk to the foyer and
/// back, a lock/unlock, and a wifi handover, and costs at worst a minute and a
/// half of one session after the room has genuinely emptied.
export const ON_DEMAND_GRACE_MS = 90_000;

/// How long a joining phone's answer waits for a brand-new feed's audio graph.
///
/// Below the listener page's own 25 s answer timeout ON PURPOSE. A console
/// that waits longer than the phone does produces the worst outcome available:
/// the phone gives up, the console keeps holding a peer that will never
/// connect, and the feed it started has a listener the sweep can see but nobody
/// can hear. Giving up first means the peer is dropped, the phone is told
/// honestly that its language could not be started, and the sweep reaps the
/// half-born feed on the ordinary schedule.
///
/// Gemini's first audio lands ~3-4 s after the socket opens, so this is roughly
/// five times the expected wait — generous enough that a slow church uplink is
/// not mistaken for a failure.
export const ON_DEMAND_START_TIMEOUT_MS = 20_000;

/// How long before a paid-for slice runs out an empty feed is finally stopped.
///
/// Included time is bought ten minutes at a time, up front, and never
/// refunded (api/gemini-token.ts). Stopping such a feed ninety seconds after
/// its last listener left saved nothing — the slice was already spent — and
/// made the next ask buy another: anyone holding the door code could ask for a
/// language, leave, wait out the grace period and ask again, a full slice per
/// lap for a minute and a half of nobody listening (2026-11-11 review).
///
/// So an empty feed on included time now runs out the slice it has already
/// paid for. (The deployment's own Google bill is by use, so an abandoned feed
/// now costs US about eight minutes of session rather than one and a half. The
/// organization has paid for those minutes; that is the trade.) A phone that asks again inside it lands on the running feed and
/// costs nothing, and the loop is held to about a slice every eight and a half
/// minutes — close to what one real listener costs. It is stopped this long BEFORE the slice ends, because
/// the engine reconnects just short of the ten-minute mark and that reconnect
/// is what would buy the next one.
export const ON_DEMAND_PAID_MARGIN_MS = 90_000;

/// How many empty, held feeds may be put out, inside the window below, to
/// make room for a language somebody is asking for now.
///
/// Holding empty feeds to the end of their slice has a cost of its own: they
/// keep their place under the operator's ceiling, and a visitor whose language
/// needs that place is refused — for minutes, by feeds nobody is on. So when
/// the ceiling is full, the empty feed that has waited longest gives way.
/// (Its slice is debited either way; stopping it costs the organization
/// nothing.)
///
/// But not without limit, or the loop the hold closed is open again: ask for
/// two languages, leave, and then every new language evicts an old one and
/// buys a slice. The limit is a count over a window rather than a gap between
/// evictions, because a real room arrives in bursts — two families through the
/// door together must both be served — while the loop is steady. Three in a
/// quarter of an hour serves the burst and holds what the loop can add to an
/// average of one slice per five minutes (three at once, then none until the
/// window moves on). A visitor is refused only when a fourth eviction is
/// needed inside fifteen minutes with every place held by a feed nobody is on,
/// and then for about eight and a half minutes at the very worst: the feeds
/// in the way were started by those evictions, and each runs out its slice by
/// then. Silence outranks spend, and that is as far as spend is allowed to
/// push it.
export const ON_DEMAND_EVICTIONS_PER_WINDOW = 3;
export const ON_DEMAND_EVICT_WINDOW_MS = 15 * 60_000;

/// Which empty feed should give way to a new request, or null when none may.
///
/// Only a feed that has been empty past the grace period — one that is still
/// up purely because its slice is paid for — and only while this session has
/// evictions left in the window. The one empty longest goes first.
export function pickEviction(
  feeds: readonly OnDemandFeedState[],
  nowMs: number,
  evictionsMs: readonly number[],
  graceMs: number = ON_DEMAND_GRACE_MS,
  max: number = ON_DEMAND_EVICTIONS_PER_WINDOW,
  windowMs: number = ON_DEMAND_EVICT_WINDOW_MS,
): string | null {
  if (evictionsMs.filter((at) => nowMs - at < windowMs).length >= max) return null;
  let pick: OnDemandFeedState | null = null;
  for (const feed of feeds) {
    if (feed.idleSinceMs === null || nowMs - feed.idleSinceMs < graceMs) continue;
    if (pick === null || feed.idleSinceMs < (pick.idleSinceMs as number)) pick = feed;
  }
  return pick?.language ?? null;
}

/// One extra feed the console started because a phone asked for it.
export interface OnDemandFeedState {
  language: string;
  /// When this feed last had no listener at all, or null while someone is on
  /// it. The clock the grace period is measured against.
  idleSinceMs: number | null;
  /// When the slice of included time this feed is running on ends, or null /
  /// absent on the organization's own key (billed by use, so there is nothing
  /// prepaid to run out). See ON_DEMAND_PAID_MARGIN_MS.
  paidUntilMs?: number | null;
}

/// Which on-demand feeds have been empty long enough to stop, and the updated
/// idle marks to carry into the next sweep.
///
/// Pure, so the grace period can be tested without a WebSocket, a phone, or a
/// clock: the caller passes what the phones are currently asking for and the
/// marks from last time, and gets back the marks for next time plus the
/// languages to shut down.
///
/// `demanded` is the set of languages the peers CURRENTLY registered have
/// asked for — including peers still negotiating, which is what stops a feed
/// being reaped in the seconds between starting it and its listener arriving.
export function sweepOnDemand(
  feeds: readonly OnDemandFeedState[],
  demanded: ReadonlySet<string>,
  nowMs: number,
  graceMs: number = ON_DEMAND_GRACE_MS,
): { idleSinceMs: Map<string, number | null>; stop: string[] } {
  const idleSinceMs = new Map<string, number | null>();
  const stop: string[] = [];
  for (const feed of feeds) {
    if (demanded.has(feed.language)) {
      // Somebody is on it (or on their way onto it): the clock is not running.
      idleSinceMs.set(feed.language, null);
      continue;
    }
    // First sweep that finds it empty starts the clock rather than stopping it,
    // so a feed can never be reaped on the same tick it lost its last listener.
    const since = feed.idleSinceMs ?? nowMs;
    const prepaid =
      typeof feed.paidUntilMs === "number" && nowMs < feed.paidUntilMs - ON_DEMAND_PAID_MARGIN_MS;
    if (nowMs - since >= graceMs && !prepaid) stop.push(feed.language);
    else idleSinceMs.set(feed.language, since);
  }
  return { idleSinceMs, stop };
}

/// The menu a phone is offered for this room.
///
/// `live` is every language a feed is actually running in right now — the
/// configured slots plus any on-demand feed already up. Those come first and
/// carry no flag, because they are what this service IS.
///
/// The rest of `speakable` follows, flagged, but ONLY while the room can still
/// start another one. That flag is the phone's whole basis for saying "starting
/// your language, one moment" instead of "connecting", and the headroom check
/// is what keeps the menu honest: with the ceiling full, a language the console
/// would refuse is not offered at all, so the ordinary path never produces a
/// congregant staring at a language that silently cannot happen.
///
/// A language is only offerable if this build can both SPEAK it and EXPLAIN
/// ITSELF in it — see lib/listenerStrings.ts. Offering a translation wrapped in
/// a page the listener cannot read fails the one person the feature is for, so
/// the boundary is the listener page's tables, not the model's 70-odd targets.
/// listenerStrings.test.ts holds the two sets together.
export function listenerMenu(opts: {
  live: readonly RoomFeed[];
  speakable: readonly Language[];
  /// How many MORE on-demand feeds this console would start right now.
  headroom: number;
}): RoomFeed[] {
  const { live, speakable, headroom } = opts;
  const running = new Set(live.map((f) => f.code));
  const menu: RoomFeed[] = live.map((f) => ({ code: f.code, name: f.name }));
  if (headroom <= 0) return menu;
  for (const language of speakable) {
    if (running.has(language.code)) continue;
    menu.push({ code: language.code, name: language.name, onDemand: true });
  }
  return menu;
}
