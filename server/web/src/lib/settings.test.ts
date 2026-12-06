import { FADER_MIN_AUDIBLE, faderToGain } from "./audioMath";
import { describe, expect, it } from "vitest";
import {
  ON_DEMAND_LIMIT_DEFAULT,
  ON_DEMAND_LIMIT_MAX,
  Settings,
  SLOT_COUNT,
} from "./settings";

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
  // The permanent room code is what a printed QR encodes, so it has to survive
  // a reload exactly as typed-and-normalized — and it has to refuse anything
  // the console could not actually open, rather than saving a code that would
  // silently be ignored at Go Live.
  it("has no permanent room code until one is set", () => {
    expect(new Settings(fakeStorage()).fixedRoomCode).toBeNull();
  });

  it("normalizes a permanent room code as it is saved", () => {
    const storage = fakeStorage();
    new Settings(storage).fixedRoomCode = "j4k-7pq";
    expect(new Settings(storage).fixedRoomCode).toBe("J4K7PQ");
  });

  it("refuses a room code the console could not open", () => {
    const settings = new Settings(fakeStorage());
    settings.fixedRoomCode = "J4K7PQ";
    // Too short, and the confusable letters the code alphabet drops.
    settings.fixedRoomCode = "J4K";
    expect(settings.fixedRoomCode).toBeNull();
    settings.fixedRoomCode = "IOSZUV";
    expect(settings.fixedRoomCode).toBeNull();
  });

  it("clears the permanent room code when set to null", () => {
    const settings = new Settings(fakeStorage());
    settings.fixedRoomCode = "J4K7PQ";
    settings.fixedRoomCode = null;
    expect(settings.fixedRoomCode).toBeNull();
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

  // The fader went from linear gain to dB. A church's saved level must play
  // at the same gain after the upgrade, not 14–24 dB quieter.
  it("reads a volume saved on the old linear fader at the same gain", () => {
    const storage = fakeStorage();
    storage.setItem("defaultVolume", "0.5");
    const position = new Settings(storage).defaultVolume;
    expect(faderToGain(position)).toBeCloseTo(0.5, 6);
    storage.setItem("defaultVolume", "0");
    expect(new Settings(storage).defaultVolume).toBe(0);
    storage.setItem("defaultVolume", "0.001"); // below the fader's floor: quiet, not muted
    expect(new Settings(storage).defaultVolume).toBe(FADER_MIN_AUDIBLE);
    storage.setItem("defaultVolume", "1");
    expect(new Settings(storage).defaultVolume).toBe(1);
  });

  it("prefers the dB fader, and keeps the legacy linear value in step for older consoles", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.defaultVolume = 0.5;
    expect(storage.getItem("outputFader")).toBe("0.5");
    expect(Number(storage.getItem("defaultVolume"))).toBeCloseTo(faderToGain(0.5), 10);
    // An older build changed the volume since: it wrote only the legacy key,
    // so that is the newer level and wins.
    storage.setItem("defaultVolume", "0.9");
    expect(faderToGain(new Settings(storage).defaultVolume)).toBeCloseTo(0.9, 6);
    // Every position the fader can sit at reads back as itself.
    for (let step = 0; step <= 20; step++) {
      settings.defaultVolume = step / 20;
      expect(new Settings(storage).defaultVolume).toBeCloseTo(step / 20, 10);
    }
  });

  // Azure was removed. A console that still has it saved was running two
  // feeds with per-channel routing and a glossary, all of which mean something
  // on Gemini and nothing on single-feed OpenAI — dropping it to the default
  // would silently discard its second language.
  it("defaults the Gemini glossary to null and round-trips text", () => {
    const storage = fakeStorage();
    expect(new Settings(storage).geminiGlossary).toBeNull();
    const settings = new Settings(storage);
    settings.geminiGlossary = "'healthy teaching' → 'terve õpetus'";
    expect(new Settings(storage).geminiGlossary).toBe("'healthy teaching' → 'terve õpetus'");
  });

  it("treats a blank Gemini glossary as none — whitespace must not become a systemInstruction", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.geminiGlossary = "notes";
    settings.geminiGlossary = "   ";
    expect(new Settings(storage).geminiGlossary).toBeNull();
    settings.geminiGlossary = "notes";
    settings.geminiGlossary = null;
    expect(new Settings(storage).geminiGlossary).toBeNull();
  });

  it("remembers the glossary filename, and drops it when the glossary clears", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.geminiGlossary = "grace → arm";
    settings.geminiGlossaryName = "glossary.md";
    expect(new Settings(storage).geminiGlossaryName).toBe("glossary.md");
    settings.geminiGlossary = null;
    // A lingering name would show "glossary.md loaded" over no instruction.
    expect(new Settings(storage).geminiGlossaryName).toBeNull();
  });

  it("has no saved translation model until one is chosen, so the deployment default applies", () => {
    const storage = fakeStorage();
    expect(new Settings(storage).geminiLiveModel).toBeNull();
  });

  it("saves an allowlisted model and ignores anything else without erasing an unknown id", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.geminiLiveModel = "gemini-4-live-translate";
    expect(storage.getItem("geminiLiveModel")).toBe("models/gemini-4-live-translate");
    expect(new Settings(storage).geminiLiveModel).toBe("models/gemini-4-live-translate");
    settings.geminiLiveModel = "models/gemini-3.5-live-translate-preview";
    expect(new Settings(storage).geminiLiveModel).toBe("models/gemini-3.5-live-translate-preview");

    settings.geminiLiveModel = "models/not-real";
    expect(storage.getItem("geminiLiveModel")).toBeNull();

    storage.setItem("geminiLiveModel", "models/gemini-9-live-translate");
    expect(new Settings(storage).geminiLiveModel).toBeNull();
    expect(storage.getItem("geminiLiveModel")).toBe("models/gemini-9-live-translate");
  });

  it("assumes no human interpreter until the church says otherwise", () => {
    // Off by default: it adds a sentence to every session's setup message, and
    // a church with nobody on stage should send the baseline instruction.
    expect(new Settings(fakeStorage()).interpreterInRoom).toBe(false);
  });

  it("round-trips the human-interpreter switch and clears the key when off", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.interpreterInRoom = true;
    expect(new Settings(storage).interpreterInRoom).toBe(true);
    settings.interpreterInRoom = false;
    expect(storage.getItem("interpreterInRoom")).toBeNull();
    expect(new Settings(storage).interpreterInRoom).toBe(false);
  });

  it("defaults to two slots with only the first enabled", () => {
    const slots = new Settings(fakeStorage()).channelSlots;
    expect(slots).toHaveLength(2);
    expect(slots[0]).toEqual({ enabled: true, targetLanguage: "en", output: "device" });
    expect(slots[1]?.enabled).toBe(false);
  });

  it("round-trips both slots", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.channelSlots = [
      { enabled: true, targetLanguage: "en", output: "m0" },
      { enabled: true, targetLanguage: "ru", output: "m1" },
    ];
    const reloaded = new Settings(storage).channelSlots;
    expect(reloaded[0]?.output).toBe("m0");
    expect(reloaded[1]).toEqual({ enabled: true, targetLanguage: "ru", output: "m1" });
  });

  it("always keeps slot 0 enabled even if stored as disabled", () => {
    const storage = fakeStorage();
    storage.setItem(
      "channelSlots",
      JSON.stringify([{ enabled: false, targetLanguage: "en", output: "device" }]),
    );
    expect(new Settings(storage).channelSlots[0]?.enabled).toBe(true);
  });

  // A code this build does not speak — a synced row from a newer build that
  // does — is the church's setting, and reads back exactly as stored. Reading
  // it as the default and writing that back (which this did for a day) synced
  // a silent revert to the laptop that could speak it. The store skips such a
  // slot at Go Live and says so; Settings labels it. Neither rewrites it.
  it("keeps a language this build does not know, rather than correcting it", () => {
    const storage = fakeStorage();
    storage.setItem(
      "channelSlots",
      JSON.stringify([
        { enabled: true, targetLanguage: "xx", output: "m0" },
        { enabled: true, targetLanguage: "et", output: "m1" },
      ]),
    );
    const settings = new Settings(storage);
    expect(settings.channelSlots[0]?.targetLanguage).toBe("xx");
    // And a round trip through the setter — any edit to any slot — leaves it.
    settings.channelSlots = settings.channelSlots;
    expect(JSON.parse(storage.getItem("channelSlots")!)[0].targetLanguage).toBe("xx");
  });

  // The voice picker went with the engines that had voices. A slot saved by an
  // older build still carries `voiceId`; it must neither surface nor be
  // written back out once this build touches the slots.
  it("drops the retired voiceId from stored slots", () => {
    const storage = fakeStorage();
    storage.setItem(
      "channelSlots",
      JSON.stringify([
        { enabled: true, targetLanguage: "en", voiceId: "en-US-GuyNeural", output: "m0" },
      ]),
    );
    const settings = new Settings(storage);
    expect(settings.channelSlots[0]).toEqual({ enabled: true, targetLanguage: "en", output: "m0" });
    settings.channelSlots = settings.channelSlots;
    expect(storage.getItem("channelSlots")).not.toContain("voiceId");
  });

  it("falls back to defaults on corrupt slot data", () => {
    const storage = fakeStorage();
    storage.setItem("channelSlots", "{not json");
    const slots = new Settings(storage).channelSlots;
    expect(slots).toHaveLength(2);
    expect(slots[0]?.targetLanguage).toBe("en");
  });

  it("ignores extra slots beyond the supported count", () => {
    const storage = fakeStorage();
    storage.setItem(
      "channelSlots",
      JSON.stringify([
        { enabled: true, targetLanguage: "en", output: "m0" },
        { enabled: true, targetLanguage: "ru", output: "m1" },
        { enabled: true, targetLanguage: "uk", output: "m2" },
      ]),
    );
    expect(new Settings(storage).channelSlots).toHaveLength(2);
  });

  // Spendable: every one of these is another Live API session on the church's
  // own key, so a stored value that cannot be read must resolve to the
  // conservative default rather than to whatever Number() made of it.
  it("defaults the on-demand feed limit to something small", () => {
    expect(new Settings(fakeStorage()).onDemandFeedLimit).toBe(ON_DEMAND_LIMIT_DEFAULT);
    expect(ON_DEMAND_LIMIT_DEFAULT).toBeLessThanOrEqual(SLOT_COUNT);
  });

  it("round-trips an on-demand limit, including a deliberate zero", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.onDemandFeedLimit = 4;
    expect(new Settings(storage).onDemandFeedLimit).toBe(4);
    // 0 is a real choice — offer phones only the configured languages — and
    // must not read back as "unset" and become the default.
    settings.onDemandFeedLimit = 0;
    expect(new Settings(storage).onDemandFeedLimit).toBe(0);
  });

  it("clamps the on-demand limit to what a booth laptop can carry", () => {
    const settings = new Settings(fakeStorage());
    settings.onDemandFeedLimit = 99;
    expect(settings.onDemandFeedLimit).toBe(ON_DEMAND_LIMIT_MAX);
    settings.onDemandFeedLimit = -3;
    expect(settings.onDemandFeedLimit).toBe(0);
    settings.onDemandFeedLimit = 2.7;
    expect(settings.onDemandFeedLimit).toBe(3);
  });

  it("reads a corrupt on-demand limit as the default, never as unbounded", () => {
    const storage = fakeStorage();
    storage.setItem("onDemandFeedLimit", "all of them");
    expect(new Settings(storage).onDemandFeedLimit).toBe(ON_DEMAND_LIMIT_DEFAULT);
    storage.setItem("onDemandFeedLimit", "1e9");
    expect(new Settings(storage).onDemandFeedLimit).toBe(ON_DEMAND_LIMIT_MAX);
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

  it("defaults the input gate floor to off (null) and round-trips a level", () => {
    const storage = fakeStorage();
    expect(new Settings(storage).inputFloorDb).toBeNull();
    const settings = new Settings(storage);
    settings.inputFloorDb = -45;
    expect(new Settings(storage).inputFloorDb).toBe(-45);
    settings.inputFloorDb = null;
    expect(new Settings(storage).inputFloorDb).toBeNull();
  });

  it("clamps the gate floor to the slider's range", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    // Above -30 a gate sits in normal speech level and mutes the service.
    settings.inputFloorDb = -5;
    expect(new Settings(storage).inputFloorDb).toBe(-30);
  });

  it("treats a floor at or below the slider's bottom as off", () => {
    // -80 IS the slider's Off position: a stored -80 must never read back as
    // an engaged gate that the slider renders as Off.
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.inputFloorDb = -80;
    expect(new Settings(storage).inputFloorDb).toBeNull();
    settings.inputFloorDb = -120;
    expect(new Settings(storage).inputFloorDb).toBeNull();
    storage.setItem("inputFloorDb", "-80"); // written by an older build
    expect(new Settings(storage).inputFloorDb).toBeNull();
  });

  it("treats a corrupt stored gate floor as off", () => {
    const storage = fakeStorage();
    storage.setItem("inputFloorDb", "not-a-number");
    expect(new Settings(storage).inputFloorDb).toBeNull();
  });
});

