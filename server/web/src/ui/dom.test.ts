// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { holdInert } from "./dom";

/// Two overlays over one console. Whichever closes first must not free the
/// console under the other: that was Tab reaching END SESSION behind a
/// projected QR sheet the moment the patch notes were dismissed.
describe("holdInert", () => {
  it("keeps the console inert until every hold is released", () => {
    const app = document.createElement("div");
    const notes = holdInert(app);
    const sheet = holdInert(app);
    expect(app.hasAttribute("inert")).toBe(true);
    notes();
    expect(app.hasAttribute("inert")).toBe(true);
    sheet();
    expect(app.hasAttribute("inert")).toBe(false);
  });

  it("ignores a release called twice", () => {
    const app = document.createElement("div");
    const first = holdInert(app);
    const second = holdInert(app);
    first();
    first();
    expect(app.hasAttribute("inert")).toBe(true);
    second();
    expect(app.hasAttribute("inert")).toBe(false);
  });
});
