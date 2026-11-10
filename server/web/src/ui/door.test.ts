import { describe, expect, it } from "vitest";
import { doorView } from "./door";

describe("the sign-in door and a running session", () => {
  it("is a wall when nothing is live", () => {
    expect(doorView({ blocks: true, sessionOpen: false, requested: false })).toEqual({
      door: true,
      banner: false,
      back: false,
    });
  });

  it("stays out of the way of a signed-in console", () => {
    for (const sessionOpen of [true, false]) {
      expect(doorView({ blocks: false, sessionOpen, requested: false })).toEqual({
        door: false,
        banner: false,
        back: false,
      });
    }
  });

  // The regression this guards: the wall coming up over a service that is
  // still translating, with no tally and no End Session.
  it("never comes up on its own over a running session — a banner instead", () => {
    expect(doorView({ blocks: true, sessionOpen: true, requested: false })).toEqual({
      door: false,
      banner: true,
      back: false,
    });
  });

  it("opens when the operator asks, with a way back to the session", () => {
    expect(doorView({ blocks: true, sessionOpen: true, requested: true })).toEqual({
      door: true,
      banner: false,
      back: true,
    });
  });

  it("offers no way back once the session has ended", () => {
    expect(doorView({ blocks: true, sessionOpen: false, requested: true }).back).toBe(false);
  });
});