describe("named API keys", () => {
  // A fresh console holds no credential at all. There is no server key behind
  // the empty selection any more, so this is the state the setup checklist has
  // to catch — not a working default.
  it("has no key at all until one is selected", () => {
    const keys = new Settings(fakeStorage()).geminiKeys;
    expect(keys.list()).toEqual([]);
    expect(keys.active()).toBeNull();
    expect(keys.activeName()).toBe("No key");
  });

  it("selects a key by name and reports whose it is", () => {
    const storage = fakeStorage();
    const keys = new Settings(storage).geminiKeys;
    keys.selectedId = keys.add("Booth key", "AIza-booth").id;
    const reloaded = new Settings(storage).geminiKeys;
    expect(reloaded.active()).toBe("AIza-booth");
    expect(reloaded.activeName()).toBe("Booth key");
  });

  // One provider left, so the two-store separation this used to assert is gone.
  // The store still keys off its own names, which is what keeps a future second
  // provider from inheriting these keys.
  it("keeps keys under the provider's own storage names", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Google", "AIza-x").id;
    expect(storage.getItem("geminiApiKeys")).toContain("AIza-x");
    expect(storage.getItem("openaiApiKeys")).toBeNull();
  });

  // Removing the key you were running on leaves the console with none, rather
  // than sliding the selection onto whoever else's key happens to be in the
  // list. Nobody chose that account.
  it("clears the selection when the selected key is removed", () => {
    const settings = new Settings(fakeStorage());
    const added = settings.geminiKeys.add("Booth key", "AIza-booth");
    settings.geminiKeys.selectedId = added.id;
    settings.geminiKeys.remove(added.id);
    expect(settings.geminiKeys.active()).toBeNull();
    expect(settings.geminiKeys.activeName()).toBe("No key");
  });

  it("leaves the other keys alone when one is removed", () => {
    const settings = new Settings(fakeStorage());
    const mine = settings.geminiKeys.add("Booth", "AIza-b");
    const theirs = settings.geminiKeys.add("Desk", "AIza-d");
    settings.geminiKeys.selectedId = mine.id;
    settings.geminiKeys.remove(theirs.id);
    expect(settings.geminiKeys.list()).toEqual([{ id: mine.id, name: "Booth", key: "AIza-b" }]);
    expect(settings.geminiKeys.active()).toBe("AIza-b"); // selection survives
  });

  it("never reuses the id of a removed key", () => {
    const settings = new Settings(fakeStorage());
    const first = settings.geminiKeys.add("One", "a");
    settings.geminiKeys.add("Two", "b");
    settings.geminiKeys.remove(first.id);
    // Counting from the list length would hand "2" out twice.
    expect(settings.geminiKeys.add("Three", "c").id).toBe("3");
  });

  it("reads a dangling selection as the built-in key", () => {
    const storage = fakeStorage();
    storage.setItem("geminiApiKeyId", "17"); // removed in another tab
    expect(new Settings(storage).geminiKeys.active()).toBeNull();
  });

  it("survives a corrupted key list", () => {
    const storage = fakeStorage();
    storage.setItem("geminiApiKeys", "{not json");
    expect(new Settings(storage).geminiKeys.list()).toEqual([]);
  });

  it("adopts a pre-naming pasted key and keeps billing it", () => {
    // The upgrade must not quietly move a live church's usage onto someone
    // else's account, so the migrated key stays selected.
    const storage = fakeStorage();
    storage.setItem("geminiApiKey", "AIza-legacy");
    const keys = new Settings(storage).geminiKeys;
    expect(keys.active()).toBe("AIza-legacy");
    expect(keys.list()).toHaveLength(1);
    expect(storage.getItem("geminiApiKey")).toBeNull(); // migrated once, not re-added
    expect(new Settings(storage).geminiKeys.list()).toHaveLength(1);
  });

  it("ignores an empty legacy key", () => {
    const storage = fakeStorage();
    storage.setItem("geminiApiKey", "");
    const keys = new Settings(storage).geminiKeys;
    expect(keys.list()).toEqual([]);
    expect(keys.active()).toBeNull();
  });

  // Removing the code that reads a value does not remove the value. Two of
  // these are live secrets — the shared passphrase and the church's OpenAI keys
  // — sitting in the localStorage of every console that ever saved one.
  it("deletes retired keys it finds in storage", () => {
    const storage = fakeStorage();
    const retired = {
      operatorToken: "the-old-shared-passphrase",
      openaiApiKey: "sk-legacy",
      openaiApiKeys: '[{"id":"1","name":"Booth","key":"sk-booth"}]',
      openaiApiKeyId: "1",
      translationEngine: "openai",
      targetLanguageCode: "ru",
      geminiTargetLanguage: "et",
    };
    for (const [k, v] of Object.entries(retired)) storage.setItem(k, v);
    new Settings(storage);
    for (const k of Object.keys(retired)) {
      expect(storage.getItem(k), `${k} survived`).toBeNull();
    }
  });

  // The retirement must not touch what the console still runs on.
  it("leaves the settings it still reads alone", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Google", "AIza-x").id;
    settings.fixedRoomCode = "J4K7PQ";
    const reloaded = new Settings(storage);
    expect(reloaded.geminiKeys.active()).toBe("AIza-x");
    expect(reloaded.fixedRoomCode).toBe("J4K7PQ");
  });
});

describe("Settings wifi", () => {
  // "" is how a cleared name syncs as a removal; an absent key would read as
  // "never set" and leave the other laptops' wifi in place (consoleConfig.ts).
  it("stores a cleared network name as empty, and reads it as none", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    expect(storage.getItem("wifiSsid")).toBeNull();
    settings.wifiSsid = "  Church Guest ";
    expect(settings.wifiSsid).toBe("Church Guest");
    settings.wifiSsid = "   ";
    expect(storage.getItem("wifiSsid")).toBe("");
    expect(settings.wifiSsid).toBeNull();
  });
});
