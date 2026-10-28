import { describe, expect, it } from "vitest";
import { SETTLE_MS, SliderHold } from "./sliderHold";

describe("SliderHold", () => {
  const clock = () => {
    let t = 0;
    return { now: () => t, advance: (ms: number) => (t += ms) };
  };

  it("follows the console when nobody is touching it", () => {
    expect(new SliderHold().shouldApply(-40)).toBe(true);
  });

  // the operator's report: the thumb jumped between the finger and the console mid-drag.
  it("ignores the console while the slider is held", () => {
    const hold = new SliderHold();
    hold.grab();
    expect(hold.shouldApply(-40)).toBe(false);
  });

  it("keeps the released value until the console reports it", () => {
    const c = clock();
    const hold = new SliderHold(c.now);
    hold.grab();
    hold.release(-30);
    c.advance(500);
    expect(hold.shouldApply(-40)).toBe(false); // the snapshot before the command landed
    expect(hold.shouldApply(-30)).toBe(true);
    expect(hold.shouldApply(-40)).toBe(true); // a later change from the console itself
  });

  it("gives up waiting so a refused command cannot freeze the slider", () => {
    const c = clock();
    const hold = new SliderHold(c.now);
    hold.release(-30);
    c.advance(SETTLE_MS);
    expect(hold.shouldApply(-40)).toBe(true);
  });

  it("does not wait after a touch that sent nothing", () => {
    const hold = new SliderHold();
    hold.grab();
    hold.cancel();
    expect(hold.shouldApply(-40)).toBe(true);
  });
});
