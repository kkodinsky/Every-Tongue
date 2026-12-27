import { describe, expect, it } from "vitest";
import {
  applyConfig,
  changedKeys,
  confirmedConfig,
  configsEqual,
  snapshotConfig,
  SYNCED_KEYS,
} from "./consoleConfig";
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
  it("carries the translation model, which is not a secret", () => {
    expect(SYNCED_KEYS).toContain("geminiLiveModel");
    const storage = fakeStorage({ geminiLiveModel: "models/gemini-4-live-translate" });
    expect(snapshotConfig(storage).geminiLiveModel).toBe("models/gemini-4-live-translate");
  });

  it("carries room languages and clears them when the organization has none", () => {
    expect(SYNCED_KEYS).toContain("roomLanguages");
    const storage = fakeStorage({ roomLanguages: '["et","ru"]' });
    expect(snapshotConfig(storage).roomLanguages).toBe('["et","ru"]');

    const target = fakeStorage({ roomLanguages: '["fi"]' });
    applyConfig(target, { roomLanguages: '["et","ru"]' });
    expect(target.getItem("roomLanguages")).toBe('["et","ru"]');
    applyConfig(target, {});
    expect(target.getItem("roomLanguages")).toBeNull();
  });

  it("never carries a device id", () => {
    expect(SYNCED_KEYS).not.toContain("inputDeviceId");
    expect(SYNCED_KEYS).not.toContain("outputDeviceId");
  });

  it("carries the settings that describe how a service runs", () => {
    const storage = fakeStorage({
      channelSlots: '[{"enabled":true}]',
      fixedRoomCode: "GRACE3",
      operatorToken: "shared-passphrase",
      inputDeviceId: "device-abc",
    });
    const config = snapshotConfig(storage);
    expect(config).toEqual({
      channelSlots: '[{"enabled":true}]',
      fixedRoomCode: "GRACE3",
    });
  });

  // Written by a console that still had an engine to choose. A church row from
  // before 2026-08-20 carries both of these; neither may reach a browser, or a
  // console would restore a setting for a feature that no longer exists.
  it("drops the retired engine settings a stale church row still carries", () => {
    const storage = fakeStorage({ translationEngine: "openai", targetLanguageCode: "ru" });
    expect(snapshotConfig(storage)).toEqual({});
    const fresh = fakeStorage();
    applyConfig(fresh, { translationEngine: "openai", targetLanguageCode: "ru" });
    expect(fresh.getItem("translationEngine")).toBeNull();
    expect(fresh.getItem("targetLanguageCode")).toBeNull();
  });

  // A laptop on an older build still snapshots keys this build has retired,
  // and pushes them to the church's row. Each must be dropped on the way in —
  // never written into localStorage under a name nothing here reads — and the
  // keys that still matter must arrive untouched alongside them.
  it("ignores a key an older laptop's config still carries", () => {
    const fresh = fakeStorage();
    applyConfig(fresh, { geminiTargetLanguage: "et", captionLineCount: "8" });
    expect(fresh.getItem("geminiTargetLanguage")).toBeNull();
    expect(fresh.getItem("captionLineCount")).toBe("8");
    // And this build never sends it back, so the stale value dies out of the
    // church's row the first time a current console writes.
    expect(snapshotConfig(fakeStorage({ geminiTargetLanguage: "et" }))).toEqual({});
  });

  it("omits unset keys rather than writing them as empty", () => {
    expect(snapshotConfig(fakeStorage())).toEqual({});
  });
});

describe("applying a church's config to a browser", () => {
  it("leaves this browser's secrets and devices untouched", () => {
    const storage = fakeStorage({ operatorToken: "mine", inputDeviceId: "device-abc" });
    applyConfig(storage, { fixedRoomCode: "GRACE3" });
    expect(storage.getItem("operatorToken")).toBe("mine");
    expect(storage.getItem("inputDeviceId")).toBe("device-abc");
    expect(storage.getItem("fixedRoomCode")).toBe("GRACE3");
  });

  // The church's setup is what the browser ends up with — not the church's
  // setup layered over whatever the last volunteer left behind.
  it("clears a local setting the church does not have", () => {
    const storage = fakeStorage({ fixedRoomCode: "OLDCDE", captionLineCount: "6" });
    applyConfig(storage, { captionLineCount: "6" });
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
      channelSlots: { not: "a string" },
    });
    expect(storage.getItem("operatorToken")).toBeNull();
    expect(storage.getItem("inputDeviceId")).toBeNull();
    expect(storage.getItem("channelSlots")).toBeNull();
    expect(storage.map.size).toBe(0);
  });

  it("survives a malformed payload without throwing", () => {
    const storage = fakeStorage({ fixedRoomCode: "GRACE3" });
    expect(() => applyConfig(storage, null)).not.toThrow();
    expect(() => applyConfig(storage, "not an object")).not.toThrow();
    expect(storage.getItem("fixedRoomCode")).toBeNull();
  });
});

