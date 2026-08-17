import { describe, expect, it } from "vitest";
import { applyConfig, configsEqual, snapshotConfig, SYNCED_KEYS } from "./consoleConfig";
import type { KeyValueStorage } from "./settings";

const fakeStorage = (seed: Record<string, string> = {}): KeyValueStorage & { map: Map<string, string> } => {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
};

describe("what a church's config carries", () => {
  // The reason this list is an allowlist. A key that holds a credential must
  // have to be added deliberately, never synced because nobody remembered to
  // exclude it.
  it("never carries a secret", () => {
    for (const secret of [
      "operatorToken",
      "openaiApiKey",
      "openaiApiKeys",
      "openaiApiKeyId",
      "geminiApiKey",
      "geminiApiKeys",
      "geminiApiKeyId",
    ]) {
      expect(SYNCED_KEYS).not.toContain(secret);
    }
  });

  // A device id means nothing in another browser and names nothing on another
  // laptop. Syncing one would point a fresh machine at a device that does not
  // exist and call it configured.
  it("never carries a device id", () => {
    expect(SYNCED_KEYS).not.toContain("inputDeviceId");
    expect(SYNCED_KEYS).not.toContain("outputDeviceId");
  });

  it("carries the settings that describe how a service runs", () => {
    const storage = fakeStorage({
      translationEngine: "gemini",
      channelSlots: '[{"enabled":true}]',
      fixedRoomCode: "GRACE3",
      operatorToken: "shared-passphrase",
      inputDeviceId: "device-abc",
    });
    const config = snapshotConfig(storage);
    expect(config).toEqual({
      translationEngine: "gemini",
      channelSlots: '[{"enabled":true}]',
      fixedRoomCode: "GRACE3",
    });
  });

  it("omits unset keys rather than writing them as empty", () => {
    expect(snapshotConfig(fakeStorage())).toEqual({});
  });
});

describe("applying a church's config to a browser", () => {
  it("leaves this browser's secrets and devices untouched", () => {
    const storage = fakeStorage({ operatorToken: "mine", inputDeviceId: "device-abc" });
    applyConfig(storage, { translationEngine: "gemini" });
    expect(storage.getItem("operatorToken")).toBe("mine");
    expect(storage.getItem("inputDeviceId")).toBe("device-abc");
    expect(storage.getItem("translationEngine")).toBe("gemini");
  });

  // The church's setup is what the browser ends up with — not the church's
  // setup layered over whatever the last volunteer left behind.
  it("clears a local setting the church does not have", () => {
    const storage = fakeStorage({ fixedRoomCode: "OLDCDE", translationEngine: "gemini" });
    applyConfig(storage, { translationEngine: "gemini" });
    expect(storage.getItem("fixedRoomCode")).toBeNull();
  });

  // This arrives from the network. It must not be able to steer the console
  // into writing arbitrary keys, or into storing a non-string.
  it("ignores keys outside the allowlist and values that are not strings", () => {
    const storage = fakeStorage();
    applyConfig(storage, {
      operatorToken: "stolen",
      inputDeviceId: "attacker-device",
      __proto__: "nope",
      translationEngine: { not: "a string" },
    });
    expect(storage.getItem("operatorToken")).toBeNull();
    expect(storage.getItem("inputDeviceId")).toBeNull();
    expect(storage.getItem("translationEngine")).toBeNull();
    expect(storage.map.size).toBe(0);
  });

  it("survives a malformed payload without throwing", () => {
    const storage = fakeStorage({ translationEngine: "gemini" });
    expect(() => applyConfig(storage, null)).not.toThrow();
    expect(() => applyConfig(storage, "not an object")).not.toThrow();
    expect(storage.getItem("translationEngine")).toBeNull();
  });
});

describe("deciding whether to write", () => {
  it("treats identical setups as equal so an idle console never writes", () => {
    const a = snapshotConfig(fakeStorage({ translationEngine: "gemini" }));
    const b = snapshotConfig(fakeStorage({ translationEngine: "gemini" }));
    expect(configsEqual(a, b)).toBe(true);
  });

  it("notices a changed and a removed setting", () => {
    const base = snapshotConfig(fakeStorage({ translationEngine: "gemini", fixedRoomCode: "GRACE3" }));
    expect(
      configsEqual(
        base,
        snapshotConfig(fakeStorage({ translationEngine: "openai", fixedRoomCode: "GRACE3" })),
      ),
    ).toBe(false);
    expect(configsEqual(base, snapshotConfig(fakeStorage({ translationEngine: "gemini" })))).toBe(false);
  });
});
