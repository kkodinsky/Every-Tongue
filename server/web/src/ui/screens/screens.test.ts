// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SignalClient } from "../../lib/signaling";
import { Settings, type KeyValueStorage } from "../../lib/settings";
import type { OutputRouter } from "../../channel/outputRouter";
import { AppStore, type ChannelHandle } from "../store";
import { LiveScreen } from "./liveScreen";
import { SettingsScreen } from "./settingsScreen";

const fakeStorage = (): KeyValueStorage => {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
};

class FakeChannel implements ChannelHandle {
  state: ChannelHandle["state"] = { kind: "live" };
  captions = { lines: [] as { id: number; text: string; isFinal: boolean }[] };
  lastError: string | null = null;
  targetLanguage = "en";
  onChange: (() => void) | null = null;
  /// Undefined until set, exactly like an engine that reports no utterances —
  /// which is what the OUTPUT readout has to keep rendering honestly.
  utterancesSpoken?: number;
  lastUtteranceAtMs?: number | null;
  get isActive() {
    return this.state.kind !== "idle" && this.state.kind !== "failed";
  }
  get sessionAgeS() {
    return 30;
  }
  start() {}
  stop() {
    this.state = { kind: "idle" };
  }
  toggleHold() {}
  setVolume() {}
}

const makeStore = () => {
  const settings = new Settings(fakeStorage());
  settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
  const channel = new FakeChannel();
  const store = new AppStore({
    settings,
    audioElement: document.createElement("audio"),
    createChannel: (_slot, onChange) => {
      channel.onChange = onChange;
      return channel;
    },
  });
  return { store, channel };
};

describe("LiveScreen render stability", () => {
  let host: HTMLElement;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.replaceChildren(host);
  });

  it("appends caption lines incrementally without rebuilding earlier nodes", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);

    channel.captions.lines = [{ id: 0, text: "Peace be", isFinal: false }];
    store.goLive();
    screen.update();
    const firstNode = host.querySelector(".captions")!.children[0]!;

    channel.captions.lines = [
      { id: 0, text: "Peace be with you.", isFinal: true },
      { id: 1, text: "And also", isFinal: false },
    ];
    screen.update();

    // The original line's DOM node is the SAME element (patched, not rebuilt).
    expect(host.querySelector(".captions")!.children[0]).toBe(firstNode);
    expect(firstNode.textContent).toBe("Peace be with you.");
    expect(host.querySelectorAll(".captions > div")).toHaveLength(2);
  });
});

describe("LiveScreen remount", () => {
  let host: HTMLElement;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.replaceChildren(host);
  });

  // Navigating Live → Settings → Live unmounts and remounts the same screen
  // instance. unmount() wipes the DOM, so every cached node reference is
  // detached; if the caches survive, the reconcilers believe their rows already
  // exist and render nothing. Symptom: feed tiles and the event log come back
  // empty for the rest of the session.
  it("rebuilds feed tiles and the log after unmount", () => {
    const { store } = makeStore();
    store.errorLog.record(1000, "state", "connecting");
    const screen = new LiveScreen(store);

    screen.mount(host);
    const feedsBefore = host.querySelectorAll(".feed-row").length;
    const logBefore = host.querySelectorAll(".log-row").length;
    expect(feedsBefore).toBeGreaterThan(0);
    expect(logBefore).toBe(1);

    screen.unmount();
    screen.mount(host);

    expect(host.querySelectorAll(".feed-row")).toHaveLength(feedsBefore);
    expect(host.querySelectorAll(".log-row")).toHaveLength(logBefore);
  });
});

// The log moved into the Live screen's rail when Diagnostics stopped being a
// separate screen. The reconciliation logic moved verbatim and so did this
// test: appending only new rows by seq is what keeps the log from rebuilding
// itself on every store update, and that regression has already bitten once.
describe("Live rail log stability (the drawer-collapse regression)", () => {
  let host: HTMLElement;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.replaceChildren(host);
  });

  it("keeps existing log rows across store updates and appends only new ones", () => {
    const { store } = makeStore();
    store.errorLog.record(1000, "state", "connecting");
    const screen = new LiveScreen(store);
    screen.mount(host);

    const firstRow = host.querySelector(".log")!.children[0]!;
    expect(firstRow.textContent).toContain("connecting");

    // A later, unrelated store update must not rebuild the log.
    store.errorLog.record(2000, "state", "live");
    screen.update();

    expect(host.querySelector(".log")!.children[0]).toBe(firstRow);
    expect(host.querySelectorAll(".log > .log-row")).toHaveLength(2);

    // Repeated updates with no new entries change nothing.
    screen.update();
    screen.update();
    expect(host.querySelectorAll(".log > .log-row")).toHaveLength(2);
  });
});

