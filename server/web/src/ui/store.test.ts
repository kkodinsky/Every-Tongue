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
  drive(next: Partial<Pick<FakeChannel, "state" | "lastError">>) {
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
    settings.token = "pass";
    channel = new FakeChannel();
    store = new AppStore({
      settings,
      audioElement: document.createElement("audio"),
      now: () => (ticks += 1000),
      createChannel: (targetLanguage, onChange) => {
        channel.targetLanguage = targetLanguage;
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
    store.settings.token = null;
    store.navigate("live");
    expect(store.screen).toBe("setup");
    store.settings.token = "pass";
    store.navigate("live");
    expect(store.screen).toBe("live");
  });

  // Losing the credential mid-session must not leave a Live screen standing
  // that can no longer go live: the guard is re-applied on every read, not
  // only at the moment someone clicks a nav button.
  it("falls back to setup when the credential is removed without navigating", () => {
    store.settings.token = "pass";
    store.navigate("live");
    expect(store.screen).toBe("live");
    store.settings.token = null;
    expect(store.screen).toBe("setup");
  });

  // The bring-your-own-billing path end to end: a church with its own OpenAI
  // key owes us no passphrase, and Go Live used to refuse them anyway.
  it("goes live on the church's own key with no operator passphrase", () => {
    store.settings.token = null;
    store.settings.openaiKeys.selectedId = store.settings.openaiKeys.add("Munich", "sk-test").id;
    expect(store.canOperate).toBe(true);
    store.goLive();
    expect(store.channels).toHaveLength(1);
  });
});
