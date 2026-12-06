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
  /// Seconds the INPUT has carried sound above the gate since this feed last
  /// spoke (or since it went live, for a feed that never has). Undefined when
  /// nobody is measuring it, and a feed with no measurement is never called
  /// quiet on this evidence.
  unansweredSpeechS?: number;
  /// Seconds in which this feed's translated TEXT advanced since it last
  /// produced audio. The engine is translating and nothing is coming out —
  /// the one reading here that cannot be a pause, music, or deliberate silence.
  textWithoutAudioS?: number;
  /// Seconds since this feed last went live. Lets a feed that has never spoken
  /// be called quiet on the clock alone, when nothing else can be measured.
  liveForS?: number;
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
  // A feed whose socket is healthy but which is not speaking is what this
  // console exists to catch, so its tile says so rather than reading "live".
  const stalled = isStalled(feed) || isDead(feed);
  const quiet = !stalled && isQuiet(feed);
  return {
    name: feed.name,
    route: feed.route,
    stateWord: stalled ? "silent" : quiet ? "quiet" : feed.kind === "live" ? "live" : feed.kind,
    cls: stalled ? "bad" : quiet ? "warn" : stateClass(feed.kind),
    count: feed.spoken === undefined ? "—" : `${feed.spoken} utt`,
  };
}

/// SILENT, in the failure colour: the feed's translated text kept arriving
/// for this many seconds with no audio behind it. Captions are the engine's
/// transcript of its own speech, so text without audio means the engine is
/// translating and the sound is being lost — the failure lib/spokenAudio.ts
/// was written after, a service with healthy captions and a silent house. It
/// cannot be a preacher pausing, a song, or a feed told not to repeat its own
/// language. That this is how the failure presents is read from the code
/// path; it has not been observed in a service.
export const STALL_TEXT_S = 6;

/// QUIET, in caution: the input has carried sound for this many seconds and
/// the feed has neither spoken nor produced text. It is NOT called a failure,
/// because the console cannot tell why (review, 2026-11-13): a song or a video
/// through the desk send holds the input above the gate for minutes, an
/// interpreter in the room is speech the engine is told not to repeat, and
/// every session is asked not to echo speech already in its own language. All
/// of those look exactly like a dead feed from here. So it is named, in amber,
/// for a person to judge. Counted in seconds of SOUND, not seconds on the
/// clock, so a silent room never trips it.
///
/// Neither threshold has been checked against a real service yet.
export const QUIET_SPEECH_S = 20;

/// SILENT on the second route: the count of sound since the feed last
/// produced audio has reached this, and the feed has returned nothing at all.
/// A QUIET_BREAK_S silence on the way sets the count back — to the quiet
/// threshold once the feed has been called quiet, so red can follow a long
/// silence by as little as QUIET_ESCALATE_S − QUIET_SPEECH_S of sound. Pauses between
/// sentences do not reset it, and neither does a reconnect. Audio does, and
/// a hold. Design decision (2026-11-13): a dead
/// engine must not sit in amber for the rest of a service, so quiet becomes
/// red at two minutes of sound. The accepted cost is a red during a song, a
/// video or an interpreter's stretch longer than that, unless the operator
/// holds; two minutes is past most pauses in translation and short of leaving
/// a room without it for a sermon.
export const QUIET_ESCALATE_S = 120;

/// How long the input has to stay under the gate, unbroken, for a count that
/// has not yet reached red to be set back: to zero if the feed had not yet
/// been called quiet, and to the quiet threshold if it had — amber, once
/// said, is not withdrawn by a silent room, only the progress toward red is.
/// The same rule for every feed, one that has not spoken yet included.
/// Without it the total had no time
/// in it at all: a cough, a door and a few bars of quiet piano spread over
/// fifteen minutes of communion added up to two minutes of "sound" and a red
/// on a feed that simply had nothing to translate. A real silence between
/// two stretches of speech separates them; a preacher's pause does not.
///
/// It never clears a red. That holds until audio returns or a hold.
export const QUIET_BREAK_S = 30;

/// A live feed that has returned nothing through two minutes of sound.
export function isDead(feed: FeedFacts): boolean {
  return (
    feed.kind === "live" &&
    feed.unansweredSpeechS !== undefined &&
    feed.unansweredSpeechS >= QUIET_ESCALATE_S
  );
}

/// A live feed producing text and no audio.
export function isStalled(feed: FeedFacts): boolean {
  return (
    feed.kind === "live" &&
    feed.textWithoutAudioS !== undefined &&
    feed.textWithoutAudioS >= STALL_TEXT_S
  );
}