// The OUTPUT readout is the console's answer to "is the room hearing
// anything?", and it answered "no utterance data on this engine" on every
// remaining engine between the Azure removal and the Gemini counter — which is
// what a silent production session was met with on 2026-08-17.
describe("Live rail output telemetry", () => {
  let host: HTMLElement;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.replaceChildren(host);
  });

  it("reads Flowing off a feed that is reporting spoken utterances", () => {
    const { store, channel } = makeStore();
    channel.utterancesSpoken = 7;
    channel.lastUtteranceAtMs = Date.now();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    screen.update();

    expect(host.querySelector(".outstate")!.textContent).toContain("Flowing");
    expect(host.querySelector(".outdetail")!.textContent).toContain("7 spoken");
  });

  it("reads Silent when a live feed has spoken nothing for too long", () => {
    const { store, channel } = makeStore();
    channel.utterancesSpoken = 2;
    channel.lastUtteranceAtMs = Date.now() - 120_000;
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    screen.update();

    expect(host.querySelector(".outstate")!.textContent).toContain("Silent");
  });

  it("still refuses to invent a zero for an engine that counts nothing", () => {
    const { store } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    screen.update();

    // A dash for the count and no recency: the fake reports neither.
    expect(host.querySelector(".outdetail")!.textContent).toBe("— spoken · none yet");
  });

  /// Two feeds, one dead. The readout used to sum the counts and take the
  /// newest timestamp, so the healthy feed kept it green for both.
  it("names the feed that has gone quiet instead of averaging it away", () => {
    const settings = new Settings(fakeStorage());
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
    settings.channelSlots = [
      { enabled: true, targetLanguage: "en", output: "m0" },
      { enabled: true, targetLanguage: "ru", output: "m1" },
    ];
    const feeds: FakeChannel[] = [];
    const store = new AppStore({
      settings,
      audioElement: document.createElement("audio"),
      createRouter: silentRouter,
      createChannel: (slot, onChange) => {
        const feed = new FakeChannel();
        feed.targetLanguage = slot.targetLanguage;
        feed.onChange = onChange;
        feeds.push(feed);
        return feed;
      },
    });
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    const now = Date.now();
    feeds[0]!.utterancesSpoken = 40;
    feeds[0]!.lastUtteranceAtMs = now - 2_000;
    feeds[1]!.utterancesSpoken = 3;
    feeds[1]!.lastUtteranceAtMs = now - 300_000;
    screen.update();

    expect(host.querySelector(".outstate")!.textContent).toContain("Silent");
    expect(host.querySelector(".outdetail")!.textContent).toBe(
      "43 spoken · last 2s ago · silent: Russian",
    );

    // And the band: the second feed failing turns the whole strip.
    feeds[1]!.state = { kind: "failed", message: "gave up" };
    feeds[1]!.lastError = "gave up";
    feeds[1]!.onChange?.();
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("Failed");
    expect(host.querySelector(".band-error")!.textContent).toBe("Russian: gave up");
  });
});

// The gate closing over everything the input has ever produced is invisible on
// a pre-gate meter, so the rail says it in words.
describe("Live rail input warning", () => {
  let host: HTMLElement;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.replaceChildren(host);
  });

  it("names the closed gate, and empties once signal clears the floor", () => {
    const { store } = makeStore();
    store.settings.inputFloorDb = -45;
    store.noteInputLevel(-58.2);
    const screen = new LiveScreen(store);
    screen.mount(host);

    const warning = host.querySelector(".hint-warn")!;
    expect(warning.textContent).toContain("Gate closed");
    expect(warning.textContent).toContain("-45 dBFS");

    store.noteInputLevel(-20);
    screen.update();
    expect(warning.textContent).toBe("");
  });
});

// A feature that can start billable sessions nobody at the desk asked for has
// to be readable off the operating surface, or the console is lying about what
// it is running. Per PRODUCT.md the operator's job is to know at a glance that
// it is working — which means knowing what "it" currently is.
/// A signalling server that answers every request with an empty room. These
/// tests turn listener streaming on (the Listeners card only renders then), and
/// without this the store's default client would POST to a server that is not
/// running and the poll loop would spend the test logging connection refusals.
const offlineSignal = () =>
  new SignalClient("/api/signal", async () => ({
    ok: true,
    status: 200,
    json: async () => ({ offers: [] }),
  }) as unknown as Response);

