import { describe, expect, it } from "vitest";
import type { SetupSnapshot } from "./setup";
import { remainingSteps, shouldOfferTour, TOUR_STEPS } from "./tour";

const snapshot = (overrides: Partial<SetupSnapshot> = {}): SetupSnapshot => ({
  engine: "openai",
  hasOwnKey: false,
  hasToken: false,
  languages: ["English"],
  devicesAvailable: true,
  inputDeviceLabel: null,
  outputDeviceLabel: null,
  inputHasSignal: false,
  outputTest: null,
  listenersEnabled: false,
  fixedRoomCode: null,
  ...overrides,
});

const ids = (s: SetupSnapshot) => remainingSteps(s).map((step) => step.id);

describe("what a fresh console is walked through", () => {
  it("covers the whole path, in the order sound travels", () => {
    expect(ids(snapshot())).toEqual([
      "welcome",
      "key",
      "languages",
      "input",
      "meter",
      "output",
      "test-tone",
      "listeners",
      "done",
    ]);
  });

  // Every step points at a control that exists, or deliberately at nothing.
  it("only points at controls the console actually tags", () => {
    const tagged = new Set([
      "key",
      "device-access",
      "languages",
      "input",
      "meter",
      "output",
      "test-tone",
      "listeners",
    ]);
    for (const step of TOUR_STEPS) {
      if (step.target !== null) expect(tagged.has(step.target)).toBe(true);
    }
  });
});

describe("microphone access", () => {
  // A browser lists no audio hardware until a page has been allowed to use
  // it, which is the state every fresh console is in — so this comes before
  // the device pickers it would otherwise be pointing at empty.
  it("walks through granting access, before the device steps", () => {
    const order = ids(snapshot({ devicesAvailable: false }));
    expect(order).toContain("mic");
    expect(order.indexOf("mic")).toBeLessThan(order.indexOf("input"));
  });

  it("skips it once the browser has listed devices", () => {
    expect(ids(snapshot({ devicesAvailable: true }))).not.toContain("mic");
  });
});

describe("a console that is partly set up", () => {
  // A church that already has a key should not be marched through adding one.
  it("skips what is already done", () => {
    expect(ids(snapshot({ hasOwnKey: true }))).not.toContain("key");
    expect(ids(snapshot({ hasToken: true }))).not.toContain("key");
  });

  // Both sound-in steps exist to prove one thing, so evidence retires both.
  it("drops both input steps once the meter has seen signal", () => {
    const remaining = ids(snapshot({ inputHasSignal: true }));
    expect(remaining).not.toContain("input");
    expect(remaining).not.toContain("meter");
  });

  it("drops both output steps once the tone has run", () => {
    const remaining = ids(snapshot({ outputTest: "pass" }));
    expect(remaining).not.toContain("output");
    expect(remaining).not.toContain("test-tone");
  });

  // A failed tone is not a done step — it is the reason to be standing here.
  it("keeps the output steps when the tone failed", () => {
    expect(ids(snapshot({ outputTest: "fail" }))).toContain("test-tone");
  });

  // Nobody discovers a feature they were never told about, and the languages
  // step has a default that a church should still look at deliberately.
  it("always shows phones and languages", () => {
    const configured = snapshot({
      hasOwnKey: true,
      inputHasSignal: true,
      outputTest: "pass",
      listenersEnabled: true,
      fixedRoomCode: "GRACE3",
    });
    expect(ids(configured)).toContain("listeners");
    expect(ids(configured)).toContain("languages");
  });
});

describe("whether it starts on its own", () => {
  // The trigger is "this console cannot do anything yet", not "somebody is
  // new" — which we cannot know.
  it("offers itself only to a console with no credential", () => {
    expect(shouldOfferTour(snapshot())).toBe(true);
    expect(shouldOfferTour(snapshot({ hasOwnKey: true }))).toBe(false);
    expect(shouldOfferTour(snapshot({ hasToken: true }))).toBe(false);
  });

  // Azure has no bring-your-own path, so a key saved there is not a
  // credential and the walkthrough is still worth offering.
  it("still offers on Azure with only an own key saved", () => {
    expect(shouldOfferTour(snapshot({ engine: "azure", hasOwnKey: true }))).toBe(true);
  });
});
