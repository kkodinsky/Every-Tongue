import { describe, expect, it } from "vitest";
import {
  listenerMenu,
  ON_DEMAND_GRACE_MS,
  ON_DEMAND_START_WINDOW_MS,
  ON_DEMAND_STARTS_PER_WINDOW,
  onDemandStartAllowed,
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

describe("the on-demand start budget", () => {
  const starts = (n: number, atMs = 0) => Array.from({ length: n }, () => atMs);

  it("lets a real room start its languages", () => {
    expect(onDemandStartAllowed([], 0)).toBe(true);
    expect(onDemandStartAllowed(starts(ON_DEMAND_STARTS_PER_WINDOW - 1), 1000)).toBe(true);
  });

  /// The loop the 2026-11-11 review found: ask, leave, wait out the grace
  /// period, ask again — a ten-minute slice of included time per lap.
  it("refuses once the window is full", () => {
    expect(onDemandStartAllowed(starts(ON_DEMAND_STARTS_PER_WINDOW), 1000)).toBe(false);
  });

  it("forgets starts older than the window", () => {
    const old = starts(ON_DEMAND_STARTS_PER_WINDOW, 0);
    expect(onDemandStartAllowed(old, ON_DEMAND_START_WINDOW_MS - 1)).toBe(false);
    expect(onDemandStartAllowed(old, ON_DEMAND_START_WINDOW_MS)).toBe(true);
  });
});
