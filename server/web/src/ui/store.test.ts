// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Settings, type KeyValueStorage } from "../lib/settings";
import type { ChannelHandle } from "./store";
import { AppStore } from "./store";

const fakeStorage = (): KeyValueStorage => {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
};

// A hand-drivable channel: the store only reads these fields and calls these
// methods, so this stands in for TranslationChannel without a peer connection.
class FakeChannel implements ChannelHandle {
  state: ChannelHandle["state"] = { kind: "fetchingSecret" };
  captions = { lines: [] as { id: number; text: string; isFinal: boolean }[] };
  captionGapS: number | null = null;
  lastError: string | null = null;
  isRotating = false;
  targetLanguage = "en";
  onChange: (() => void) | null = null;
  started = false;
  stopped = false;
  /// What this fake feed offers listeners' phones; null = no tap (not live).
  feed: MediaStream | null = null;
  get isActive() {
    return this.state.kind !== "idle" && this.state.kind !== "failed";
  }
  get sessionAgeS() {
    return this.isActive ? 12 : null;
  }
  start() {
    this.started = true;
  }
  stop() {
    this.stopped = true;
    this.state = { kind: "idle" };
  }
  toggleHold() {}
  setVolume() {}
  async listenerStream() {
    return this.feed;
  }
  /// What this feed's source transcript currently looks like; null = one voice.
  bleed: string | null = null;
  interpreterBleed() {
    return this.bleed;
  }
  drive(next: Partial<Pick<FakeChannel, "state" | "lastError" | "bleed">>) {
    Object.assign(this, next);
    this.onChange?.();
  }
}