/// The test host has no AudioContext, so the real router would report "audio
/// output unavailable" on every run — a true statement about vitest, not about
/// the console.
const silentRouter = () =>
  ({
    onError: null,
    state: "test",
    init: async () => {},
    setVolume: () => {},
    enqueue: () => {},
    schedulePcm: () => {},
    listenerStream: async () => null,
    close: () => {},
  }) as unknown as OutputRouter;

describe("Live rail on-demand feeds", () => {
  let host: HTMLElement;
  let store: AppStore | null = null;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.replaceChildren(host);
  });
  afterEach(() => {
    // The room's poll loop is a timer chain; leaving it running would carry
    // one test's fetches into the next.
    store?.stopListeners();
    store = null;
  });

  const liveWithExtras = () => {
    const settings = new Settings(fakeStorage());
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
    settings.listenersEnabled = true;
    const slot = new FakeChannel();
    store = new AppStore({
      settings,
      audioElement: document.createElement("audio"),
      signal: offlineSignal(),
      createRouter: silentRouter,
      createChannel: (_slot, onChange) => {
        slot.onChange = onChange;
        return slot;
      },
      createOnDemandChannel: (language, onChange) => {
        const extra = new FakeChannel();
        extra.targetLanguage = language;
        extra.utterancesSpoken = 7;
        extra.onChange = onChange;
        return extra;
      },
    });
    store.goLive();
    return store;
  };

  it("shows a feed a phone caused, with where it actually goes", async () => {
    const store = liveWithExtras();
    const screen = new LiveScreen(store);
    screen.mount(host);
    // Before anyone asks, the rail is exactly the configured feeds — a church
    // that never uses this must not be able to tell it shipped.
    expect(host.querySelectorAll(".feed-row")).toHaveLength(1);
    expect(host.textContent).not.toContain("On request");

    await store.startOnDemandFeed("ko");
    screen.update();

    const rows = [...host.querySelectorAll(".feed-row")];
    expect(rows).toHaveLength(2);
    expect(rows[1]?.textContent).toContain("Korean");
    // Where a configured feed names a Dante channel, this names the truth: it
    // is not going anywhere in the building.
    expect(rows[1]?.textContent).toContain("on request · phones");
    expect(rows[1]?.textContent).toContain("7 utt");
  });

  it("names the extras against the ceiling in the Listeners card", async () => {
    const store = liveWithExtras();
    const screen = new LiveScreen(store);
    screen.mount(host);
    await store.startOnDemandFeed("ko");
    screen.update();

    const line = [...host.querySelectorAll(".listener-block .hint")].find((n) =>
      n.textContent?.includes("On request"),
    );
    expect(line?.textContent).toContain("Korean");
    expect(line?.textContent).toContain(`1/${store.settings.onDemandFeedLimit} extra feeds`);
  });
});

// The key-sync block's whole job is telling an operator, in a sentence, where
// this church's keys currently live. The state machine is tested in
// keySync.test.ts; this checks the paragraph an operator actually reads.
describe("SettingsScreen key backup", () => {
  const mount = (): { root: HTMLElement; store: AppStore; screen: SettingsScreen } => {
    const store = new AppStore({
      settings: new Settings(fakeStorage()),
      audioElement: document.createElement("audio"),
    });
    const screen = new SettingsScreen(store);
    const root = document.createElement("div");
    document.body.append(root);
    screen.mount(root);
    screen.update();
    return { root, store, screen };
  };

  const block = (root: HTMLElement) => root.querySelector<HTMLElement>(".key-sync")!;

  it("says nothing at all to a console with no account", () => {
    // Sign-in is what makes "another machine" mean anything. Offering to store
    // keys for a church that has no row to store them against would be an
    // invitation to nowhere.
    const { root } = mount();
    expect(block(root).style.display).toBe("none");
  });

  it("distinguishes never-stored from stored-but-not-here", () => {
    const { root, store, screen } = mount();
    (store.account as unknown as { state: unknown }).state = {
      kind: "signed-in",
      church: { id: "c1", name: "Test" },
      email: "a@b.c",
    };

    screen.update();
    const off = block(root).querySelector(".section-hint")!.textContent ?? "";
    expect(block(root).style.display).not.toBe("none");
    // The irreversibility has to be on screen before the passphrase is chosen,
    // not discovered afterwards.
    expect(off).toContain("cannot be recovered");

    (store.keySync as unknown as { state: string }).state = "locked";
    screen.update();
    const locked = block(root).querySelector(".section-hint")!.textContent ?? "";
    expect(locked).not.toBe(off);
    // A locked backup must never read as the console being unusable.
    expect(locked).toContain("works meanwhile");

    (store.keySync as unknown as { state: string }).state = "unlocked";
    screen.update();
    expect(block(root).querySelector(".section-hint")!.textContent).toContain("kept up to date");
  });
});
