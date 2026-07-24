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

  it("defaults volume to full and clamps to 0…1", () => {
    const storage = fakeStorage();
    expect(new Settings(storage).defaultVolume).toBe(1);
    const settings = new Settings(storage);
    settings.defaultVolume = 1.7;
    expect(new Settings(storage).defaultVolume).toBe(1);
    settings.defaultVolume = 0.4;
    expect(new Settings(storage).defaultVolume).toBe(0.4);
  });

  it("defaults engine to openai and round-trips azure", () => {
    const storage = fakeStorage();
    expect(new Settings(storage).engine).toBe("openai");
    const settings = new Settings(storage);
    settings.engine = "azure";
    expect(new Settings(storage).engine).toBe("azure");
  });

  it("defaults azure source to Estonian and round-trips", () => {
    const storage = fakeStorage();
    expect(new Settings(storage).azureSource).toBe("et-EE");
    const settings = new Settings(storage);
    settings.azureSource = "ru-RU";
    expect(new Settings(storage).azureSource).toBe("ru-RU");
  });

  it("round-trips the azure voice and clears it", () => {
    const storage = fakeStorage();
    expect(new Settings(storage).azureVoice).toBeNull();
    const settings = new Settings(storage);
    settings.azureVoice = "uk-UA-OstapNeural";
    expect(new Settings(storage).azureVoice).toBe("uk-UA-OstapNeural");
    settings.azureVoice = null;
    expect(new Settings(storage).azureVoice).toBeNull();
  });

  it("defaults input channel to null and round-trips a 0-based index", () => {
    const storage = fakeStorage();
    expect(new Settings(storage).inputChannel).toBeNull();
    const settings = new Settings(storage);
    settings.inputChannel = 2;
    expect(new Settings(storage).inputChannel).toBe(2);
    settings.inputChannel = null;
    expect(new Settings(storage).inputChannel).toBeNull();
  });

  it("defaults caption line count to 6 and clamps to a sane range", () => {
    const storage = fakeStorage();
    expect(new Settings(storage).captionLineCount).toBe(6);
    const settings = new Settings(storage);
    settings.captionLineCount = 0;
    expect(new Settings(storage).captionLineCount).toBe(1);
    settings.captionLineCount = 99;
    expect(new Settings(storage).captionLineCount).toBe(20);
    settings.captionLineCount = 8;
    expect(new Settings(storage).captionLineCount).toBe(8);
  });
});