describe("AppStore", () => {
  let store: AppStore;
  let channel: FakeChannel;
  let ticks: number;

  beforeEach(() => {
    ticks = 1000;
    const settings = new Settings(fakeStorage());
    // A credentialed console. The passphrase used to do this job; a selected
    // Gemini key is the only thing that does it now.
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
    channel = new FakeChannel();
    store = new AppStore({
      settings,
      audioElement: document.createElement("audio"),
      now: () => (ticks += 1000),
      createChannel: (slot, onChange) => {
        channel.targetLanguage = slot.targetLanguage;
        channel.onChange = onChange;
        return channel;
      },
    });
  });

  it("notifies subscribers on state changes", () => {
    const seen = vi.fn();
    store.subscribe(seen);
    store.goLive();
    expect(channel.started).toBe(true);
    expect(seen).toHaveBeenCalled();
  });

  it("logs connection state transitions to the error log", () => {
    store.goLive();
    channel.drive({ state: { kind: "connecting" } });
    channel.drive({ state: { kind: "live" } });
    const messages = store.errorLog.entries.map((e) => e.message);
    expect(messages).toContain("connecting");
    expect(messages).toContain("live");
  });

  it("logs a server error once, not on every unrelated change", () => {
    store.goLive();
    channel.drive({ lastError: "session expired" });
    channel.drive({ state: { kind: "live" } }); // unrelated change, same error
    const errors = store.errorLog.entries.filter((e) => e.kind === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toBe("session expired");
  });

  it("stopLive stops the channel and clears it", () => {
    store.goLive();
    store.stopLive();
    expect(channel.stopped).toBe(true);
    expect(store.channel).toBeNull();
  });

  it("listener feeds come from the channels' own taps, engine-agnostic", async () => {
    const stream = { id: "tap" } as unknown as MediaStream;
    channel.feed = stream;
    store.goLive();
    expect(await store.listenerFeeds()).toEqual([{ language: "en", stream }]);
  });

  it("a feed with no tap is omitted, never offered as silence", async () => {
    channel.feed = null;
    store.goLive();
    expect(await store.listenerFeeds()).toEqual([]);
  });

  it("navigate is guarded by having a credential (setup-only without one)", () => {
    store.settings.geminiKeys.selectedId = null;
    store.navigate("live");
    expect(store.screen).toBe("setup");
    store.settings.geminiKeys.selectedId = store.settings.geminiKeys.list()[0]!.id;
    store.navigate("live");
    expect(store.screen).toBe("live");
  });

  // Losing the credential mid-session must not leave a Live screen standing
  // that can no longer go live: the guard is re-applied on every read, not
  // only at the moment someone clicks a nav button.
  it("falls back to setup when the credential is removed without navigating", () => {
    store.navigate("live");
    expect(store.screen).toBe("live");
    store.settings.geminiKeys.selectedId = null;
    expect(store.screen).toBe("setup");
  });

  // The bring-your-own-billing path end to end: a church with its own OpenAI
  // key owes us no passphrase, and Go Live used to refuse them anyway.
  it("goes live on the church's own key, the only credential there is", () => {
    store.settings.geminiKeys.selectedId = store.settings.geminiKeys.add("Munich", "AIza-live").id;
    expect(store.canOperate).toBe(true);
    store.goLive();
    expect(store.channels).toHaveLength(1);
  });

  // Removing the built-in key means an uncredentialed console has nothing to
  // fall through to. Go Live has to refuse, not start a session that will fail
  // on its first utterance in front of a congregation.
  it("refuses to go live with no key selected", () => {
    store.settings.geminiKeys.selectedId = null;
    expect(store.canOperate).toBe(false);
    store.goLive();
    expect(store.channels).toHaveLength(0);
  });

  // The console's own answer to "will this make any sound?". A church's synced
  // gate floor meeting a different laptop's microphone is the case that ran a
  // live session into a closed gate with nothing on screen to say so.
  describe("input silence risk", () => {
    it("reports a gate set over an input that has produced no level at all", () => {
      store.settings.inputFloorDb = -45;
      expect(store.inputSilenceRisk).toBe(
        "Gate is at -45 dBFS and no level has been measured on this input yet.",
      );
    });

    // Setup owns "this input carries nothing", and says it with instructions.
    it("says nothing about a silent input while the gate is off", () => {
      expect(store.inputSilenceRisk).toBeNull();
    });

    it("reports a gate floor set above everything the input has reached", () => {
      store.settings.inputFloorDb = -45;
      store.noteInputLevel(-58.2);
      expect(store.inputSilenceRisk).toBe(
        "Gate closed — the loudest signal so far (-58.2 dBFS) is under the -45 dBFS mark.",
      );
    });

    it("clears once the input rises past the floor, and redraws when it does", () => {
      const seen = vi.fn();
      store.settings.inputFloorDb = -45;
      store.noteInputLevel(-58);
      store.subscribe(seen);
      store.noteInputLevel(-30);
      expect(store.inputSilenceRisk).toBeNull();
      expect(seen).toHaveBeenCalled();
    });

    it("stays quiet when the gate is off, however faint the signal", () => {
      store.settings.inputFloorDb = null;
      store.noteInputLevel(-70);
      expect(store.inputSilenceRisk).toBeNull();
    });

    it("writes the reason to the event log at Go Live instead of only warning on screen", () => {
      store.settings.inputFloorDb = -45;
      store.noteInputLevel(-58.2);
      store.goLive();
      const device = store.errorLog.entries.filter((e) => e.kind === "device");
      expect(device.map((e) => e.message)).toContain(
        "input: Gate closed — the loudest signal so far (-58.2 dBFS) is under the -45 dBFS mark.",
      );
    });

    it("logs nothing at Go Live when the input is alive", () => {
      store.settings.inputFloorDb = -45;
      store.noteInputLevel(-20);
      store.goLive();
      expect(store.errorLog.entries.filter((e) => e.kind === "device")).toHaveLength(0);
    });
  });

  // A human interpreter on stage whose channel is summed into the console's
  // send gets translated alongside the speaker, and the console used to watch
  // that happen in silence. It reports; it never touches the audio graph.
  describe("interpreter bleed", () => {
    it("reports nothing while the input carries one voice", () => {
      store.goLive();
      expect(store.interpreterBleed).toBeNull();
    });

    it("surfaces the feed's verdict, naming the desk send", () => {
      store.goLive();
      channel.drive({ bleed: "two voices — the desk send should carry the speaker's mic alone." });
      expect(store.interpreterBleed).toContain("desk send");
    });

    it("writes it to the event log once, not on every change of the count", () => {
      store.goLive();
      channel.drive({ bleed: "alternating (4 changes) — the desk send…" });
      channel.drive({ bleed: "alternating (5 changes) — the desk send…" });
      channel.drive({ state: { kind: "live" } }); // unrelated change, same condition
      const device = store.errorLog.entries.filter((e) => e.kind === "device");
      expect(device).toHaveLength(1);
      expect(device[0]?.message).toBe("input: alternating (4 changes) — the desk send…");
    });

    it("logs again after the desk is fixed and the fault returns", () => {
      store.goLive();
      channel.drive({ bleed: "first" });
      channel.drive({ bleed: null }); // fader pulled
      channel.drive({ bleed: "second" }); // and put back
      expect(store.errorLog.entries.filter((e) => e.kind === "device")).toHaveLength(2);
    });

    it("never blocks the transport", () => {
      store.goLive();
      channel.drive({ bleed: "two voices" });
      expect(channel.started).toBe(true);
      expect(channel.stopped).toBe(false);
    });
  });
});
