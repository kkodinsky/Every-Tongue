import { describe, expect, it } from "vitest";
import {
  listenerMenu,
  ON_DEMAND_GRACE_MS,
  ON_DEMAND_EVICT_WINDOW_MS,
  ON_DEMAND_EVICTIONS_PER_WINDOW,
  ON_DEMAND_PAID_MARGIN_MS,
  pickEviction,
  sweepOnDemand,
} from "./onDemand";
import type { Language } from "./languages";
import type { RoomFeed } from "./signaling";

const SPEAKABLE: Language[] = [
  { code: "en", name: "English" },
  { code: "ru", name: "Russian" },
  { code: "ko", name: "Korean" },
];

const live = (...codes: string[]): RoomFeed[] =>
  codes.map((code) => ({ code, name: code.toUpperCase() }));

describe("the on-demand sweep", () => {
  const feed = (language: string, idleSinceMs: number | null) => ({ language, idleSinceMs });

  it("leaves a feed alone while somebody is listening to it", () => {
    const result = sweepOnDemand([feed("ko", null)], new Set(["ko"]), 10_000);
    expect(result.stop).toEqual([]);
    expect(result.idleSinceMs.get("ko")).toBeNull();
  });

  // The clock has to start somewhere, and it must not be the same tick that
  // decides: a feed can never be reaped on the sweep that first finds it empty.
  it("starts the clock on the first empty sweep instead of stopping", () => {
    const result = sweepOnDemand([feed("ko", null)], new Set(), 10_000);
    expect(result.stop).toEqual([]);
    expect(result.idleSinceMs.get("ko")).toBe(10_000);
  });

  it("stops a feed once the grace period has run out", () => {
    const result = sweepOnDemand([feed("ko", 10_000)], new Set(), 10_000 + ON_DEMAND_GRACE_MS);
    expect(result.stop).toEqual(["ko"]);
    // Nothing carried forward: the feed is gone, so it has no next sweep.
    expect(result.idleSinceMs.has("ko")).toBe(false);
  });

  it("keeps a feed that has been empty for less than the grace period", () => {
    const result = sweepOnDemand([feed("ko", 10_000)], new Set(), 10_000 + ON_DEMAND_GRACE_MS - 1);
    expect(result.stop).toEqual([]);
    expect(result.idleSinceMs.get("ko")).toBe(10_000);
  });

  // The phone that drops and taps again — a fresh peer id, so the console
  // cannot tell it apart from a new listener. The whole reason for the grace
  // period is that this must not cost another Gemini start.
  it("clears the clock when a listener comes back inside the grace period", () => {
    const first = sweepOnDemand([feed("ko", null)], new Set(), 10_000);
    expect(first.idleSinceMs.get("ko")).toBe(10_000);
    const back = sweepOnDemand([feed("ko", first.idleSinceMs.get("ko") ?? null)], new Set(["ko"]), 40_000);
    expect(back.idleSinceMs.get("ko")).toBeNull();
    // And the clock genuinely restarts rather than resuming where it stopped.
    const later = sweepOnDemand([feed("ko", null)], new Set(), 41_000);
    expect(later.stop).toEqual([]);
    expect(later.idleSinceMs.get("ko")).toBe(41_000);
  });

  it("judges each feed on its own listeners", () => {
    const result = sweepOnDemand(
      [feed("ko", 0), feed("ja", null)],
      new Set(["ja"]),
      ON_DEMAND_GRACE_MS,
    );
    expect(result.stop).toEqual(["ko"]);
    expect(result.idleSinceMs.get("ja")).toBeNull();
  });
});

describe("the listener menu", () => {
  it("offers the running feeds unflagged, and the rest on request", () => {
    const menu = listenerMenu({ live: live("en"), speakable: SPEAKABLE, headroom: 2 });
    expect(menu).toEqual([
      { code: "en", name: "EN" },
      { code: "ru", name: "Russian", onDemand: true },
      { code: "ko", name: "Korean", onDemand: true },
    ]);
  });

  // With the ceiling full, a language the console would refuse is not offered
  // at all — which is what keeps the ordinary path from ever producing a
  // congregant who picks a language and is then told no.
  it("offers only what is running once the ceiling is full", () => {
    const menu = listenerMenu({ live: live("en", "ko"), speakable: SPEAKABLE, headroom: 0 });
    expect(menu).toEqual([{ code: "en", name: "EN" }, { code: "ko", name: "KO" }]);
  });

  // A feed already up is a feed, however it got started: a phone joining it
  // must not be told it will have to wait several seconds.
  it("never flags a language something is already speaking", () => {
    const menu = listenerMenu({ live: live("ko"), speakable: SPEAKABLE, headroom: 1 });
    expect(menu.find((f) => f.code === "ko")?.onDemand).toBeUndefined();
  });

  it("keeps the running feeds first, in the order they were given", () => {
    const menu = listenerMenu({ live: live("ru", "en"), speakable: SPEAKABLE, headroom: 1 });
    expect(menu.map((f) => f.code)).toEqual(["ru", "en", "ko"]);
  });
});

