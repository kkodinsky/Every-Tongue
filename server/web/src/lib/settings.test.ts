import { describe, expect, it } from "vitest";
import { Settings } from "./settings";

// Port of Tests/LanguageTests.swift's LanguageStore round-trip tests, widened
// to the console's whole persisted operator setup.
const fakeStorage = () => {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
};

describe("Settings", () => {
  it("defaults the target language to English", () => {
    expect(new Settings(fakeStorage()).targetLanguage).toBe("en");
  });

  it("round-trips a concrete language selection", () => {
    const storage = fakeStorage();
    new Settings(storage).targetLanguage = "ru";
    expect(new Settings(storage).targetLanguage).toBe("ru");
  });

  it("has no token until one is saved", () => {
    const settings = new Settings(fakeStorage());
    expect(settings.token).toBeNull();
    settings.token = "secret-token";
    expect(settings.token).toBe("secret-token");
  });

  it("clears the token when set to null", () => {
    const settings = new Settings(fakeStorage());
    settings.token = "secret-token";
    settings.token = null;
    expect(settings.token).toBeNull();
  });

  it("round-trips device ids independently", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.inputDeviceId = "usb-in";
    settings.outputDeviceId = "usb-out";
    const reloaded = new Settings(storage);
    expect(reloaded.inputDeviceId).toBe("usb-in");
    expect(reloaded.outputDeviceId).toBe("usb-out");
  });
});
