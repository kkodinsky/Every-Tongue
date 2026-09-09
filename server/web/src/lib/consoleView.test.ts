import { describe, expect, it } from "vitest";
import { feedView, feedViews, FLOWING_WINDOW_S, outputTelemetry, tallyFor } from "./consoleView";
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