describe("an empty feed on included time", () => {
  const SLICE = 10 * 60_000;
  const idle = (paidUntilMs: number | null) => [{ language: "ko", idleSinceMs: 0, paidUntilMs }];

  /// The loop the 2026-11-11 review found: ask, leave, wait out the grace
  /// period, ask again — a ten-minute slice per lap, because the feed was
  /// stopped with eight of its paid minutes unused and the next ask bought more.
  it("runs out the slice it has already paid for", () => {
    const { stop, idleSinceMs } = sweepOnDemand(idle(SLICE), new Set(), ON_DEMAND_GRACE_MS * 3);
    expect(stop).toEqual([]);
    // Still marked idle from when it emptied, so it goes the moment it may.
    expect(idleSinceMs.get("ko")).toBe(0);
  });

  /// Before the slice ends, not at it: the engine reconnects just short of
  /// the ten-minute mark, and that reconnect is what buys the next slice.
  it("is stopped before the reconnect that would buy another", () => {
    const justBefore = SLICE - ON_DEMAND_PAID_MARGIN_MS - 1;
    expect(sweepOnDemand(idle(SLICE), new Set(), justBefore).stop).toEqual([]);
    expect(sweepOnDemand(idle(SLICE), new Set(), justBefore + 1).stop).toEqual(["ko"]);
  });

  it("still waits out the grace period near the end of a slice", () => {
    const feeds = [{ language: "ko", idleSinceMs: SLICE - 30_000, paidUntilMs: SLICE }];
    expect(sweepOnDemand(feeds, new Set(), SLICE - 10_000).stop).toEqual([]);
  });

  /// The organization's own key is billed by use: nothing is prepaid, so an
  /// empty feed is money running for nobody and goes after the grace period.
  it("does not hold a feed on the organization's own key", () => {
    expect(sweepOnDemand(idle(null), new Set(), ON_DEMAND_GRACE_MS).stop).toEqual(["ko"]);
  });
});

describe("making room at the ceiling", () => {
  const empty = (language: string, since: number) => ({ language, idleSinceMs: since });
  const NOW = 20 * 60_000;

  /// Held empty feeds keep their place under the operator's ceiling. Without
  /// this a visitor's language was refused for minutes by feeds nobody was on.
  it("puts out the feed that has been empty longest", () => {
    expect(pickEviction([empty("es", 120_000), empty("pt", 60_000)], NOW, [])).toBe("pt");
  });

  it("never touches a feed somebody is on, or one inside its grace period", () => {
    const feeds = [
      { language: "es", idleSinceMs: null },
      empty("pt", NOW - ON_DEMAND_GRACE_MS + 1),
    ];
    expect(pickEviction(feeds, NOW, [])).toBeNull();
  });

  /// A real room arrives in bursts: two families through the door together
  /// must both be served, so the limit is a count, not a gap.
  it("serves a burst of new languages", () => {
    const feeds = [empty("es", 0)];
    const recent = Array.from({ length: ON_DEMAND_EVICTIONS_PER_WINDOW - 1 }, () => NOW - 1000);
    expect(pickEviction(feeds, NOW, recent)).toBe("es");
  });

  /// Or the loop the hold closed is open again: every new language evicts an
  /// old one and buys a slice.
  it("stops once the window's evictions are spent, until the oldest ages out", () => {
    const feeds = [empty("es", 0)];
    const spent = Array.from({ length: ON_DEMAND_EVICTIONS_PER_WINDOW }, () => 0);
    expect(pickEviction(feeds, ON_DEMAND_EVICT_WINDOW_MS - 1, spent)).toBeNull();
    expect(pickEviction(feeds, ON_DEMAND_EVICT_WINDOW_MS, spent)).toBe("es");
  });
});
