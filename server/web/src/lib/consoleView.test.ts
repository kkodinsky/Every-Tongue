import { describe, expect, it } from "vitest";
import {
  feedView,
  feedViews,
  FLOWING_WINDOW_S,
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

  it("names the one feed the speaker has out-talked, with how long it has been quiet", () => {
    const health = sessionHealth(
      [live("English"), live("Russian", { lastSpokenAtMs: now - 24_000, unansweredSpeechS: 22 })],
      talking,
      now,
    );
    expect(health).toEqual({
      level: "bad",
      sentence: "Russian has been silent for 24s. The speaker is still talking.",
    });
  });

  it("does not call a long quiet a fault when the speaker was quiet too", () => {
    // Two minutes without translated audio, but only three seconds of speech in
    // that time: a prayer, not a dead feed.
    const feeds = [live("English", { lastSpokenAtMs: now - 120_000, unansweredSpeechS: 3 })];
    expect(sessionHealth(feeds, { holding: false, speakerQuietS: 40 }, now)).toEqual({
      level: "ok",
      sentence: "Waiting for the speaker.",
    });
  });

  it("falls back to the clock when the speaker is not being measured", () => {
    // The console is behind the slides: no meter readings, so no comparison
    // with the speaker. A feed quiet past the flowing window is still named.
    const feeds = [live("English"), live("Russian", { lastSpokenAtMs: now - 45_000 })];
    expect(sessionHealth(feeds, { holding: false, speakerQuietS: null }, now)).toEqual({
      level: "warn",
      sentence: "Russian has been quiet for 45s.",
    });
  });

  it("does not claim a language is being spoken before it has been", () => {
    const feeds = [live("English", { lastSpokenAtMs: null })];
    expect(sessionHealth(feeds, talking, now).sentence).toBe("Waiting for the speaker.");
  });

  it("never calls a feed stalled when nobody measured the speaker", () => {
    const feed: FeedFacts = { name: "English", route: "ch 3", kind: "live", lastSpokenAtMs: null };
    expect(isStalled(feed)).toBe(false);
    expect(feedView(feed).stateWord).toBe("live");
  });

  it("says a feed has not spoken yet when it never has", () => {
    const feeds = [live("Russian", { lastSpokenAtMs: null, unansweredSpeechS: 25 })];
    expect(sessionHealth(feeds, talking, now).sentence).toBe(
      "Russian has not spoken yet. The speaker is talking.",
    );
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

  it("marks a stalled feed's tile silent in the failure colour", () => {
    const view = feedView(live("Russian", { unansweredSpeechS: 30 }));
    expect(view.stateWord).toBe("silent");
    expect(view.cls).toBe("bad");
  });
});
