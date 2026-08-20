// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { Settings, type KeyValueStorage } from "../../lib/settings";
import { AppStore, type ChannelHandle } from "../store";
import { LiveScreen } from "./liveScreen";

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
  captionGapS: number | null = 0.4;
  lastError: string | null = null;
  isRotating = false;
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

    expect(host.querySelector(".outdetail")!.textContent).toBe(
      "no utterance data on this engine",
    );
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
