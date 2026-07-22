import { describe, expect, it } from "vitest";
import { initialScreen, resolveScreen } from "./router";

describe("router", () => {
  it("lands on settings for first run (no token)", () => {
    expect(initialScreen(false)).toBe("settings");
  });

  it("lands on live when a token is already saved", () => {
    expect(initialScreen(true)).toBe("live");
  });

  it("forces settings when navigation is requested without a token", () => {
    expect(resolveScreen("live", false)).toBe("settings");
    expect(resolveScreen("diagnostics", false)).toBe("settings");
  });

  it("passes navigation through once a token exists", () => {
    expect(resolveScreen("live", true)).toBe("live");
    expect(resolveScreen("diagnostics", true)).toBe("diagnostics");
    expect(resolveScreen("settings", true)).toBe("settings");
  });
});