describe("deciding whether to write", () => {
  it("treats identical setups as equal so an idle console never writes", () => {
    const a = snapshotConfig(fakeStorage({ fixedRoomCode: "GRACE3" }));
    const b = snapshotConfig(fakeStorage({ fixedRoomCode: "GRACE3" }));
    expect(configsEqual(a, b)).toBe(true);
  });

  it("notices a changed and a removed setting", () => {
    const base = snapshotConfig(fakeStorage({ captionLineCount: "6", fixedRoomCode: "GRACE3" }));
    expect(
      configsEqual(
        base,
        snapshotConfig(fakeStorage({ captionLineCount: "8", fixedRoomCode: "GRACE3" })),
      ),
    ).toBe(false);
    expect(configsEqual(base, snapshotConfig(fakeStorage({ captionLineCount: "6" })))).toBe(false);
  });
});

/// The church wifi left the printed sheet on 2026-12-11. A row an older build
/// wrote still carries it; this build neither applies it nor sends it back.
describe("the retired church wifi", () => {
  it("is not applied from a row, and not sent from a browser", () => {
    const desk = fakeStorage();
    applyConfig(desk, { wifiSsid: "Church Guest", wifiPassword: "pw", captionLineCount: "8" });
    expect(desk.map.has("wifiSsid")).toBe(false);
    expect(desk.map.has("wifiPassword")).toBe(false);
    expect(desk.map.get("captionLineCount")).toBe("8");
    expect(snapshotConfig(fakeStorage({ wifiSsid: "Net", wifiPassword: "pw" }))).toEqual({});
    expect(confirmedConfig({ wifiSsid: "Net", wifiPassword: "pw" })).toEqual({});
  });
});

describe("the volume pair", () => {
  // Codex review: an older laptop's linear volume merged with this browser's
  // pending dB fader produced a row the two builds played 6 dB apart.
  it("counts both volume keys as changed when either moved", () => {
    const before = { defaultVolume: "1" };
    const after = { defaultVolume: "1", outputFader: "1" };
    expect(changedKeys(before, after).sort()).toEqual(["defaultVolume", "outputFader"]);
  });
});

describe("the languages pair", () => {
  // The list and the old two slots move together: a merge that took one from
  // each side would read as an older build's edit and rewrite the list.
  it("counts both language keys as changed when either moved", () => {
    expect(changedKeys({}, { feeds: "[]" }).sort()).toEqual(["channelSlots", "feeds"]);
    expect(changedKeys({}, { channelSlots: "[]" }).sort()).toEqual(["channelSlots", "feeds"]);
  });
});

describe("a row from an older build, which has no list", () => {
  const three = JSON.stringify([
    { language: "en", output: "m0" },
    { language: "ru", output: "m1" },
    { language: "ko", output: "m2" },
  ]);
  const slots = (second: string) =>
    JSON.stringify([
      { enabled: true, targetLanguage: "en", output: "m0" },
      { enabled: true, targetLanguage: second, output: "m1" },
    ]);

  // An older tab synced something else; its slots still match the list's first
  // two, so the third language must survive.
  it("keeps this browser's list when the row's slots agree with it", () => {
    const desk = fakeStorage({ feeds: three });
    applyConfig(desk, { channelSlots: slots("ru"), captionLineCount: "8" });
    expect(desk.map.get("feeds")).toBe(three);
  });

  it("lets an older build's different slots stand", () => {
    const desk = fakeStorage({ feeds: three });
    applyConfig(desk, { channelSlots: slots("et") });
    expect(desk.map.has("feeds")).toBe(false);
    expect(desk.map.get("channelSlots")).toBe(slots("et"));
  });
});

describe("a row from an older build, which has no phones switch", () => {
  it("keeps this browser's choice and carried cap while the old number agrees", () => {
    const desk = fakeStorage({ phonesChooseLanguages: "1", phonesChooseCapCarried: "3" });
    applyConfig(desk, { onDemandFeedLimit: "3" });
    expect(desk.map.get("phonesChooseLanguages")).toBe("1");
    expect(desk.map.get("phonesChooseCapCarried")).toBe("3");
    const off = fakeStorage({ phonesChooseLanguages: "0" });
    applyConfig(off, { onDemandFeedLimit: "0" });
    expect(off.map.get("phonesChooseLanguages")).toBe("0");
  });

  it("lets an older build's change of the number stand", () => {
    const desk = fakeStorage({ phonesChooseLanguages: "1" });
    applyConfig(desk, { onDemandFeedLimit: "0" });
    expect(desk.map.has("phonesChooseLanguages")).toBe(false);
    const off = fakeStorage({ phonesChooseLanguages: "0" });
    applyConfig(off, { onDemandFeedLimit: "4" });
    expect(off.map.has("phonesChooseLanguages")).toBe(false);
  });
});
