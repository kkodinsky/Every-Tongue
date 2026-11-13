import { describe, expect, it } from "vitest";
import {
  feedView,
  feedViews,
  FLOWING_WINDOW_S,
  isQuiet,
  QUIET_ESCALATE_S,
  isStalled,
  outputTelemetry,
  sessionHealth,
  spokenAge,
  tallyFor,
} from "./consoleView";
import type { FeedFacts } from "./consoleView";

const NOW = 1_000_000;

function feed(overrides: Partial<FeedFacts> = {}): FeedFacts {
  return { name: "Estonian", route: "ch 1", kind: "live", ...overrides };
}

describe("feedView", () => {
  it("names the live state as a word and lights it", () => {
    expect(feedView(feed())).toMatchObject({ stateWord: "live", cls: "ok" });
  });

  it("does not let a dead feed read as merely cautious", () => {
    expect(feedView(feed({ kind: "failed" })).cls).toBe("bad");
    expect(feedView(feed({ kind: "reconnecting" })).cls).toBe("warn");
  });

  it("leaves a feed that has not started UNLIT, not cautious", () => {
    // DESIGN.md: lamp gold and caution amber are too close to separate down a
    // list, so lighting an idle console in amber teaches the booth to read
    // past the colour that means something.
    expect(feedView(feed({ kind: "standby" })).cls).toBe("");
    expect(feedView(feed({ kind: "idle" })).cls).toBe("");
  });

  it("carries the engine's own state word through, whatever it is", () => {
    // Not mapped through a table: a state this build has not heard of must
    // appear on the tile rather than be flattened to "unknown".
    expect(feedView(feed({ kind: "holding" })).stateWord).toBe("holding");
  });

  it("shows a dash, never a zero, for a feed that does not count", () => {
    expect(feedView(feed()).count).toBe("—");
    expect(feedView(feed({ spoken: 0 })).count).toBe("0 utt");
  });

  it("maps every feed in order", () => {
    const views = feedViews([feed({ name: "A" }), feed({ name: "B" })]);
    expect(views.map((v) => v.name)).toEqual(["A", "B"]);
  });
});

describe("outputTelemetry", () => {
  it("says audio starts on Go Live while nothing is running", () => {
    expect(outputTelemetry([], NOW)).toEqual({
      state: "standby",
      detail: "audio starts on Go Live",
    });
  });

  it("is flowing when every feed has spoken recently", () => {
    const result = outputTelemetry(
      [
        feed({ spoken: 10, lastSpokenAtMs: NOW - 2000 }),
        feed({ name: "Russian", spoken: 7, lastSpokenAtMs: NOW - 1000 }),
      ],
      NOW,
    );
    expect(result.state).toBe("flowing");
    expect(result.detail).toBe("17 spoken · last 1s ago");
  });

  it("is silent, and NAMES the quiet feed, when one of two has died", () => {
    // The regression this exists for: summing across feeds read "Flowing"
    // while one of two languages had been dead for the whole sermon, because
    // the healthy one kept the readout green.
    const result = outputTelemetry(
      [
        feed({ name: "Estonian", spoken: 40, lastSpokenAtMs: NOW - 1000 }),
        feed({ name: "Russian", spoken: 3, lastSpokenAtMs: NOW - 600_000 }),
      ],
      NOW,
    );
    expect(result.state).toBe("silent");
    expect(result.detail).toContain("silent: Russian");
  });

  it("does not name the feed when there is only one to tell apart", () => {
    const result = outputTelemetry([feed({ spoken: 1, lastSpokenAtMs: NOW - 600_000 })], NOW);
    expect(result.state).toBe("silent");
    expect(result.detail).not.toContain("silent:");
  });

  it("treats a feed that has never spoken as silent", () => {
    expect(outputTelemetry([feed({ spoken: 0 })], NOW)).toMatchObject({
      state: "silent",
      detail: "0 spoken · none yet",
    });
  });

  it("holds the flowing window at its documented edge", () => {
    const inside = outputTelemetry(
      [feed({ spoken: 1, lastSpokenAtMs: NOW - (FLOWING_WINDOW_S * 1000 - 1) })],
      NOW,
    );
    const outside = outputTelemetry(
      [feed({ spoken: 1, lastSpokenAtMs: NOW - FLOWING_WINDOW_S * 1000 })],
      NOW,
    );
    expect(inside.state).toBe("flowing");
    expect(outside.state).toBe("silent");
  });

  it("shows a dash when no feed reports a count at all", () => {
    expect(outputTelemetry([feed({ lastSpokenAtMs: NOW })], NOW).detail).toBe(
      "— spoken · last 0s ago",
    );
  });

  it("reports the most recent feed's recency, not the oldest", () => {
    const result = outputTelemetry(
      [
        feed({ spoken: 1, lastSpokenAtMs: NOW - 20_000 }),
        feed({ name: "Russian", spoken: 1, lastSpokenAtMs: NOW - 3000 }),
      ],
      NOW,
    );
    expect(result.detail).toContain("last 3s ago");
  });
});

