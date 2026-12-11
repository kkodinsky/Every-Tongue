// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { offlineSignal } from "../ui/testing/fakes";
import { AppStore } from "../ui/store";
import { SettingsScreen } from "../ui/screens/settingsScreen";
import { Settings, type KeyValueStorage } from "./settings";
import type { SetupSnapshot } from "./setup";
import { remainingSteps, shouldOfferTour, TOUR_STEPS } from "./tour";

const fakeStorage = (): KeyValueStorage => {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
};

const snapshot = (overrides: Partial<SetupSnapshot> = {}): SetupSnapshot => ({
  hasOwnKey: false,
  languages: ["English"],
  devicesAvailable: true,
  inputDeviceLabel: null,
  outputDeviceLabel: null,
  inputHasSignal: false,
  outputTest: null,
  untestedOutputs: [],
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
  //
  // Checked against the REAL Settings screen, mounted. This used to compare
  // the step list to a hand-typed set of tag names, and the set was wrong for
  // weeks: "key" and "languages" were in it while no element carried either,
  // so those two steps centred a card over nothing and the test stayed green.
  // The only list that cannot drift from the DOM is the DOM.
  it("only points at controls the Settings screen actually tags", () => {
    const store = new AppStore({
      signal: offlineSignal(),
      settings: new Settings(fakeStorage()),
      audioElement: document.createElement("audio"),
    });
    const root = document.createElement("div");
    document.body.append(root);
    new SettingsScreen(store).mount(root);

    for (const step of TOUR_STEPS) {
      if (step.target === null) continue;
      expect(step.screen, `${step.id} points at a screen this test does not mount`).toBe(
        "settings",
      );
      expect(
        root.querySelector(`[data-tour="${step.target}"]`),
        `${step.id} points at data-tour="${step.target}", which nothing carries`,
      ).not.toBeNull();
    }
    root.remove();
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
  });

});
