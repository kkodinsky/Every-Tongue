import { describe, expect, it } from "vitest";
import { initialScreen, resolveScreen } from "./router";

describe("router", () => {
  it("lands on setup for first run (no credential)", () => {
    expect(initialScreen(false)).toBe("setup");
  });

  it("lands on live once the console can reach a translator", () => {
    expect(initialScreen(true)).toBe("live");
  });

  it("sends Live to setup while the console has no credential", () => {
    expect(resolveScreen("live", false)).toBe("setup");
    expect(resolveScreen("setup", false)).toBe("setup");
  });

  // Settings holds the key and the passphrase. Gating it on already having one
  // would leave a new church with no way to enter either.
  it("never gates Settings, credential or not", () => {
    expect(resolveScreen("settings", false)).toBe("settings");
    expect(resolveScreen("settings", true)).toBe("settings");
  });

  it("passes navigation through once a credential exists", () => {
    expect(resolveScreen("live", true)).toBe("live");
    expect(resolveScreen("setup", true)).toBe("setup");
    expect(resolveScreen("settings", true)).toBe("settings");
  });
});
