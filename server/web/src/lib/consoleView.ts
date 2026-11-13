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
  /// Seconds the SPEAKER has been audible since this feed last spoke (or since
  /// the session began, for a feed that never has). Undefined when nobody is
  /// measuring it — the remote's snapshot does not carry it — and a feed with
  /// no measurement is never called stalled.
  unansweredSpeechS?: number;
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
  // A feed whose socket is healthy but which has let the speaker talk past it
  // is the failure this console exists to catch, so its tile says so in the
  // failure colour rather than going on reading "live".
  const stalled = isStalled(feed);
  return {
    name: feed.name,
    route: feed.route,
    stateWord: stalled ? "silent" : feed.kind === "live" ? "live" : feed.kind,
    cls: stalled ? "bad" : stateClass(feed.kind),
    count: feed.spoken === undefined ? "—" : `${feed.spoken} utt`,
  };
}

/// How much of the speaker talking, with nothing coming back from a feed, is a
/// fault. Counted in seconds of SPEECH, not seconds on the clock, so a prayer
/// in silence or a pause for a video never trips it. Twenty is well past the
/// few seconds a translation normally trails the speaker by.
///
/// NOT YET CHECKED AGAINST A REAL SERVICE (2026-11-13). Sung worship is the
/// case to watch: it holds the input above the gate for minutes, and whether
/// the engine speaks over it decides whether this needs a longer fuse there.
export const STALL_SPEECH_S = 20;

/// A live feed the speaker has out-talked.
export function isStalled(feed: FeedFacts): boolean {
  return (
    feed.kind === "live" &&
    feed.unansweredSpeechS !== undefined &&
    feed.unansweredSpeechS >= STALL_SPEECH_S
  );
}

/// When a feed last spoke, as the rail prints it beside the feed's timeline.
/// A dash for a feed that has not spoken, never "0s": nothing was said.
export function spokenAge(feed: FeedFacts, nowMs: number): string {
  if (typeof feed.lastSpokenAtMs !== "number") return "—";
  const s = Math.max(0, Math.round((nowMs - feed.lastSpokenAtMs) / 1000));
  if (s < 2) return "now";
  return s < 100 ? `${s}s ago` : `${Math.floor(s / 60)}m ago`;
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

/// The band's sentence: what the session is doing, said once, in words.
export interface SessionHealth {
  /// "idle" (no session) | "ok" | "warn" | "bad" — paired with the sentence,
  /// never colour alone.
  level: "idle" | "ok" | "warn" | "bad";
  sentence: string;
}

/// How long the speaker has to be quiet before the band stops saying the
/// languages "are being spoken". Longer than a breath between sentences.
export const SPEAKER_PAUSE_S = 10;

function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/// One sentence for the status band, the worst thing first.
///
/// The band used to print `source` and `targets`, which is configuration: true
/// before Go Live and equally true an hour into a dead feed. This says what is
/// HAPPENING, in the order an operator needs to hear it — a feed that has
/// stopped, then a hold somebody asked for, then a feed still connecting, then
/// a feed the speaker has out-talked, and only then that all is well.
///
/// `speakerQuietS` is how long since the input was last above the gate, or
/// null when nobody is measuring it — the meter stops reading while the console
/// sits behind another window, which is exactly when a slides laptop is in
/// use. Unmeasured, the comparison with the speaker cannot be made, so the
/// band falls back to the clock: a feed quiet past FLOWING_WINDOW_S is named,
/// in caution, as the OUTPUT section used to name it.
export function sessionHealth(
  feeds: FeedFacts[],
  opts: { holding: boolean; speakerQuietS: number | null },
  nowMs: number,
): SessionHealth {
  if (feeds.length === 0) return { level: "idle", sentence: "" };
  const named = (subset: FeedFacts[]) => listNames(subset.map((f) => f.name));
  const verb = (subset: FeedFacts[], one: string, many: string) =>
    subset.length === 1 ? one : many;

  const failed = feeds.filter((f) => f.kind === "failed");
  if (failed.length > 0) {
    return {
      level: "bad",
      sentence: `${named(failed)} ${verb(failed, "has", "have")} stopped translating.`,
    };
  }
  if (opts.holding) return { level: "warn", sentence: "Translation is on hold." };

  const joining = feeds.filter((f) => f.kind !== "live");
  if (joining.length > 0) {
    return {
      level: "warn",
      sentence:
        joining.length === feeds.length
          ? "Connecting to the translator."
          : `${named(joining)} ${verb(joining, "is", "are")} reconnecting.`,
    };
  }

  const stalled = feeds.filter(isStalled);
  if (stalled.length > 0) {
    const never = stalled.every((f) => typeof f.lastSpokenAtMs !== "number");
    if (never) {
      return {
        level: "bad",
        sentence: `${named(stalled)} ${verb(stalled, "has", "have")} not spoken yet. The speaker is talking.`,
      };
    }
    const ages = stalled
      .map((f) => f.lastSpokenAtMs)
      .filter((ms): ms is number => typeof ms === "number")
      .map((ms) => Math.round((nowMs - ms) / 1000));
    return {
      level: "bad",
      sentence:
        `${named(stalled)} ${verb(stalled, "has", "have")} been silent for ` +
        `${Math.max(...ages)}s. The speaker is still talking.`,
    };
  }

  const ageS = (f: FeedFacts): number | null =>
    typeof f.lastSpokenAtMs === "number" ? (nowMs - f.lastSpokenAtMs) / 1000 : null;
  if (opts.speakerQuietS === null) {
    const quiet = feeds.filter((f) => (ageS(f) ?? 0) >= FLOWING_WINDOW_S);
    if (quiet.length > 0) {
      const longest = Math.round(Math.max(...quiet.map((f) => ageS(f) ?? 0)));
      return {
        level: "warn",
        sentence: `${named(quiet)} ${verb(quiet, "has", "have")} been quiet for ${longest}s.`,
      };
    }
  } else if (opts.speakerQuietS >= SPEAKER_PAUSE_S) {
    return { level: "ok", sentence: "Waiting for the speaker." };
  }
  // "Being spoken" is a claim about now, so it is only made of feeds that
  // spoke within the pause window.
  const speaking = feeds.every((f) => {
    const age = ageS(f);
    return age !== null && age < SPEAKER_PAUSE_S;
  });
  return speaking
    ? { level: "ok", sentence: `${named(feeds)} ${verb(feeds, "is", "are")} being spoken.` }
    : { level: "ok", sentence: "Waiting for the speaker." };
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