describe("tallyFor", () => {
  it("gives every state a word", () => {
    expect(tallyFor("idle").label).toBe("Standby");
    expect(tallyFor("live")).toEqual({ cls: "live", label: "On air" });
    expect(tallyFor("holding").label).toBe("On hold");
    expect(tallyFor("failed")).toEqual({ cls: "danger", label: "Failed" });
  });

  it("carries the reconnect attempt", () => {
    expect(tallyFor("reconnecting", 3).label).toBe("Reconnecting 3");
  });

  it("does not print a bare label when the attempt is missing", () => {
    // A snapshot from a console that did not send `attempt` must not render
    // "Reconnecting undefined" on a remote.
    expect(tallyFor("reconnecting").label).toBe("Reconnecting");
  });

  it("falls back to standby for a state it has never heard of", () => {
    expect(tallyFor("something-new").label).toBe("Standby");
  });
});

describe("spokenAge", () => {
  it("prints a dash for a feed that has not spoken, never a zero", () => {
    expect(spokenAge({ name: "English", route: "ch 3", kind: "live" }, 5000)).toBe("—");
  });
  it("counts in seconds, then minutes", () => {
    const f = (ms: number): FeedFacts => ({ name: "E", route: "", kind: "live", lastSpokenAtMs: ms });
    expect(spokenAge(f(9_500), 10_000)).toBe("now");
    expect(spokenAge(f(0), 24_000)).toBe("24s ago");
    expect(spokenAge(f(0), 185_000)).toBe("3m ago");
  });
});