/// A live feed the input has out-talked, with nothing to say why.
export function isQuiet(feed: FeedFacts): boolean {
  return (
    feed.kind === "live" &&
    feed.unansweredSpeechS !== undefined &&
    feed.unansweredSpeechS >= QUIET_SPEECH_S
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
  /// A feed is silent or quiet — as opposed to a hold or a reconnect, which
  /// are also "warn" but have a tally word of their own.
  quiet?: true;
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
/// stopped, then a feed that is silent (losing its audio, or returning nothing
/// through two minutes of sound), then a hold somebody asked for, then a feed
/// still connecting, then a feed that is unexplainedly quiet, and only then
/// that all is well.
///
/// It never claims more than was measured. `speakerQuietS` is how long since
/// the input was last above the gate, or null when nothing is measuring it;
/// unmeasured, the band says nothing about the speaker at all and falls back
/// to the clock, naming a feed quiet past FLOWING_WINDOW_S as the OUTPUT
/// section used to.
export function sessionHealth(
  feeds: FeedFacts[],
  opts: { holding: boolean; speakerQuietS: number | null },
  nowMs: number,
): SessionHealth {
  if (feeds.length === 0) return { level: "idle", sentence: "" };
  const named = (subset: FeedFacts[]) => listNames(subset.map((f) => f.name));
  const verb = (subset: FeedFacts[], one: string, many: string) =>
    subset.length === 1 ? one : many;
  const ageS = (f: FeedFacts): number | null =>
    typeof f.lastSpokenAtMs === "number" ? (nowMs - f.lastSpokenAtMs) / 1000 : null;
  const longestAge = (subset: FeedFacts[]) =>
    Math.round(Math.max(...subset.map((f) => ageS(f) ?? 0)));
  /// Seconds as the band prints them: "24s", then whole minutes from two. An
  /// amber is never withdrawn, so this number can run to half an hour, and
  /// "1843s" asks an operator glancing over from the slides to do arithmetic.
  const span = (s: number) => (s < 120 ? `${s}s` : `${Math.floor(s / 60)} min`);
  /// "has been quiet for 24s", or "has not spoken yet" when none of them has.
  const quietFor = (subset: FeedFacts[]) =>
    subset.every((f) => ageS(f) === null)
      ? `${verb(subset, "has", "have")} not spoken yet`
      : `${verb(subset, "has", "have")} been quiet for ${span(longestAge(subset))}`;
  /// How much sound a RED feed has gone through: "2 min", "5 min". Only said
  /// of a red, whose count never goes down. An amber's count is set back by a
  /// long silence on the input, and a number on the band that went down would
  /// read as the feed having partly answered — so amber gives the time since
  /// the feed's last audio instead, which only grows.
  const soundOf = (subset: FeedFacts[]) => {
    return span(Math.max(...subset.map((f) => f.unansweredSpeechS ?? 0)));
  };

  const failed = feeds.filter((f) => f.kind === "failed");
  if (failed.length > 0) {
    return {
      level: "bad",
      sentence: `${named(failed)} ${verb(failed, "has", "have")} stopped translating.`,
    };
  }
  // Ahead of a hold or another feed's reconnect: a feed provably losing its
  // audio is the worse thing, and the worst thing is said first.
  const stalled = feeds.filter(isStalled);
  if (stalled.length > 0) {
    return {
      level: "bad",
      sentence: `${named(stalled)} ${verb(stalled, "is", "are")} translating, but no audio is coming out.`,
    };
  }
  const dead = feeds.filter(isDead);
  if (dead.length > 0) {
    const never = dead.every((f) => ageS(f) === null);
    return {
      level: "bad",
      sentence:
        `${named(dead)} ${verb(dead, "has", "have")} ` +
        `${never ? "stayed silent" : "been silent"} through ${soundOf(dead)} of sound on the input.`,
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

  const quiet = feeds.filter(isQuiet);
  if (quiet.length > 0) {
    return {
      level: "warn",
      quiet: true,
      // "Has had", not "has": the count is held, and the room may have gone
      // silent since.
      sentence: `${named(quiet)} ${quietFor(quiet)}, and the input has had sound.`,
    };
  }

  if (opts.speakerQuietS === null) {
    // Nothing is measuring the input, so only the clock is left. A feed that
    // has never spoken is judged from when it went live, not treated as fine.
    const onClock = feeds.filter(
      (f) => (ageS(f) ?? f.liveForS ?? 0) >= FLOWING_WINDOW_S,
    );
    if (onClock.length > 0) {
      // Caution on the band, but not the QUIET tally: on the clock alone
      // every prayer and every song would light the lamp.
      return { level: "warn", sentence: `${named(onClock)} ${quietFor(onClock)}.` };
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
  if (speaking) {
    return { level: "ok", sentence: `${named(feeds)} ${verb(feeds, "is", "are")} being spoken.` };
  }
  // The input has sound and the feeds have not answered yet — or nothing is
  // measuring. Either way "waiting for the speaker" would be a claim nobody
  // checked; these say only what is known.
  //
  // "The input has sound", not "the speaker is talking": a level is sound, and
  // this line is on the band through every hymn.
  return opts.speakerQuietS === null
    ? { level: "ok", sentence: "On air." }
    : { level: "ok", sentence: "The input has sound." };
}

/// The tally: the physical light, read from across a dim booth.
///
/// Shared for the same reason as the telemetry above — the remote's band and
/// the booth's band must say the same word about the same state.
///
/// `health` is the band's own reading. A feed that is live on the wire and
/// not speaking in the room must not sit under a lit ON AIR lamp: the lamp is
/// the largest thing on the band, and beside a warning sentence it was the
/// louder of the two. So a feed losing its audio reads SILENT in red — also
/// while another feed is reconnecting — and a feed that is unexplainedly
/// quiet reads QUIET in amber. A feed that has FAILED keeps its own word.
export function tallyFor(
  kind: string,
  attempt?: number,
  health?: Pick<SessionHealth, "level" | "quiet">,
): { cls: string; label: string } {
  if (health?.level === "bad" && kind !== "failed" && kind !== "idle") {
    return { cls: "danger", label: "Silent" };
  }
  if (health?.level === "warn" && health.quiet === true && kind === "live") {
    return { cls: "warn", label: "Quiet" };
  }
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
