import { FADER_MIN_AUDIBLE, faderToGain } from "./audioMath";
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

  it("defaults room languages to empty and round-trips up to three trimmed, unique codes", () => {
    const storage = fakeStorage();
    expect(new Settings(storage).roomLanguages).toEqual([]);
    const settings = new Settings(storage);
    settings.roomLanguages = [" et ", "", "et", "ru", "en", "de"];
    expect(new Settings(storage).roomLanguages).toEqual(["et", "ru", "en"]);
    expect(JSON.parse(storage.getItem("roomLanguages")!)).toEqual(["et", "ru", "en"]);
    // Cleared is stored, so account sync can tell it from a build without it.
    settings.roomLanguages = [];
    expect(storage.getItem("roomLanguages")).toBe("[]");
    expect(new Settings(storage).roomLanguages).toEqual([]);
  });

  it("preserves unknown room-language codes from newer builds and tolerates corrupt storage", () => {
    const storage = fakeStorage();
    storage.setItem("roomLanguages", JSON.stringify(["xx", "et"]));
    const settings = new Settings(storage);
    expect(settings.roomLanguages).toEqual(["xx", "et"]);
    settings.roomLanguages = settings.roomLanguages;
    expect(JSON.parse(storage.getItem("roomLanguages")!)).toEqual(["xx", "et"]);

    storage.setItem("roomLanguages", "{not json");
    expect(new Settings(storage).roomLanguages).toEqual([]);
    storage.setItem("roomLanguages", JSON.stringify({ et: true }));
    expect(new Settings(storage).roomLanguages).toEqual([]);
    storage.setItem("roomLanguages", JSON.stringify([42, " ru ", "ru", "en", "de", "fr"]));
    expect(new Settings(storage).roomLanguages).toEqual(["ru", "en", "de"]);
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

  // A new console starts with one language (2026-12-11), the same service the
  // old default ran: English on slot 1, slot 2 off.
  it("starts a new console with one language, English", () => {
    expect(new Settings(fakeStorage()).feeds).toEqual([{ targetLanguage: "en", output: "device" }]);
  });

  it("round-trips a list of any length, and keeps an empty one", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    const three = [
      { targetLanguage: "en", output: "m0" },
      { targetLanguage: "ru", output: "m1" },
      { targetLanguage: "ko", output: "s2" },
    ];
    settings.feeds = three;
    expect(new Settings(storage).feeds).toEqual(three);
    settings.feeds = [];
    expect(new Settings(storage).feeds).toEqual([]);
  });

  it("never lists the same language twice", () => {
    const settings = new Settings(fakeStorage());
    settings.feeds = [
      { targetLanguage: "en", output: "m0" },
      { targetLanguage: "en", output: "m1" },
    ];
    expect(settings.feeds).toEqual([{ targetLanguage: "en", output: "m0" }]);
  });

  // Upgrading must not change the service: the enabled old slots become the
  // list, in order, and a switched-off slot is not resurrected.
  it("migrates the old two slots on first load, keeping only enabled ones", () => {
    const storage = fakeStorage();
    storage.setItem(
      "channelSlots",
      JSON.stringify([
        { enabled: true, targetLanguage: "et", output: "m0" },
        { enabled: false, targetLanguage: "ru", output: "m1" },
      ]),
    );
    expect(new Settings(storage).feeds).toEqual([{ targetLanguage: "et", output: "m0" }]);
    storage.setItem(
      "channelSlots",
      JSON.stringify([
        { enabled: false, targetLanguage: "et", output: "m0" }, // slot 1 was always on
        { enabled: true, targetLanguage: "ru", output: "m1" },
      ]),
    );
    expect(new Settings(storage).feeds).toEqual([
      { targetLanguage: "et", output: "m0" },
      { targetLanguage: "ru", output: "m1" },
    ]);
  });

  // An older build let both slots name one language; the list never does.
  it("reads two old slots in the same language as one feed", () => {
    const storage = fakeStorage();
    storage.setItem(
      "channelSlots",
      JSON.stringify([
        { enabled: true, targetLanguage: "ru", output: "m0" },
        { enabled: true, targetLanguage: "ru", output: "m1" },
      ]),
    );
    expect(new Settings(storage).feeds).toEqual([{ targetLanguage: "ru", output: "m0" }]);
  });

  // An older console in the same church still reads the two slots, so they
  // are written too, as the list's first two.
  it("keeps writing the first two feeds in the old slot shape", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.feeds = [
      { targetLanguage: "en", output: "m0" },
      { targetLanguage: "ru", output: "m1" },
      { targetLanguage: "ko", output: "m2" },
    ];
    expect(JSON.parse(storage.getItem("channelSlots")!)).toEqual([
      { enabled: true, targetLanguage: "en", output: "m0" },
      { enabled: true, targetLanguage: "ru", output: "m1" },
    ]);
    settings.feeds = [{ targetLanguage: "et", output: "device" }];
    const slots = JSON.parse(storage.getItem("channelSlots")!);
    expect(slots[0]).toEqual({ enabled: true, targetLanguage: "et", output: "device" });
    expect(slots[1].enabled).toBe(false);
  });

  // The defaultVolume rule, for the languages: slots that no longer match what
  // this build wrote were written since, by an older build, and win.
  it("takes an older build's later edit to the slots, keeping the feeds past them", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.feeds = [
      { targetLanguage: "en", output: "m0" },
      { targetLanguage: "ru", output: "m1" },
      { targetLanguage: "ko", output: "m2" },
    ];
    storage.setItem(
      "channelSlots",
      JSON.stringify([
        { enabled: true, targetLanguage: "et", output: "m0" },
        { enabled: false, targetLanguage: "ru", output: "m1" },
      ]),
    );
    expect(new Settings(storage).feeds).toEqual([
      { targetLanguage: "et", output: "m0" },
      { targetLanguage: "ko", output: "m2" },
    ]);
  });

  // A code this build does not speak — a synced row from a newer build that
  // does — is the church's setting, and reads back exactly as stored. Reading
  // it as the default and writing that back (which this did for a day) synced
  // a silent revert to the laptop that could speak it. The store skips such a
  // feed at Go Live and says so; Settings labels it. Neither rewrites it.
  it("keeps a language this build does not know, rather than correcting it", () => {
    const storage = fakeStorage();
    storage.setItem(
      "feeds",
      JSON.stringify([
        { language: "xx", output: "m0" },
        { language: "et", output: "m1" },
      ]),
    );
    const settings = new Settings(storage);
    expect(settings.feeds[0]?.targetLanguage).toBe("xx");
    settings.feeds = settings.feeds;
    expect(JSON.parse(storage.getItem("feeds")!)[0].language).toBe("xx");
  });

  // The voice picker went with the engines that had voices. A slot saved by an
  // older build still carries `voiceId`; it must neither surface nor be
  // written back out once this build touches the feeds.
  it("drops the retired voiceId from stored slots", () => {
    const storage = fakeStorage();
    storage.setItem(
      "channelSlots",
      JSON.stringify([
        { enabled: true, targetLanguage: "en", voiceId: "en-US-GuyNeural", output: "m0" },
      ]),
    );
    const settings = new Settings(storage);
    expect(settings.feeds[0]).toEqual({ targetLanguage: "en", output: "m0" });
    settings.feeds = settings.feeds;
    expect(storage.getItem("channelSlots")).not.toContain("voiceId");
    expect(storage.getItem("feeds")).not.toContain("voiceId");
  });

  it("falls back to the default on corrupt data", () => {
    const storage = fakeStorage();
    storage.setItem("feeds", "{not json");
    storage.setItem("channelSlots", "{not json");
    expect(new Settings(storage).feeds).toEqual([{ targetLanguage: "en", output: "device" }]);
  });

  // Off by default (Kyler, 2026-12-11): each language a phone starts is
  // billed, so a church is asked first.
  it("does not let phones choose languages on a new console", () => {
    expect(new Settings(fakeStorage()).phonesChooseLanguages).toBe(false);
    expect(new Settings(fakeStorage()).phonesChooseCap).toBeNull();
  });

  // Nobody loses what they had: phones switched on before, and the old number
  // not set to 0, starts on — capped at that number when there is one.
  it("carries an older console's phones-on choice over, and its number as a cap", () => {
    const had = (limit: string | null) => {
      const storage = fakeStorage();
      storage.setItem("listenersEnabled", "true");
      if (limit !== null) storage.setItem("onDemandFeedLimit", limit);
      return new Settings(storage);
    };
    expect(had(null).phonesChooseLanguages).toBe(true);
    // No number stored: the old default, 2, is what that church ran with.
    expect(had(null).phonesChooseCap).toBe(2);
    // Clamped to the old setting's maximum, as an older build read it.
    expect(had("40").phonesChooseCap).toBe(6);
    expect(had("3").phonesChooseLanguages).toBe(true);
    expect(had("3").phonesChooseCap).toBe(3);
    expect(had("0").phonesChooseLanguages).toBe(false);
    // A number without phones having been on is not a yes.
    const numberOnly = fakeStorage();
    numberOnly.setItem("onDemandFeedLimit", "4");
    expect(new Settings(numberOnly).phonesChooseLanguages).toBe(false);
    expect(new Settings(numberOnly).phonesChooseCap).toBe(4);
  });

  // Off writes "0" to the old key for older builds, which used to leave
  // nothing to carry when it was turned on again.
  it("keeps a carried cap through off and on again", () => {
    for (const limit of [null, "3"]) {
      const storage = fakeStorage();
      storage.setItem("listenersEnabled", "true");
      if (limit !== null) storage.setItem("onDemandFeedLimit", limit);
      const settings = new Settings(storage);
      const carried = limit === null ? 2 : 3;
      settings.phonesChooseLanguages = false;
      expect(settings.phonesChooseCap).toBe(carried);
      settings.phonesChooseLanguages = true;
      expect(new Settings(storage).phonesChooseCap).toBe(carried);
    }
  });

  // A church that turns it on itself gets the machine's ceiling, uncapped.
  it("carries no cap for a church that turns phones choosing on itself", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.phonesChooseLanguages = true;
    settings.phonesChooseLanguages = false;
    settings.phonesChooseLanguages = true;
    expect(settings.phonesChooseCap).toBeNull();
  });

  it("stores the choice and keeps the old number in step for older builds", () => {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.phonesChooseLanguages = true;
    expect(new Settings(storage).phonesChooseLanguages).toBe(true);
    expect(storage.getItem("onDemandFeedLimit")).toBeNull();
    settings.phonesChooseLanguages = false;
    expect(new Settings(storage).phonesChooseLanguages).toBe(false);
    expect(storage.getItem("onDemandFeedLimit")).toBe("0");
    // Turning it on keeps a number above zero the church set.
    storage.setItem("onDemandFeedLimit", "3");
    settings.phonesChooseLanguages = true;
    expect(storage.getItem("onDemandFeedLimit")).toBe("3");
    expect(settings.phonesChooseCap).toBe(3);
  });

  // A console that had the old remote switch on may have a paired device: it
  // must not start on the slow never-paired poll. Read once (a flag says so),
  // left in place for an older-build tab, and never undoes a later Unpair.
  it("carries the old remote switch over as a past pairing, once", () => {
    const storage = fakeStorage();
    storage.setItem("remoteEnabled", "1");
    const settings = new Settings(storage);
    expect(settings.remotePaired).toBe(true);
    expect(storage.getItem("remoteEnabled")).toBe("1");
    settings.remotePaired = false;
    expect(new Settings(storage).remotePaired).toBe(false);
    expect(new Settings(fakeStorage()).remotePaired).toBe(false);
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
      interpreterInRoom: "true",
      wifiSsid: "Church Guest",
      wifiPassword: "psalm 23",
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
