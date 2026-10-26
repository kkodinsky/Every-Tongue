/// What the operator reads about a running session, derived once.
///
/// WHY THIS IS ITS OWN FILE. Two surfaces now answer "is it working?" — the
/// booth console and a paired remote — and the answer is not a field on
/// anything. It is derived: a feed counts as flowing if it has spoken recently,
/// the OUTPUT section is Silent if ANY configured feed has gone quiet, and a
/// quiet feed has to be named. That logic lived inside the Live screen's DOM
/// code, where a second surface could only get at it by writing it again.
///
/// Two copies of this would drift, and the drift would be invisible: an iPad
/// reading "Flowing" while the booth screen reads "Silent" is worse than
/// either surface being wrong on its own, because the operator now has to
/// decide which of their instruments is lying, mid-sermon, about the one thing
/// this product exists to make impossible to miss.
///
/// Pure and engine-agnostic on purpose: it takes the few facts it needs about a
/// feed rather than a ChannelHandle, so it is testable without a socket, an
/// AudioContext or a browser.

/// A feed is "flowing" if it has spoken within this many seconds. Long enough
/// to survive a natural pause between sentences, short enough that a genuinely
/// dead output is obvious before anyone in the congregation notices.
export const FLOWING_WINDOW_S = 30;

/// The minimum a feed has to tell this module about itself.
export interface FeedFacts {
  /// Language name as the operator reads it ("Estonian"), already resolved —
  /// this module does not know the engine's language table.
  name: string;
  /// Where the audio goes, already formatted ("ch 3", "on request · phones").
  route: string;
  /// TranslationState["kind"].
  kind: string;
  /// Utterances handed to an output, or undefined when the feed cannot say.
  /// Undefined renders as a dash, NEVER as 0 — an invented zero on a feed that
  /// simply does not count would read as "nothing has been spoken".
  spoken?: number;
  /// When the feed last spoke, or null/undefined when it never has.
  lastSpokenAtMs?: number | null;
}

/// One feed as a tile: the shape both surfaces render.
export interface FeedView {
  name: string;
  route: string;
  stateWord: string;
  /// "ok" | "warn" | "bad" | "" — a class, paired with the state word above,
  /// never colour alone (DESIGN.md: every state colour carries a word).
  cls: string;
  count: string;
}

export function feedView(feed: FeedFacts): FeedView {
  return {
    name: feed.name,
    route: feed.route,
    stateWord: feed.kind === "live" ? "live" : feed.kind,
    cls: stateClass(feed.kind),
    count: feed.spoken === undefined ? "—" : `${feed.spoken} utt`,
  };
}

/// The lamp a feed's state lights, or none.
///
/// A feed that has not STARTED is unlit, not cautious — DESIGN.md's rule, and
/// the reason for it is that lamp gold and caution amber are too close to
/// separate down a list, so an idle console lit in amber would teach the booth
/// to read past the colour that means something. A dead feed, equally, must not
/// read as merely cautious.
function stateClass(kind: string): string {
  if (kind === "live") return "ok";
  if (kind === "failed") return "bad";
  if (kind === "standby" || kind === "idle") return "";
  return "warn";
}

export function feedViews(feeds: FeedFacts[]): FeedView[] {
  return feeds.map(feedView);
}

/// The OUTPUT section's whole reading.
export interface OutputTelemetry {
  /// "standby" | "flowing" | "silent" — the word, not a colour.
  state: "standby" | "flowing" | "silent";
  /// The line under it: counts, recency, and which feeds have gone quiet.
  detail: string;
}

/// Is translated audio actually being spoken?
///
/// Measured separately from the engine's own state, and shown whether or not
/// anything is wrong, because captions can look perfectly healthy while the
/// room hears nothing — which is exactly how a silent service went undiagnosed.
///
/// EVERY configured feed has to be flowing. Summing the utterances and taking
/// the most recent timestamp across feeds read "Flowing" while one of two
/// languages had been dead for the whole sermon: the healthy one kept the
/// readout green. A feed that has gone quiet is named instead.
export function outputTelemetry(feeds: FeedFacts[], nowMs: number): OutputTelemetry {
  if (feeds.length === 0) {
    return { state: "standby", detail: "audio starts on Go Live" };
  }
  const ageOf = (f: FeedFacts): number | null =>
    typeof f.lastSpokenAtMs === "number" ? (nowMs - f.lastSpokenAtMs) / 1000 : null;
  // A dash, not an invented zero, when no feed reports a count at all.
  const counted = feeds.filter((f) => f.spoken !== undefined);
  const spoken =
    counted.length === 0 ? "—" : String(counted.reduce((n, f) => n + (f.spoken ?? 0), 0));
  const quiet = feeds.filter((f) => {
    const age = ageOf(f);
    return age === null || age >= FLOWING_WINDOW_S;
  });
  const flowing = quiet.length === 0;
  const ages = feeds.map(ageOf).filter((a): a is number => a !== null);
  const newest = ages.length > 0 ? Math.min(...ages) : null;
  const recency = newest === null ? "none yet" : `last ${Math.round(newest)}s ago`;
  // Named only when there is more than one feed to tell apart: with a single
  // language, "silent: Estonian" says nothing the state word did not.
  const named =
    !flowing && feeds.length > 1 ? ` · silent: ${quiet.map((f) => f.name).join(", ")}` : "";
  return {
    state: flowing ? "flowing" : "silent",
    detail: `${spoken} spoken · ${recency}${named}`,
  };
}

/// The tally: the physical light, read from across a dim booth.
///
/// Shared for the same reason as the telemetry above — the remote's band and
/// the booth's band must say the same word about the same state.
export function tallyFor(kind: string, attempt?: number): { cls: string; label: string } {
  switch (kind) {
    case "connecting":
      return { cls: "warn", label: "Connecting" };
    case "live":
      return { cls: "live", label: "On air" };
    case "holding":
      return { cls: "warn", label: "On hold" };
    case "reconnecting":
      return { cls: "warn", label: `Reconnecting ${attempt ?? ""}`.trim() };
    case "failed":
      return { cls: "danger", label: "Failed" };
    default:
      return { cls: "idle", label: "Standby" };
  }
}