describe("sessionHealth", () => {
  const now = 1_000_000;
  const live = (name: string, more: Partial<FeedFacts> = {}): FeedFacts => ({
    name,
    route: "ch 3",
    kind: "live",
    lastSpokenAtMs: now - 2000,
    unansweredSpeechS: 1,
    textWithoutAudioS: 0,
    liveForS: 600,
    ...more,
  });
  const talking = { holding: false, speakerQuietS: 0 };

  it("says nothing while there is no session", () => {
    expect(sessionHealth([], talking, now)).toEqual({ level: "idle", sentence: "" });
  });

  it("names every language when all are speaking", () => {
    expect(sessionHealth([live("English"), live("Russian")], talking, now)).toEqual({
      level: "ok",
      sentence: "English and Russian are being spoken.",
    });
    expect(sessionHealth([live("English")], talking, now).sentence).toBe(
      "English is being spoken.",
    );
  });

  // RED needs proof: the engine is producing translated text and no audio.
  it("calls it a failure when a feed's text arrives with no audio", () => {
    const feeds = [live("English"), live("Russian", { textWithoutAudioS: 7 })];
    expect(sessionHealth(feeds, talking, now)).toEqual({
      level: "bad",
      sentence: "Russian is translating, but no audio is coming out.",
    });
    expect(feedView(feeds[1]!)).toMatchObject({ stateWord: "silent", cls: "bad" });
    expect(tallyFor("live", undefined, { level: "bad" })).toEqual({ cls: "danger", label: "Silent" });
  });

  // A level cannot tell a preacher from a song, an interpreter, or speech the
  // feed is told not to repeat. Sound with nothing back is named, in amber.
  it("names a feed the input has out-talked in caution, never as a failure", () => {
    const feeds = [
      live("English"),
      live("Russian", { lastSpokenAtMs: now - 24_000, unansweredSpeechS: 22 }),
    ];
    expect(sessionHealth(feeds, talking, now)).toEqual({
      level: "warn",
      quiet: true,
      sentence: "Russian has been quiet through 22s of sound on the input.",
    });
    expect(feedView(feeds[1]!)).toMatchObject({ stateWord: "quiet", cls: "warn" });
    expect(isStalled(feeds[1]!)).toBe(false);
    // The lamp does not stay lit ON AIR over a feed that is not speaking.
    const health = sessionHealth(feeds, talking, now);
    expect(tallyFor("live", undefined, health)).toEqual({ cls: "warn", label: "Quiet" });
  });

  // Kyler's call: a dead engine must not sit in amber for a whole service.
  it("turns a quiet feed red once the input has had two minutes of sound", () => {
    const at = (s: number) => [
      live("English"),
      live("Russian", { lastSpokenAtMs: now - 150_000, unansweredSpeechS: s }),
    ];
    expect(sessionHealth(at(QUIET_ESCALATE_S - 1), talking, now).level).toBe("warn");
    const health = sessionHealth(at(QUIET_ESCALATE_S), talking, now);
    // A counted total, not "the input has sound": the room may be silent now.
    expect(health).toEqual({
      level: "bad",
      sentence: "Russian has been silent through 2 min of sound on the input.",
    });
    expect(feedView(at(QUIET_ESCALATE_S)[1]!)).toMatchObject({ stateWord: "silent", cls: "bad" });
    expect(tallyFor("live", undefined, health)).toEqual({ cls: "danger", label: "Silent" });
    // Never spoken at all reads the same way.
    const never = [live("Russian", { lastSpokenAtMs: null, unansweredSpeechS: QUIET_ESCALATE_S })];
    // And it does not read like a startup message once it is red.
    expect(sessionHealth(never, talking, now).sentence).toBe(
      "Russian has stayed silent through 2 min of sound on the input.",
    );
  });

  // The operator has said an interpreter is speaking in the room: long
  // stretches of sound this feed must not repeat are expected, so sound alone
  // never makes it red. Text with no audio still does.
  it("does not escalate on sound alone when an interpreter is declared", () => {
    const feed = live("Russian", { unansweredSpeechS: 600, escalates: false });
    expect(sessionHealth([feed], talking, now).level).toBe("warn");
    expect(feedView(feed)).toMatchObject({ stateWord: "quiet", cls: "warn" });
    expect(sessionHealth([{ ...feed, textWithoutAudioS: 8 }], talking, now).level).toBe("bad");
  });

  it("says a quiet feed has not spoken yet when it never has", () => {
    const feeds = [live("Russian", { lastSpokenAtMs: null, unansweredSpeechS: 25 })];
    expect(sessionHealth(feeds, talking, now)).toEqual({
      level: "warn",
      quiet: true,
      sentence: "Russian has not spoken through 25s of sound on the input.",
    });
  });

  it("does not call a long quiet anything when the input was quiet too", () => {
    // Two minutes without translated audio, but only three seconds of sound in
    // that time: a prayer, not a dead feed.
    const feeds = [live("English", { lastSpokenAtMs: now - 120_000, unansweredSpeechS: 3 })];
    expect(sessionHealth(feeds, { holding: false, speakerQuietS: 40 }, now)).toEqual({
      level: "ok",
      sentence: "Waiting for the speaker.",
    });
  });

  // The band once said "Waiting for the speaker." here — a calm, false
  // sentence at exactly the moment a failure begins.
  // And it does not call the sound "the speaker": a level is sound, and this
  // line is on the band through every hymn.
  it("never says it is waiting while the input has sound, nor names who is making it", () => {
    const feeds = [live("English", { lastSpokenAtMs: now - 15_000, unansweredSpeechS: 12 })];
    expect(sessionHealth(feeds, talking, now).sentence).toBe("The input has sound.");
    const never = [live("English", { lastSpokenAtMs: null, unansweredSpeechS: 4 })];
    expect(sessionHealth(never, talking, now).sentence).toBe("The input has sound.");
  });

  describe("with nothing measuring the input", () => {
    const blind = { holding: false, speakerQuietS: null };

    it("falls back to the clock and names a feed quiet past the window", () => {
      const feeds = [live("English"), live("Russian", { lastSpokenAtMs: now - 45_000 })];
      const health = sessionHealth(feeds, blind, now);
      expect(health).toEqual({ level: "warn", sentence: "Russian has been quiet for 45s." });
      // On the clock alone every prayer would light the lamp, so it does not.
      expect(tallyFor("live", undefined, health)).toEqual({ cls: "live", label: "On air" });
    });

    // The classic case: socket live, no audio ever. It was treated as age 0
    // and never named.
    it("names a feed that has never spoken, from when it went live", () => {
      const feeds = [live("Russian", { lastSpokenAtMs: null, liveForS: 90 })];
      expect(sessionHealth(feeds, blind, now)).toEqual({
        level: "warn",
        sentence: "Russian has not spoken yet.",
      });
      // Not in its first seconds on air.
      const fresh = [live("Russian", { lastSpokenAtMs: null, liveForS: 5 })];
      expect(sessionHealth(fresh, blind, now).sentence).toBe("On air.");
    });

    it("makes no claim about a speaker nobody measured", () => {
      const feeds = [live("English", { lastSpokenAtMs: now - 15_000 })];
      expect(sessionHealth(feeds, blind, now).sentence).toBe("On air.");
    });
  });

  it("never judges a feed nobody measured", () => {
    const feed: FeedFacts = { name: "English", route: "ch 3", kind: "live", lastSpokenAtMs: null };
    expect(isStalled(feed)).toBe(false);
    expect(isQuiet(feed)).toBe(false);
    expect(feedView(feed).stateWord).toBe("live");
  });

  it("puts a stopped feed ahead of everything else", () => {
    const feeds = [live("English"), live("Russian", { kind: "failed" })];
    expect(sessionHealth(feeds, { holding: true, speakerQuietS: 0 }, now)).toEqual({
      level: "bad",
      sentence: "Russian has stopped translating.",
    });
  });

  it("reports a hold as a hold, not as silence", () => {
    const feeds = [live("English", { kind: "holding", unansweredSpeechS: 60 })];
    expect(sessionHealth(feeds, { holding: true, speakerQuietS: 0 }, now)).toEqual({
      level: "warn",
      sentence: "Translation is on hold.",
    });
  });

  it("names a feed that is reconnecting while the other carries on", () => {
    const feeds = [live("English"), live("Russian", { kind: "reconnecting" })];
    expect(sessionHealth(feeds, talking, now).sentence).toBe("Russian is reconnecting.");
    expect(sessionHealth([live("English", { kind: "connecting" })], talking, now).sentence).toBe(
      "Connecting to the translator.",
    );
  });

  it("keeps each state's own tally word", () => {
    expect(tallyFor("failed", undefined, { level: "bad" })).toEqual({ cls: "danger", label: "Failed" });
    expect(tallyFor("live", undefined, { level: "ok" })).toEqual({ cls: "live", label: "On air" });
    expect(tallyFor("live")).toEqual({ cls: "live", label: "On air" });
    // A hold is also "warn", and is not a quiet feed.
    expect(tallyFor("holding", undefined, { level: "warn" })).toEqual({ cls: "warn", label: "On hold" });
  });

  // One feed reconnecting must not outrank another that is provably silent.
  it("says a silent feed first, over another feed's reconnect and over a hold", () => {
    const feeds = [live("English", { textWithoutAudioS: 9 }), live("Russian", { kind: "reconnecting" })];
    const health = sessionHealth(feeds, talking, now);
    expect(health).toEqual({
      level: "bad",
      sentence: "English is translating, but no audio is coming out.",
    });
    expect(tallyFor("reconnecting", 2, health)).toEqual({ cls: "danger", label: "Silent" });
  });
});
