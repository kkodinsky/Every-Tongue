// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { el, holdInert, linkFieldLabels } from "./dom";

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

describe("linkFieldLabels", () => {
  const field = () =>
    el("div", { class: "field" }, [
      el("label", {}, ["Email"]),
      el("input", { type: "email" }),
      el("label", { class: "hint" }, ["The address you signed up with."]),
    ]);

  it("ties the label and the hint to the control", () => {
    const root = el("div", {}, [field()]);
    linkFieldLabels(root);
    const input = root.querySelector("input")!;
    const [name, hint] = [...root.querySelectorAll("label")];
    expect(input.id).not.toBe("");
    expect(name!.htmlFor).toBe(input.id);
    expect(input.getAttribute("aria-describedby")).toBe(hint!.id);
  });

  it("is safe to run again, and gives each field its own id", () => {
    const root = el("div", {}, [field(), field()]);
    linkFieldLabels(root);
    const before = [...root.querySelectorAll("input")].map((i) => i.id);
    linkFieldLabels(root);
    expect([...root.querySelectorAll("input")].map((i) => i.id)).toEqual(before);
    expect(new Set(before).size).toBe(2);
  });

  it("leaves a control that already sits inside its label alone", () => {
    const root = el("div", {}, [
      el("div", { class: "field" }, [el("label", {}, [el("input", { type: "checkbox" }), "On"])]),
    ]);
    linkFieldLabels(root);
    expect(root.querySelector("input")!.id).toBe("");
  });
});
